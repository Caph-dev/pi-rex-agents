import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createLifecycle, markInterruptRequested, observeActivity, observeBlockInspection } from "../../src/core/lifecycle.ts";
import { INITIAL_IDLE_REMINDER, type AgentMode } from "../../src/core/mode.ts";
import type { RunningSubagent } from "../../src/core/runner.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import { buildWidgetHeaderLine, renderSubagentWidgetLines } from "../../src/extension/widget.ts";

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const colorTagTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function makeRun(id: string, name: string, interrupted: boolean, mode: AgentMode = "task"): RunningSubagent {
  let lc = createLifecycle(1_000);
  lc = observeActivity(lc, { ts: 2_000, state: "active", toolName: "bash" }, 2_000);
  if (interrupted) lc = markInterruptRequested(lc, 3_000);
  return {
    id,
    name,
    task: "task",
    agent: "scout",
    cli: "pi",
    supportsTurnInterrupt: true,
    rexSessionId: "s1",
    windowId: "w1",
    blockId: "b1",
    worktreeSession: false,
    cwd: "/tmp",
    sessionFile: "/tmp/s.jsonl",
    artifactDir: "/tmp",
    sentinelFile: "/tmp/s.done",
    mode,
    interactive: mode === "interactive",
    autoExit: mode === "task",
    closeOnDone: true,
    persistent: mode === "specialist",
    idleReminder: INITIAL_IDLE_REMINDER,
    notify: false,
    plans: [{ model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "explicit" }],
    planIndex: 0,
    attemptedModels: ["p/m"],
    lifecycle: lc,
    abortController: new AbortController(),
    launchOptionsSnapshot: { name, task: "task" },
  };
}

describe("Widget width invariants, amber border & tool/command registration", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "rex-widget-test-"));
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("respects visibleWidth(line) <= width at widths 40, 80, and 120", () => {
    const runs = [
      makeRun("r1", "VeryLongSubagentNameForAuthenticationReconnaissance", false),
      makeRun("r2", "SecondWorker", true),
      makeRun("r3", "Planner", false, "interactive"),
    ];

    for (const width of [40, 80, 120]) {
      const lines = renderSubagentWidgetLines(runs, width, mockTheme, 5_000);
      assert.ok(lines.length >= 4);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `Line exceeded width ${width}: (${visibleWidth(line)}) "${line}"`,
        );
      }
      assert.ok(lines[0].includes("2 active · 1 open"));
      assert.equal(lines.some((line) => line.includes("Finish with /rex-done. The result returns to the parent.")), width >= 80);
    }
  });

  it("shows waiting for you and waiting on child as different labels", () => {
    const user = makeRun("user", "planner", false, "interactive");
    let userLife = createLifecycle(1_000);
    userLife = observeBlockInspection(
      userLife,
      { kind: "present", observedAt: 2_000, alive: true, ended: false, agentStatus: "idle" },
      2_000,
    ).lifecycle;
    user.lifecycle = userLife;

    const child = makeRun("child", "worker", false);
    child.lifecycle = observeActivity(
      createLifecycle(1_000),
      { ts: 2_000, state: "waiting-child", toolName: "grandchildren" },
      2_000,
    );

    const lines = renderSubagentWidgetLines([user, child], 80, mockTheme, 5_000);
    const text = lines.join("\n");
    assert.equal(text.includes("waiting for you"), true);
    assert.equal(text.includes("waiting on child"), true);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 80);
    }
  });

  it("shows the finish line only for an interactive child", () => {
    const interactive = renderSubagentWidgetLines(
      [makeRun("r1", "plan", false, "interactive")],
      80,
      mockTheme,
      5_000,
    ).join("\n");
    assert.equal(interactive.includes("Finish with /rex-done. The result returns to the parent."), true);
    const task = renderSubagentWidgetLines([makeRun("r1", "scout", false)], 80, mockTheme, 5_000).join("\n");
    assert.equal(task.includes("/rex-done"), false);
  });

  it("switches border color to amber (warning) when activeCount === 0", () => {
    const activeHeader = buildWidgetHeaderLine(80, 1, 0, colorTagTheme);
    assert.ok(activeHeader.includes("<accent>"));

    const openOnlyHeader = buildWidgetHeaderLine(80, 0, 2, colorTagTheme);
    assert.ok(openOnlyHeader.includes("<warning>"));
  });

  it("registers all 10 rex_agents tools and 7 rex-* commands without legacy name collisions", () => {
    const registeredTools: Array<{ name: string; namespace?: { name: string }; defaultActive?: boolean }> = [];
    const registeredCommands: string[] = [];
    const registeredRenderers: string[] = [];

    const mockPi = {
      registerTool: (def: { name: string; namespace?: { name: string }; defaultActive?: boolean }) =>
        registeredTools.push(def),
      registerCommand: (name: string) => registeredCommands.push(name),
      registerMessageRenderer: (name: string) => registeredRenderers.push(name),
      on: () => () => {},
      events: { on: () => () => {} },
    } as unknown as ExtensionAPI;

    const ext = createRexAgentsExtension({ agentDir });
    ext(mockPi);

    const toolNames = registeredTools.map((t) => t.name).sort();
    assert.deepEqual(
      toolNames,
      [
        "rex_agent",
        "rex_agent_cancel",
        "rex_agent_interrupt",
        "rex_agent_list",
        "rex_agent_resume",
        "rex_agent_send",
        "rex_agent_stop",
        "rex_agent_write_models",
        "rex_worktree_list",
        "rex_worktree_remove",
      ].sort(),
    );

    for (const t of registeredTools) {
      assert.equal(t.namespace?.name, "rex_agents");
    }
    const writeTool = registeredTools.find((t) => t.name === "rex_agent_write_models");
    assert.equal(writeTool?.defaultActive, false);

    assert.deepEqual(
      registeredCommands.sort(),
      ["rex-agent", "rex-agents", "rex-doctor", "rex-init", "rex-iterate", "rex-plan", "rex-worktree"],
    );
    assert.deepEqual(registeredRenderers.sort(), ["rex_agent_result", "rex_agent_status"]);
  });
});
