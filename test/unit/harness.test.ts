import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { shellQuote } from "../../src/core/host-text.ts";
import { defaultSessionDir, seedChildSessionFile } from "../../src/core/session.ts";
import { worktreeSeededTask } from "../../src/extension/child.ts";
import { getHarnessDriver } from "../../src/harness/registry.ts";
import type { SubagentLaunchContext } from "../../src/harness/types.ts";
import { writeChildLaunchScript } from "../../src/rex/surface.ts";

describe("Harness drivers & launch script env hygiene", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-harness-test-"));
  });

  afterEach(() => {
    const sessionDir = defaultSessionDir(tempDir);
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  function piTokens(command: string): string[] {
    const line = command.split("\n").find((item) => item.startsWith("pi ") || item.startsWith("pi\t"));
    assert.ok(line, "pi command line");
    return line.split(" ").filter((item) => item.length > 0);
  }

  function sessionPathFromPreamble(preamble: string): string {
    const line = preamble.split("\n").find((item) => item.startsWith("export PI_REX_AGENT_SESSION="));
    assert.ok(line, "PI_REX_AGENT_SESSION");
    return line.slice("export PI_REX_AGENT_SESSION=".length);
  }

  function baseContext(overrides?: Partial<SubagentLaunchContext>): SubagentLaunchContext {
    return {
      id: "run1",
      name: "Scout Auth",
      task: "Analyze auth flow",
      runtimePlan: {
        model: "anthropic/claude-sonnet-4-6",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        thinking: "low",
        source: "explicit",
      },
      parentThinking: "medium",
      artifactDir: tempDir,
      sessionDir: tempDir,
      subagentSessionFile: join(tempDir, "child.jsonl"),
      effectiveCwd: tempDir,
      mode: "task",
      effectiveAutoExit: true,
      effectiveInteractive: false,
      closeOnDone: true,
      inheritsConversationContext: false,
      taskDelivery: "artifact",
      denySet: new Set(["rex_agent"]),
      spawningDenied: true,
      roleBlock: "# Scout",
      modeHint: "Complete autonomously.",
      summaryInstruction: "Summarize.",
      childEntryPath: "/ext/child.ts",
      depth: 1,
      persistent: false,
      notify: false,
      isWorktree: false,
      ...overrides,
    };
  }

  it("builds Pi launch command with PI_PROGRAM_STATUS=1, child entry, tool allowlist & sentinel", () => {
    const driver = getHarnessDriver("pi");
    const built = driver.buildCommand(
      baseContext({
        toolsOverride: "read,bash",
      }),
    );

    assert.equal(driver.hasActivitySnapshots, true);
    assert.equal(driver.supportsTurnInterrupt, true);
    assert.ok(built.scriptPreamble.includes("export PI_PROGRAM_STATUS=1"));
    assert.ok(built.scriptPreamble.includes("export PI_REX_AGENT_AUTO_EXIT=1"));
    assert.ok(built.command.includes("--tools read,bash,rex_agent_done,rex_agent_ping"));
    assert.ok(built.command.includes("--model anthropic/claude-sonnet-4-6"));
    assert.ok(built.command.includes("--name"));
    assert.ok(built.command.includes("--thinking low"));
    assert.match(built.command, /@\S+\.md/);
    assert.ok(built.command.includes("__REX_AGENT_DONE_"));

    const scriptPath = join(tempDir, "launch.sh");
    writeChildLaunchScript({
      scriptPath,
      scriptPreamble: built.scriptPreamble,
      command: built.command,
      unsetOsc7577: true,
    });
    const scriptText = readFileSync(scriptPath, "utf8");
    assert.ok(scriptText.includes('for rex_key in ${!PI_REX_AGENT_@} ${!PI_SUBAGENT_@} ${!HERDR_@}; do unset "$rex_key"; done'));
    assert.ok(scriptText.includes("unset OSC7577_TOKEN"));
  });

  it("runs the launch script with this launch's env and the parent PATH", () => {
    const stubDir = join(tempDir, "stub-bin");
    const stalePath = join(tempDir, "stale-path");
    const recordPath = join(tempDir, "seen.json");
    const recorderPath = join(tempDir, "record-env.mjs");
    mkdirSync(stubDir);
    mkdirSync(stalePath);
    writeFileSync(
      recorderPath,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.env));\n`,
    );
    const stubPath = join(stubDir, "pi");
    writeFileSync(stubPath, `#!/bin/bash\nexec ${shellQuote(process.execPath)} ${shellQuote(recorderPath)}\n`);
    chmodSync(stubPath, 0o755);

    const parentPath = stubDir;
    const inboxFile = "/var/inbox/launch";
    const preamble = [
      "export PI_REX_AGENT_ID=launch-id",
      "export PI_REX_AGENT_AUTO_EXIT=1",
      "export PI_REX_AGENT_DEPTH=3",
      "export PI_DENY_TOOLS=bash,read",
      "export PI_REX_AGENT_ACCEPT_CMD=/usr/bin/true",
      "export PI_REX_AGENT_PERSISTENT=1",
      `export PI_REX_AGENT_INBOX_FILE=${inboxFile}`,
    ].join("\n");
    const scriptPath = join(tempDir, "launch-env.sh");
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = parentPath;
      writeChildLaunchScript({
        scriptPath,
        scriptPreamble: preamble,
        command: "pi",
        unsetOsc7577: true,
      });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }

    const result = spawnSync(
      "/usr/bin/env",
      [
        "-i",
        `PATH=${stalePath}`,
        "PI_REX_AGENT_ID=stale-id",
        "PI_REX_AGENT_STALE=from-parent",
        "PI_REX_AGENT_AUTO_EXIT=0",
        "PI_REX_AGENT_DEPTH=99",
        "PI_DENY_TOOLS=stale-deny",
        "PI_REX_AGENT_ACCEPT_CMD=/stale/accept",
        "PI_REX_AGENT_PERSISTENT=0",
        "PI_REX_AGENT_INBOX_FILE=/stale/inbox",
        "PI_SUBAGENT_ID=stale-sub",
        "HERDR_LABEL=stale-herdr",
        "OSC7577_TOKEN=stale-token",
        "/bin/bash",
        scriptPath,
      ],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr || result.error?.message || "launch script failed");
    const seen = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, string>;
    assert.equal(seen.PI_REX_AGENT_ID, "launch-id");
    assert.equal(seen.PI_REX_AGENT_AUTO_EXIT, "1");
    assert.equal(seen.PI_REX_AGENT_DEPTH, "3");
    assert.equal(seen.PI_DENY_TOOLS, "bash,read");
    assert.equal(seen.PI_REX_AGENT_ACCEPT_CMD, "/usr/bin/true");
    assert.equal(seen.PI_REX_AGENT_PERSISTENT, "1");
    assert.equal(seen.PI_REX_AGENT_INBOX_FILE, inboxFile);
    assert.equal(seen.PI_REX_AGENT_STALE, undefined);
    assert.equal(seen.PI_SUBAGENT_ID, undefined);
    assert.equal(seen.HERDR_LABEL, undefined);
    assert.equal(seen.OSC7577_TOKEN, undefined);
    assert.equal(seen.PATH, parentPath);
  });

  it("keeps the screen tail when pi fails with no session summary", async () => {
    const driver = getHarnessDriver("pi");
    assert.ok(driver.extractResult);
    const extractResult = driver.extractResult.bind(driver);

    const sessionFile = join(tempDir, "ok.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({
        type: "message",
        message: { role: "assistant", content: "auth looks fine" },
      })}\n`,
    );
    let reads = 0;
    const succeeded = await extractResult({
      id: "run1",
      name: "Scout Auth",
      sessionFile,
      completionResult: { reason: "done", exitCode: 0 },
      readScreen: async () => {
        reads += 1;
        return "screen should stay unread";
      },
    });
    assert.equal(succeeded?.summary, "auth looks fine");
    assert.equal(reads, 0);

    const emptySession = join(tempDir, "empty.jsonl");
    writeFileSync(emptySession, "");
    const failed = await extractResult({
      id: "run1",
      name: "Scout Auth",
      sessionFile: emptySession,
      completionResult: { reason: "error", exitCode: 127 },
      readScreen: async () => "pi: command not found\n__REX_AGENT_DONE_127__\n",
    });
    assert.ok(failed);
    assert.equal(failed.summary.includes("command not found"), true);
    assert.equal(failed.summary.includes("__REX_AGENT_DONE_127__"), false);
  });

  it("builds a worktree pi command from the argv pi will report", () => {
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tempDir, ".pi", "settings.json"),
      `${JSON.stringify({ theme: "dark", extensions: ["other.ts"] })}\n`,
    );
    const driver = getHarnessDriver("pi");
    const built = driver.buildCommand(
      baseContext({
        isWorktree: true,
        toolsOverride: "read,bash",
        skillsOverride: "review",
        identity: "You are the scout.",
        task: "Map the auth flow",
        roleBlock: "# Scout role",
        modeHint: "Stay read-only.",
        summaryInstruction: "Quote the paths.",
      }),
    );

    const tokens = piTokens(built.command);
    const sessionFlag = tokens.indexOf("--session");
    assert.ok(sessionFlag > 0);
    const sessionId = tokens[sessionFlag + 1];
    assert.match(sessionId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const realCwd = realpathSync(tempDir);
    const sessionFile = sessionPathFromPreamble(built.scriptPreamble);
    assert.equal(sessionFile.startsWith(`${defaultSessionDir(tempDir)}/`), true);
    const lines = readFileSync(sessionFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type?: string; id?: string; cwd?: string; provider?: string; modelId?: string; thinkingLevel?: string; message?: { role?: string; content?: unknown } });
    const header = lines[0];
    assert.equal(header?.type, "session");
    assert.equal(header?.id, sessionId);
    assert.equal(header?.cwd, realCwd);

    const model = lines.find((line) => line.type === "model_change");
    assert.equal(model?.provider, "anthropic");
    assert.equal(model?.modelId, "claude-sonnet-4-6");
    const thinking = lines.find((line) => line.type === "thinking_level_change");
    assert.equal(thinking?.thinkingLevel, "low");
    const user = lines.find((line) => line.type === "message" && line.message?.role === "user");
    const text = JSON.stringify(user?.message?.content);
    assert.ok(text.includes("You are the scout."));
    assert.ok(text.includes("Map the auth flow"));
    assert.ok(text.includes("# Scout role"));
    assert.ok(text.includes("/skill:review"));

    const settings = JSON.parse(readFileSync(join(realCwd, ".pi", "settings.json"), "utf8")) as {
      theme?: unknown;
      extensions?: unknown;
    };
    assert.equal(settings.theme, "dark");
    assert.deepEqual(settings.extensions, ["/ext/child.ts"]);

    assert.deepEqual(tokens, ["pi", "--session", sessionId]);
    assert.equal(built.command.split("\n")[0], `cd ${shellQuote(realCwd)}`);
    assert.equal(built.command.includes("--session-dir"), false);
    assert.equal(built.command.includes("--tools"), false);
    assert.equal(built.command.includes("--name"), false);
    assert.equal(built.command.includes("--model"), false);
    assert.equal(built.command.includes("--thinking"), false);
    assert.equal(built.command.includes("--system-prompt"), false);
    assert.equal(built.command.includes("--append-system-prompt"), false);
    assert.equal(built.command.includes("--approve"), false);
    assert.equal(built.command.includes("Map the auth flow"), false);
    assert.ok(built.scriptPreamble.includes("unset PI_CODING_AGENT_DIR"));
    assert.ok(built.scriptPreamble.includes("unset PI_CODING_AGENT_SESSION_DIR"));
    assert.ok(built.scriptPreamble.includes("export PI_REX_AGENT_WORKTREE=1"));
    assert.equal(built.sessionFile, sessionFile);
  });

  it("stores a symlinked worktree session under the real path", () => {
    const realDir = mkdtempSync(join(tmpdir(), "rex-real-wt-"));
    const linkDir = mkdtempSync(join(tmpdir(), "rex-link-wt-"));
    const link = join(linkDir, "worktree");
    symlinkSync(realDir, link);
    const sessionDir = defaultSessionDir(link);
    try {
      const driver = getHarnessDriver("pi");
      const built = driver.buildCommand(
        baseContext({
          isWorktree: true,
          effectiveCwd: link,
          taskDelivery: "direct",
          task: "Use the real path",
          identity: "You are the scout.",
        }),
      );
      const tokens = piTokens(built.command);
      const sessionId = tokens[tokens.indexOf("--session") + 1];
      assert.deepEqual(tokens, ["pi", "--session", sessionId]);
      const sessionFile = sessionPathFromPreamble(built.scriptPreamble);
      assert.equal(sessionFile.startsWith(`${sessionDir}/`), true);
      assert.equal(sessionDir, defaultSessionDir(realpathSync(realDir)));
      const header = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0] ?? "") as {
        cwd?: string;
        id?: string;
      };
      assert.equal(header.id, sessionId);
      assert.equal(header.cwd, realpathSync(realDir));
      const text = readFileSync(sessionFile, "utf8");
      assert.equal(text.split("You are the scout.").length - 1, 1);
      assert.equal(text.includes("Use the real path"), true);
      const settings = JSON.parse(readFileSync(join(realpathSync(link), ".pi", "settings.json"), "utf8")) as {
        extensions?: unknown;
      };
      assert.deepEqual(settings.extensions, ["/ext/child.ts"]);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
      rmSync(linkDir, { recursive: true, force: true });
      rmSync(realDir, { recursive: true, force: true });
    }
  });

  it("keeps a forked worktree transcript under the reported session id", () => {
    const parent = join(tempDir, "parent.jsonl");
    const kept = {
      type: "message",
      id: "parentmsg",
      parentId: null,
      message: { role: "user", content: "old prompt" },
    };
    writeFileSync(
      parent,
      `${JSON.stringify({ type: "session", version: 3, id: "parent-session", cwd: "/old" })}\n${JSON.stringify(kept)}\n`,
    );
    const driver = getHarnessDriver("pi");
    const built = driver.buildCommand(
      baseContext({
        isWorktree: true,
        taskDelivery: "direct",
        task: "Continue in the worktree",
        parentSessionFile: parent,
        sessionMode: "fork",
        mode: "interactive",
        modeHint: "Finish with /rex-done. The result returns to the parent.",
        acceptCommand: "npm test",
        effectiveAutoExit: false,
        effectiveInteractive: true,
      }),
    );
    const tokens = piTokens(built.command);
    const sessionId = tokens[tokens.indexOf("--session") + 1];
    assert.deepEqual(tokens, ["pi", "--session", sessionId]);
    const sessionFile = sessionPathFromPreamble(built.scriptPreamble);
    const lines = readFileSync(sessionFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type?: string; id?: string; parentSession?: string; message?: { role?: string; content?: unknown } });
    assert.equal(lines[0]?.type, "session");
    assert.equal(lines[0]?.id, sessionId);
    assert.equal(lines[0]?.parentSession, parent);
    assert.equal(lines.some((line) => line.id === "parentmsg"), true);
    const users = lines.filter((line) => line.type === "message" && line.message?.role === "user");
    assert.equal(users.length, 3);
    const text = users.map((line) => JSON.stringify(line.message?.content));
    assert.ok(text[0]?.includes("old prompt"));
    assert.ok(text[1]?.includes("Continue in the worktree"));
    assert.equal(text[1]?.includes("/rex-done"), false);
    assert.ok(text[2]?.includes("Finish with /rex-done. The result returns to the parent."));
    assert.ok(text[2]?.includes("Before finishing, verify your work passes: `npm test`."));
    assert.equal(built.command.includes("-e"), false);
    assert.equal(built.command.includes("--tools"), false);
    assert.equal(built.command.includes("--model"), false);
    assert.equal(built.command.includes("--thinking"), false);
    assert.equal(built.command.includes("--system-prompt"), false);
    assert.equal(built.command.includes("--append-system-prompt"), false);
    assert.equal(built.command.includes("/rex-done"), false);
    assert.equal(built.command.includes("npm test"), false);
  });

  it("puts a non-worktree fork hint in the session instead of the process argv", () => {
    const parent = join(tempDir, "parent.jsonl");
    const child = join(tempDir, "child.jsonl");
    writeFileSync(
      parent,
      `${JSON.stringify({ type: "session", version: 3, id: "parent-session", cwd: "/old" })}\n${JSON.stringify({
        type: "message",
        id: "parentmsg",
        parentId: null,
        message: { role: "user", content: "old prompt" },
      })}\n`,
    );
    seedChildSessionFile({
      childSessionFile: child,
      sessionMode: "fork",
      parentSessionFile: parent,
      cwd: tempDir,
    });
    const driver = getHarnessDriver("pi");
    const built = driver.buildCommand(
      baseContext({
        taskDelivery: "direct",
        sessionMode: "fork",
        parentSessionFile: parent,
        subagentSessionFile: child,
        task: "Continue here",
        mode: "interactive",
        modeHint: "Finish with /rex-done. The result returns to the parent.",
        acceptCommand: "npm test",
        effectiveAutoExit: false,
        effectiveInteractive: true,
      }),
    );
    assert.equal(built.command.includes("Continue here"), false);
    assert.equal(built.command.includes("/rex-done"), false);
    assert.equal(built.command.includes("npm test"), false);
    assert.ok(built.scriptPreamble.includes("export PI_REX_AGENT_SEEDED_PROMPT=1"));
    assert.ok(built.scriptPreamble.includes("export PI_REX_AGENT_MODE=interactive"));
    const users = readFileSync(child, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type?: string; id?: string; message?: { role?: string; content?: unknown } })
      .filter((line) => line.type === "message" && line.message?.role === "user");
    assert.equal(users.length, 3);
    assert.equal(users[0]?.id, "parentmsg");
    assert.ok(JSON.stringify(users[1]?.message?.content).includes("Continue here"));
    assert.ok(JSON.stringify(users[2]?.message?.content).includes("Finish with /rex-done."));
    assert.ok(JSON.stringify(users[2]?.message?.content).includes("`npm test`"));
  });

  it("builds Claude, Codex, OpenCode, Grok, and custom generic harness commands", () => {
    const claude = getHarnessDriver("claude").buildCommand(baseContext({ resumeSessionId: "c-sess-1" }));
    assert.ok(claude.command.includes("claude --model claude-sonnet-4-6 --resume c-sess-1 -p"));

    const codex = getHarnessDriver("codex").buildCommand(baseContext());
    assert.ok(codex.command.includes("codex exec --model claude-sonnet-4-6 -c"));

    const opencode = getHarnessDriver("opencode").buildCommand(baseContext());
    assert.ok(opencode.command.includes("opencode run --model anthropic/claude-sonnet-4-6"));

    const grok = getHarnessDriver("grok").buildCommand(baseContext());
    assert.ok(grok.command.includes("grok --model claude-sonnet-4-6"));

    const aider = getHarnessDriver("aider", "aider --yes --model {model} --message-file {task}").buildCommand(baseContext());
    assert.ok(aider.command.includes("aider --yes --model claude-sonnet-4-6 --message-file"));
  });
});

describe("seeded worktree task", () => {
  it("submits the leaf user message and skips a branch that already has a reply", () => {
    assert.equal(
      worktreeSeededTask([
        { type: "model_change" },
        { type: "message", message: { role: "assistant", content: "done" } },
      ]),
      null,
    );
    assert.equal(
      worktreeSeededTask([
        { type: "message", message: { role: "assistant", content: "old" } },
        {
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "Continue in the worktree" }] },
        },
      ]),
      "Continue in the worktree",
    );
    assert.equal(worktreeSeededTask([]), null);
  });
});
