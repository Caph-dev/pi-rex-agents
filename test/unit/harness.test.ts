import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { shellQuote } from "../../src/core/host-text.ts";
import { getHarnessDriver } from "../../src/harness/registry.ts";
import type { SubagentLaunchContext } from "../../src/harness/types.ts";
import { writeChildLaunchScript } from "../../src/rex/surface.ts";

describe("Harness drivers & launch script env hygiene", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-harness-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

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
