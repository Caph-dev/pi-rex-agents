import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildPiCommand, resolvePiBin, type PiCommandOptions } from "../../src/core/pi-command.ts";
import { readLaunchPolicy, seedChildSessionFile, writeLaunchPolicy } from "../../src/core/session.ts";
import { writeChildLaunchScript } from "../../src/rex/surface.ts";

const STUB = [
  "#!/bin/bash",
  "printf '%s\\0' \"$@\" > \"$REX_TEST_ARGV\"",
  "/usr/bin/env > \"$REX_TEST_ENV\"",
  'exit "${REX_TEST_EXIT:-0}"',
].join("\n");

describe("buildPiCommand", () => {
  let root: string;
  let binDir: string;
  let savedPath: string | undefined;
  let savedPiBin: string | undefined;
  let savedAgentDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rex-pi-command-"));
    binDir = join(root, "stub bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "pi"), STUB, { mode: 0o700 });
    savedPath = process.env.PATH;
    savedPiBin = process.env.PI_BIN;
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PATH = binDir;
    delete process.env.PI_BIN;
    delete process.env.PI_CODING_AGENT_DIR;
  });

  afterEach(() => {
    restoreEnv("PATH", savedPath);
    restoreEnv("PI_BIN", savedPiBin);
    restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
    rmSync(root, { recursive: true, force: true });
  });

  function launchOptions(): Extract<PiCommandOptions, { kind: "launch" }> {
    return {
      kind: "launch",
      id: "run-1",
      name: "reviewer's task",
      cwd: root,
      sessionFile: join(root, "sessions", "child.jsonl"),
      childEntryPath: join(root, "child extension.ts"),
      artifactDir: join(root, "artifacts"),
      mode: "task",
      closeOnDone: true,
      depth: 2,
      model: "provider/model-id",
      thinking: "high",
      tools: " read, bash , read, rex_agent_ping ",
      denyTools: new Set(["rex_agent", "edit"]),
      worktree: false,
      agent: "reviewer",
      identity: "Review the changes.",
      prompt: "Check the loader.\n\nReport the results.",
      acceptCommand: "npm run check",
      acceptTimeoutMs: 45_000,
    };
  }

  function runScript(options: PiCommandOptions, env: NodeJS.ProcessEnv = {}) {
    const built = buildPiCommand(options);
    const scriptPath = join(root, "launch.sh");
    writeChildLaunchScript({
      ...built,
      scriptPath,
      unsetOsc7577: options.kind === "resume" || !options.worktree,
    });
    const argvFile = join(root, "argv");
    const envFile = join(root, "env");
    const result = spawnSync("/bin/bash", [scriptPath], {
      env: { PATH: "/missing", REX_TEST_ARGV: argvFile, REX_TEST_ENV: envFile, ...env },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, Number(env.REX_TEST_EXIT ?? 0), result.stderr);
    const args = readFileSync(argvFile, "utf8").split("\0").slice(0, -1);
    const childEnv = Object.fromEntries(readFileSync(envFile, "utf8").trimEnd().split("\n").map((line) => {
      const equals = line.indexOf("=");
      return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    return { built, args, childEnv, stdout: result.stdout };
  }

  function assertPrompt(args: string[], artifactDir: string, prompt: string): void {
    const arg = args.find((item) => item.startsWith("@"));
    assert.ok(arg);
    assert.ok(arg.startsWith(`@${join(artifactDir, "context")}/`));
    assert.equal(readFileSync(arg.slice(1), "utf8"), prompt);
  }

  it("launches a task with skills expanded BEFORE the task prompt and sets PI_REX_AGENT_PRELUDE_TURNS", () => {
    const options = { ...launchOptions(), skills: " review, , verify " };
    const { built, args, childEnv, stdout } = runScript(options);
    assert.equal(childEnv.PI_REX_AGENT_MODE, "task");
    assert.deepEqual(args.slice(0, 6), ["--session", options.sessionFile, "-e", options.childEntryPath, "--name", options.name]);
    assert.deepEqual(new Set(option(args, "--tools")?.split(",")), new Set(["read", "bash", "rex_agent_done", "rex_agent_ping"]));
    assert.equal(option(args, "--tools"), built.piToolPolicy.tools);
    assert.equal(option(args, "--model"), options.model);
    assert.equal(option(args, "--thinking"), "high");
    assert.equal(readFileSync(option(args, "--append-system-prompt")!, "utf8"), options.identity);
    assert.deepEqual(args.slice(-2), ["/skill:review", `/skill:verify ${options.prompt}`]);
    assert.equal(args.some((item) => item.startsWith("@")), false);
    assert.equal(childEnv.PI_REX_AGENT_PRELUDE_TURNS, "1");
    assert.equal(childEnv.PI_REX_AGENT_ACCEPT_TIMEOUT_MS, "45000");
    assert.equal(built.exitSidecarFile, join(options.artifactDir, "exit-run-1.json"));
    assert.equal(childEnv.PI_REX_AGENT_EXIT_FILE, built.exitSidecarFile);
    assert.equal(built.sentinelFile, join(options.artifactDir, "sentinel-run-1.done"));
    assert.equal(readFileSync(built.sentinelFile, "utf8"), "0\n");
    assert.equal(stdout, "");
    assert.equal(built.activityFile, join(options.artifactDir, "activity-run-1.json"));
    assert.equal(childEnv.PI_REX_AGENT_ACTIVITY_FILE, built.activityFile);

    // Single skill runs in a single turn with no prelude turns
    const singleSkill = runScript({ ...launchOptions(), skills: "review" });
    assert.equal(singleSkill.args.at(-1), `/skill:review ${options.prompt}`);
    assert.equal(singleSkill.childEnv.PI_REX_AGENT_PRELUDE_TURNS, undefined);
  });

  it("launches a worktree with PI_REX_AGENT_WORKTREE=1, keeps rex_agent_ping, and resolves relative PI_BIN", () => {
    const cwd = join(root, "worktree");
    mkdirSync(cwd);
    const override = join(binDir, "custom pi");
    writeFileSync(override, STUB, { mode: 0o700 });
    const relOverride = relative(cwd, override);
    assert.equal(resolvePiBin({ PI_BIN: relOverride }, cwd), override);
    process.env.PI_BIN = ` ${relOverride} `;
    rmSync(join(binDir, "pi"));
    process.env.PI_CODING_AGENT_DIR = join(root, "parent agent");
    const options = {
      ...launchOptions(),
      tools: "read, bash",
      cwd,
      parentCwd: cwd,
      worktree: true,
      systemPromptMode: "replace",
    } as const;
    const { built, args, childEnv } = runScript(options, { OSC7577_TOKEN: "rex-token" });
    assert.equal(option(args, "--session"), options.sessionFile);
    assert.equal(option(args, "-e"), options.childEntryPath);
    assert.deepEqual(new Set(option(args, "--tools")?.split(",")), new Set(["read", "bash", "rex_agent_done", "rex_agent_ping"]));
    assert.equal(option(args, "--model"), options.model);
    assert.equal(option(args, "--thinking"), options.thinking);
    assert.equal(readFileSync(option(args, "--system-prompt")!, "utf8"), options.identity);
    assertPrompt(args, options.artifactDir, options.prompt);
    assert.equal(childEnv.PWD, cwd);
    assert.equal(childEnv.PI_CODING_AGENT_DIR, process.env.PI_CODING_AGENT_DIR);
    assert.equal(childEnv.OSC7577_TOKEN, "rex-token");
    assert.equal(childEnv.PI_REX_AGENT_WORKTREE, "1");
    assert.equal(built.piToolPolicy.worktree, true);

    const settings = join(cwd, ".pi", "settings.json");
    assert.equal(existsSync(settings), false);
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(settings, '{"extensions":["existing.ts"]}\n');
    buildPiCommand(options);
    assert.equal(readFileSync(settings, "utf8"), '{"extensions":["existing.ts"]}\n');
  });

  it("launches the seeded fork with an @file task, session byte offset, and no system-prompt override", () => {
    const options = { ...launchOptions(), fork: true, tools: undefined, initialSessionBytes: 128 };
    const parentSessionFile = join(root, "parent.jsonl");
    const entry = { type: "message", id: "message-1", parentId: null, message: { role: "user", content: "Context" } };
    writeFileSync(parentSessionFile, [JSON.stringify({ type: "session", version: 3, id: "parent" }), JSON.stringify(entry), ""].join("\n"));
    seedChildSessionFile({ childSessionFile: options.sessionFile, sessionMode: "fork", parentSessionFile, cwd: root });
    const seeded = readFileSync(options.sessionFile, "utf8");
    const [header, message] = seeded.trim().split("\n").map((line) => JSON.parse(line));
    assert.notEqual(header.id, "parent");
    assert.equal(header.parentSession, parentSessionFile);
    assert.deepEqual(message, entry);

    const { args, childEnv } = runScript(options);
    assert.equal(option(args, "--session"), options.sessionFile);
    assert.equal(option(args, "--model"), options.model);
    assert.equal(option(args, "--tools"), undefined);
    assert.equal(option(args, "--system-prompt"), undefined);
    assert.equal(option(args, "--append-system-prompt"), undefined);
    assert.equal(childEnv.PI_REX_AGENT_SESSION_OFFSET, "128");
    assertPrompt(args, options.artifactDir, options.prompt);
    assert.equal(readFileSync(options.sessionFile, "utf8"), seeded);
  });

  it("resumes with the saved tool policy and a follow-up @file", () => {
    const { sessionFile, artifactDir, childEntryPath } = launchOptions();
    const savedPolicy = {
      tools: "read,rex_agent_done,rex_agent_ping",
      denyTools: ["rex_agent", "write"],
      worktree: false,
      agent: "scout",
      cwd: root,
      mode: "interactive" as const,
    };
    writeLaunchPolicy(sessionFile, savedPolicy);
    const { built, args, childEnv } = runScript({
      kind: "resume",
      id: "resume-1",
      name: "Resume review",
      cwd: root,
      sessionFile,
      childEntryPath,
      artifactDir,
      mode: "interactive",
      closeOnDone: false,
      depth: 2,
      message: "  Check the second module.  ",
      policy: readLaunchPolicy(sessionFile),
      acceptCommand: "npm test",
    });
    assert.deepEqual(args, [
      "--session", sessionFile, "-e", childEntryPath, "--name", "Resume review", "--tools", savedPolicy.tools,
      `@${join(artifactDir, "context", "resume-resume-1.md")}`,
    ]);
    assertPrompt(args, artifactDir, "Check the second module.");
    assert.deepEqual(built.piToolPolicy, savedPolicy);
    assert.equal(childEnv.PI_DENY_TOOLS, savedPolicy.denyTools.join(","));
    assert.equal(childEnv.PI_REX_AGENT_AGENT, "scout");
    assert.equal(childEnv.PI_REX_AGENT_MODE, "interactive");
    assert.equal(childEnv.PI_REX_AGENT_CLOSE_ON_DONE, "0");
    assert.equal(childEnv.PI_REX_AGENT_ACCEPT_CMD, "npm test");
    assert.equal(childEnv.PI_REX_AGENT_EXIT_FILE, join(artifactDir, "exit-resume-1.json"));
  });

  it("launches the PATH-only Pi with fresh Rex exports and records its failing exit", () => {
    const localAgentDir = join(root, ".pi", "agent");
    mkdirSync(localAgentDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = join(root, "unused-parent-agent");
    const options = { ...launchOptions(), localAgentDir, agent: undefined };
    const { built, childEnv, stdout } = runScript(options, {
      PI_REX_AGENT_STALE: "stale",
      PI_REX_AGENT_ID: "parent",
      PI_REX_AGENT_AGENT: "stale-agent",
      PI_REX_AGENT_MODE: "interactive",
      PI_DENY_TOOLS: "stale-tool",
      OSC7577_TOKEN: "stale-token",
      REX_TEST_EXIT: "7",
    });
    assert.deepEqual(Object.fromEntries(Object.entries(childEnv).filter(([name]) => name.startsWith("PI_REX_AGENT_"))), {
      PI_REX_AGENT_ID: options.id,
      PI_REX_AGENT_NAME: options.name,
      PI_REX_AGENT_MODE: "task",
      PI_REX_AGENT_CLOSE_ON_DONE: "1",
      PI_REX_AGENT_DEPTH: "2",
      PI_REX_AGENT_SESSION: options.sessionFile,
      PI_REX_AGENT_EXIT_FILE: built.exitSidecarFile,
      PI_REX_AGENT_ACTIVITY_FILE: built.activityFile,
      PI_REX_AGENT_ACCEPT_CMD: options.acceptCommand,
      PI_REX_AGENT_ACCEPT_TIMEOUT_MS: "45000",
    });
    assert.equal(childEnv.PI_DENY_TOOLS, "rex_agent,edit");
    assert.equal(childEnv.OSC7577_TOKEN, undefined);
    assert.equal(childEnv.PATH, binDir);
    assert.equal(childEnv.PI_CODING_AGENT_DIR, localAgentDir);
    assert.equal(readFileSync(built.sentinelFile, "utf8"), "7\n");
    assert.equal(stdout, "");
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function option(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
