import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import {
  INITIAL_IDLE_REMINDER,
  INTERACTIVE_FINISH_LINE,
  INTERACTIVE_IDLE_REMINDER_MS,
  interactiveIdleReminder,
  resolveAgentMode,
  stepIdleReminder,
} from "../../src/core/mode.ts";
import type { RexSurfaceProvider } from "../../src/rex/surface.ts";

describe("agent mode", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("uses task when mode is omitted and rejects an unknown mode", () => {
    assert.equal(resolveAgentMode(), "task");
    assert.equal(resolveAgentMode({}), "task");
    assert.equal(resolveAgentMode({ mode: "task" }), "task");
    assert.equal(resolveAgentMode({ mode: "interactive" }), "interactive");
    assert.equal(resolveAgentMode({ mode: "specialist" }), "specialist");
    assert.throws(() => resolveAgentMode({ mode: "forever" }), /Invalid mode "forever"/);
  });

  it("launches planner as interactive and a launch without mode as task", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-mode-"));
    const preambles: string[] = [];
    const tools = new Map<string, LaunchExecute>();
    const pi = {
      getThinkingLevel: () => "off",
      registerTool(def: { name: string; execute: LaunchExecute }) {
        tools.set(def.name, def.execute);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      on() {
        return () => {};
      },
      events: {
        on() {
          return () => {};
        },
      },
    };
    const config = defaultRexAgentsConfig();
    config.rex.useEventStream = false;
    config.outcomeLedger = false;
    createRexAgentsExtension({
      agentDir: tempDir,
      config,
      surface: {
        async launchSurface(options: { scriptPreamble: string }) {
          preambles.push(options.scriptPreamble);
          throw new Error("stop before monitor");
        },
      } as unknown as RexSurfaceProvider,
    })(pi as unknown as ExtensionAPI);

    const ctx = {
      cwd: tempDir,
      model: { provider: "test", id: "parent" },
      hasUI: false,
      ui: { notify() {}, setWidget() {} },
      sessionManager: {
        getSessionFile: () => join(tempDir!, "parent.jsonl"),
        getSessionId: () => "parent-session",
      },
    };
    const launch = tools.get("rex_agent");
    assert.ok(launch);

    await assert.rejects(
      () => launch("1", { name: "plan", task: "design", agent: "planner" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[0] ?? "", /export PI_REX_AGENT_MODE=interactive/);
    assert.equal((preambles[0] ?? "").includes("PI_REX_AGENT_AUTO_EXIT"), false);
    assert.equal((preambles[0] ?? "").includes("PI_REX_AGENT_PERSISTENT"), false);

    await assert.rejects(
      () => launch("2", { name: "plan", task: "design", agent: "planner", mode: "task" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[1] ?? "", /export PI_REX_AGENT_MODE=task/);
    assert.match(preambles[1] ?? "", /export PI_REX_AGENT_AUTO_EXIT=1/);

    await assert.rejects(
      () => launch("3", { name: "scout", task: "look", agent: "scout" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[2] ?? "", /export PI_REX_AGENT_MODE=task/);

    await assert.rejects(
      () =>
        launch(
          "4",
          { name: "job", task: "do", persistent: true, interactive: true },
          undefined,
          undefined,
          ctx,
        ),
      /stop before monitor/,
    );
    assert.match(preambles[3] ?? "", /export PI_REX_AGENT_MODE=task/);
    assert.equal((preambles[3] ?? "").includes("PI_REX_AGENT_PERSISTENT"), false);

    await assert.rejects(
      () => launch("5", { name: "spec", task: "stay", mode: "specialist" }, undefined, undefined, ctx),
      /stop before monitor/,
    );
    assert.match(preambles[4] ?? "", /export PI_REX_AGENT_MODE=specialist/);
    assert.match(preambles[4] ?? "", /export PI_REX_AGENT_PERSISTENT=1/);
    assert.equal((preambles[4] ?? "").includes("PI_REX_AGENT_AUTO_EXIT"), false);

    await assert.rejects(
      () => launch("6", { name: "bad", task: "do", mode: "forever" }, undefined, undefined, ctx),
      /Invalid mode "forever"/,
    );
    assert.equal(preambles.length, 5);
  });

  it("reminds once per idle stretch and waits for the child to be active again", () => {
    assert.equal(INTERACTIVE_IDLE_REMINDER_MS, 300_000);
    assert.equal(INTERACTIVE_FINISH_LINE, "Finish with /rex-done. The result returns to the parent.");
    assert.equal(
      interactiveIdleReminder("scout", "ab12"),
      'Interactive subagent "scout" (ab12) has been idle for 5 minutes. Finish with /rex-done. The result returns to the parent.',
    );

    let step = stepIdleReminder(INITIAL_IDLE_REMINDER, false, 0);
    assert.equal(step.remind, false);
    assert.equal(step.state.phase, "idle");
    step = stepIdleReminder(step.state, false, INTERACTIVE_IDLE_REMINDER_MS - 1);
    assert.equal(step.remind, false);
    step = stepIdleReminder(step.state, true, 1_000);
    assert.equal(step.state.phase, "watching");
    assert.equal(step.remind, false);
    step = stepIdleReminder(step.state, false, 1_000);
    assert.equal(step.remind, false);
    step = stepIdleReminder(step.state, false, 1_000 + INTERACTIVE_IDLE_REMINDER_MS);
    assert.equal(step.remind, true);
    assert.equal(step.state.phase, "latched");
    step = stepIdleReminder(step.state, false, 1_000 + INTERACTIVE_IDLE_REMINDER_MS + 60_000);
    assert.equal(step.remind, false);
    step = stepIdleReminder(step.state, true, 2_000_000);
    step = stepIdleReminder(step.state, false, 2_000_000);
    step = stepIdleReminder(step.state, false, 2_000_000 + INTERACTIVE_IDLE_REMINDER_MS);
    assert.equal(step.remind, true);
  });
});

type LaunchExecute = (
  id: string,
  params: {
    name: string;
    task: string;
    agent?: string;
    mode?: string;
    persistent?: boolean;
    interactive?: boolean;
  },
  signal: undefined,
  onUpdate: undefined,
  ctx: {
    cwd: string;
    model: { provider: string; id: string };
    hasUI: boolean;
    ui: { notify: () => void; setWidget: () => void };
    sessionManager: { getSessionFile: () => string; getSessionId: () => string };
  },
) => Promise<unknown>;
