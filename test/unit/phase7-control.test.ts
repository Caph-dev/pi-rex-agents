import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RexSurfaceProvider } from "../../src/rex/surface.ts";
import { writeExitSidecarAtomic } from "../../src/core/completion.ts";
import { defaultRexAgentsConfig } from "../../src/core/config.ts";
import { createLifecycle } from "../../src/core/lifecycle.ts";
import { INITIAL_IDLE_REMINDER } from "../../src/core/mode.ts";
import {
  monitorOrdinaryRun,
  REX_RESULT_MESSAGE_TYPE,
  type RunningSubagent,
  type SubagentResultDetails,
  type SubagentRuntimeState,
} from "../../src/core/runner.ts";

describe("phase 7 child control", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-phase7-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("a failed completion leaves keepOpen true when closeOnDone is true", async () => {
    const screenReads: number[] = [];
    const closed: string[] = [];
    const runtime = emptyRuntime();
    const deps = {
      runtime,
      config: { ...defaultRexAgentsConfig(), outcomeLedger: false },
      surface: {
        async readScreen(_sessionId: string, _blockId: string, lines = 40) {
          screenReads.push(lines);
          return "pi: command not found\n__REX_AGENT_DONE_127__\n";
        },
        async closeBlock(_sessionId: string, blockId: string) {
          closed.push(blockId);
        },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    const failed = makeRun(tempDir, "fail-1", "scout-auth");
    failed.closeOnDone = true;
    writeExitSidecarAtomic(failed.sessionFile, {
      type: "error",
      errorMessage: "Subagent process exited with code 127.",
      keepOpen: false,
    });
    runtime.runningSubagents.set(failed.id, failed);
    await monitorOrdinaryRun(
      deps,
      failed,
      null,
      "pi",
      async (ctx) => {
        const screen = await ctx.readScreen(120);
        return { summary: screen.replace(/__REX_AGENT_DONE_\d+__/g, "").trim() };
      },
      tempDir,
    );

    const failedDelivery = runtime.heldDeliveries.at(-1);
    assert.equal(failedDelivery?.customType, REX_RESULT_MESSAGE_TYPE);
    const failedDetails = failedDelivery?.details as SubagentResultDetails;
    assert.equal(failedDetails.outcome, "failed");
    assert.equal(failedDetails.keepOpen, true);
    assert.equal(failedDetails.summary.includes("command not found"), true);
    assert.equal(failedDetails.summary.includes("__REX_AGENT_DONE_127__"), false);
    assert.deepEqual(screenReads, [120]);
    assert.deepEqual(closed, []);

    const succeeded = makeRun(tempDir, "ok-1", "scout-auth");
    succeeded.closeOnDone = true;
    writeExitSidecarAtomic(succeeded.sessionFile, {
      type: "done",
      summary: "PONG",
      keepOpen: false,
    });
    runtime.runningSubagents.set(succeeded.id, succeeded);
    await monitorOrdinaryRun(deps, succeeded, null, "pi", async () => ({ summary: "PONG" }), tempDir);
    const successDelivery = runtime.heldDeliveries.at(-1);
    const successDetails = successDelivery?.details as SubagentResultDetails;
    assert.equal(successDetails.outcome, "completed");
    assert.equal(successDetails.keepOpen, false);
    assert.deepEqual(closed, [succeeded.blockId]);

    const stayed = makeRun(tempDir, "stay-1", "planner");
    stayed.closeOnDone = false;
    writeExitSidecarAtomic(stayed.sessionFile, { type: "done", summary: "plan", keepOpen: true });
    runtime.runningSubagents.set(stayed.id, stayed);
    await monitorOrdinaryRun(deps, stayed, null, "pi", async () => ({ summary: "plan" }), tempDir);
    const stayedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(stayedDetails.keepOpen, true);
    assert.deepEqual(closed, [succeeded.blockId]);
  });
});

function emptyRuntime(): SubagentRuntimeState {
  return {
    runningSubagents: new Map(),
    heldDeliveries: [],
    eventWatchers: new Map(),
  };
}

function makeRun(root: string, id: string, name: string): RunningSubagent {
  return {
    id,
    name,
    task: "ping",
    cli: "pi",
    supportsTurnInterrupt: true,
    rexSessionId: `session-${id}`,
    windowId: `window-${id}`,
    blockId: `block-${id}`,
    worktreeSession: false,
    cwd: root,
    sessionFile: join(root, `${id}.jsonl`),
    artifactDir: root,
    sentinelFile: join(root, `${id}.done`),
    mode: "task",
    interactive: false,
    autoExit: true,
    closeOnDone: true,
    persistent: false,
    idleReminder: INITIAL_IDLE_REMINDER,
    notify: false,
    plans: [{ model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "parent" }],
    planIndex: 0,
    attemptedModels: ["p/m"],
    lifecycle: createLifecycle(1_000),
    abortController: new AbortController(),
    launchOptionsSnapshot: { name, task: "ping" },
  };
}
