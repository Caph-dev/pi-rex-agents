import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import {
  createLifecycle, markCancelRequested, markInterruptRequested, markTerminalOutcome,
  observeActivity, observeBlockInspection,
} from "../../src/core/lifecycle.ts";
import { PARENT_INTERACTIVE_FINISH_LINE, type AgentMode } from "../../src/core/mode.ts";
import { createRuntimeState, type RunningSubagent } from "../../src/core/runtime.ts";
import { buildWidgetHeaderLine, createWidgetController, renderSubagentWidgetLines } from "../../src/extension/widget.ts";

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
    agent: "scout",
    rexSessionId: "s1",
    blockId: "b1",
    cwd: "/tmp",
    sessionFile: "/tmp/s.jsonl",
    exitSidecarFile: `/tmp/exit-${id}.json`,
    sentinelFile: "/tmp/s.done",
    mode,
    closeOnDone: true,
    plan: { model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "explicit" },
    lifecycle: lc,
    abortController: new AbortController(),
  };
}

describe("Widget width, statuses, and border colors", () => {

  it("respects visibleWidth(line) <= width and filters terminal runs from counts", () => {
    const done = makeRun("r4", "Finished", false);
    done.lifecycle = markTerminalOutcome(done.lifecycle, "completed", 4_000);
    const runs = [
      makeRun("r1", "VeryLongSubagentNameForAuthenticationReconnaissance", false),
      makeRun("r2", "SecondWorker", true),
      makeRun("r3", "Planner", false, "interactive"),
      done,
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
      assert.ok(lines[0].includes("2 active · 1 waiting"));
      assert.equal(lines.some((line) => line.includes("Finished")), false);
      assert.equal(lines.some((line) => line.includes(PARENT_INTERACTIVE_FINISH_LINE)), width >= 80);
    }
  });

  it("shows waiting for you and waiting on child as different labels", () => {
    const user = makeRun("user", "planner", false, "interactive");
    const running = observeBlockInspection(
      createLifecycle(1_000),
      { kind: "present", observedAt: 2_000, alive: true, ended: false },
      2_000,
    );
    user.lifecycle = observeActivity(running, { ts: 2_100, state: "waiting-user" }, 2_100);

    const child = makeRun("child", "worker", false);
    child.lifecycle = observeActivity(
      createLifecycle(1_000),
      { ts: 2_000, state: "waiting-child" },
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

  it("shows the parent finish hint for interactive children or task children paused waiting for user", () => {
    const interactive = renderSubagentWidgetLines(
      [makeRun("r1", "plan", false, "interactive")],
      80,
      mockTheme,
      5_000,
    ).join("\n");
    assert.equal(interactive.includes(PARENT_INTERACTIVE_FINISH_LINE), true);

    const pausedTask = makeRun("r2", "wt-worker", false, "task");
    pausedTask.lifecycle = observeActivity(pausedTask.lifecycle, { ts: 3_000, state: "waiting-user" }, 3_000);
    assert.equal(renderSubagentWidgetLines([pausedTask], 80, mockTheme, 5_000).join("\n").includes(PARENT_INTERACTIVE_FINISH_LINE), true);

    const task = renderSubagentWidgetLines([makeRun("r1", "scout", false)], 80, mockTheme, 5_000).join("\n");
    assert.equal(task.includes("/rex-done"), false);
  });

  it("switches border color to amber (warning) when activeCount === 0 and reports stopping separately", () => {
    const activeHeader = buildWidgetHeaderLine(80, 1, 0, colorTagTheme);
    assert.ok(activeHeader.includes("<accent>"));

    const waitingOnlyHeader = buildWidgetHeaderLine(80, 0, 2, colorTagTheme);
    assert.ok(waitingOnlyHeader.includes("<warning>"));

    const running = makeRun("running", "scout", false);
    const stopping = makeRun("stopping", "worker", false);
    stopping.lifecycle = markCancelRequested(stopping.lifecycle, 3_000);
    const lines = renderSubagentWidgetLines([running, stopping], 80, mockTheme, 5_000);
    assert.ok(lines[0].includes("1 active · 0 waiting · 1 stopping"));
    assert.match(lines[1], /running · bash/);
    assert.match(lines[2], /stopping…/);
  });

  it("dynamically toggles refresh timer with config and active non-terminal runs", () => {
    const running = makeRun("running", "scout", false);
    const runtime = createRuntimeState();
    const config = defaultRexAgentsConfig();
    config.status.enabled = false;
    const widgets: unknown[] = [];
    const ctx = { ui: { setWidget(_id: string, value: unknown) { widgets.push(value); } } } as unknown as ExtensionContext;
    runtime.liveCtx = ctx;
    const controller = createWidgetController({ runtime, config });

    runtime.runningSubagents.set(running.id, running);
    controller.updateWidget(ctx);
    assert.equal(runtime.widgetInterval, null);
    assert.equal(widgets.at(-1), undefined);

    config.status.enabled = true;
    controller.updateWidget(ctx);
    assert.notEqual(runtime.widgetInterval, null);
    assert.notEqual(widgets.at(-1), undefined);

    runtime.runningSubagents.clear();
    controller.updateWidget(ctx);
    assert.equal(runtime.widgetInterval, null);
    assert.equal(widgets.at(-1), undefined);
  });
});
