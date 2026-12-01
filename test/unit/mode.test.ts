import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INITIAL_IDLE_REMINDER,
  INTERACTIVE_FINISH_LINE,
  INTERACTIVE_IDLE_REMINDER_MS,
  interactiveIdleReminder,
  resolveAgentMode,
  stepIdleReminder,
} from "../../src/core/mode.ts";

describe("agent mode", () => {
  it("maps old fields onto task, interactive, and specialist", () => {
    assert.equal(resolveAgentMode({}).mode, "task");
    assert.equal(resolveAgentMode({ roleAutoExit: true }).mode, "task");
    assert.equal(resolveAgentMode({ roleAutoExit: false }).mode, "interactive");
    assert.equal(resolveAgentMode({ roleInteractive: true }).mode, "interactive");
    assert.equal(resolveAgentMode({ persistent: true, roleAutoExit: true }).mode, "specialist");
    assert.equal(resolveAgentMode({ interactive: true, roleAutoExit: true }).mode, "interactive");
    assert.equal(resolveAgentMode({ interactive: false, roleAutoExit: true }).mode, "task");
    assert.equal(resolveAgentMode({ interactive: false, roleAutoExit: false }).mode, "interactive");
    assert.equal(resolveAgentMode({ persistent: true, interactive: true }).mode, "specialist");
    assert.equal(resolveAgentMode({ mode: "task", persistent: true, interactive: true }).mode, "task");
    assert.equal(resolveAgentMode({ persistent: false }).mode, "task");
  });

  it("adds one deprecation line only when an old field is used without mode", () => {
    assert.equal(resolveAgentMode({ roleAutoExit: true }).deprecation, undefined);
    assert.equal(resolveAgentMode({ mode: "task", persistent: true }).deprecation, undefined);
    assert.equal(
      resolveAgentMode({ persistent: true }).deprecation,
      'persistent is deprecated. Set mode to "task", "interactive", or "specialist".',
    );
    assert.equal(
      resolveAgentMode({ interactive: true }).deprecation,
      'interactive is deprecated. Set mode to "task", "interactive", or "specialist".',
    );
    assert.equal(
      resolveAgentMode({ persistent: false, interactive: false }).deprecation,
      'persistent and interactive are deprecated. Set mode to "task", "interactive", or "specialist".',
    );
    assert.throws(() => resolveAgentMode({ mode: "forever" }), /Invalid mode "forever"/);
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
