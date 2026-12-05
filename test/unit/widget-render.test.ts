import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createLifecycle, markCancelRequested, markInterruptRequested, observeActivity, observeBlockInspection } from "../../src/core/lifecycle.ts";
import type { AgentMode } from "../../src/core/mode.ts";
import type { RunningSubagent } from "../../src/core/runtime.ts";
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
    agent: "scout",
    rexSessionId: "s1",
    blockId: "b1",
    cwd: "/tmp",
    sessionFile: "/tmp/s.jsonl",
    sentinelFile: "/tmp/s.done",
    mode,
    closeOnDone: true,
    plan: { model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "explicit" },
    lifecycle: lc,
    abortController: new AbortController(),
  };
}

describe("Widget width, statuses, and border colors", () => {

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
    const running = observeBlockInspection(
      createLifecycle(1_000),
      { kind: "present", observedAt: 2_000, alive: true, ended: false },
      2_000,
    );
    user.lifecycle = observeActivity(running, { ts: 2_100, state: "waiting-user" }, 2_100);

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

  it("shows running details and a stopping status", () => {
    const running = makeRun("running", "scout", false);
    const stopping = makeRun("stopping", "worker", false);
    stopping.lifecycle = markCancelRequested(stopping.lifecycle, 3_000);
    const lines = renderSubagentWidgetLines([running, stopping], 80, mockTheme, 5_000);
    assert.match(lines[1], /running · bash/);
    assert.match(lines[2], /stopping…/);
  });
});
