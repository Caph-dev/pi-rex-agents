import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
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
