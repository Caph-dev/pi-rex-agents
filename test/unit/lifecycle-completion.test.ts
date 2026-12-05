import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  consumeExitSidecar, waitForCompletion, writeActivitySnapshotAtomic, writeExitSidecarAtomic,
} from "../../src/core/completion.ts";
import {
  createLifecycle, markCancelRequested, markInterruptRequested, markTerminalOutcome, observeActivity, observeBlockInspection, projectLifecycle,
} from "../../src/core/lifecycle.ts";
import type { BlockInspection } from "../../src/rex/client.ts";

const alive = (observedAt: number, foregroundName = "pi"): BlockInspection => ({ kind: "present", observedAt, alive: true, ended: false, foregroundName });
const ended = (exitCode: number): BlockInspection => ({ kind: "present", observedAt: Date.now(), alive: false, ended: true, exitCode });

describe("Lifecycle and completion polling", () => {
  let tempDir: string;
  beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "rex-lifecycle-test-")); });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it("keeps interrupt intent through stale activity and live process checks until new active work", () => {
    let lc = observeActivity(createLifecycle(1_000), { ts: 2_000, state: "active", toolName: "bash" }, 2_000);
    assert.equal(projectLifecycle(lc, 2_500).status, "running");
    lc = markInterruptRequested(lc, 3_000);
    lc = observeActivity(lc, { ts: 3_000, state: "active", toolName: "read" }, 3_300);
    lc = observeBlockInspection(lc, alive(4_500), 4_500);
    assert.equal(projectLifecycle(lc, 4_500).status, "waiting");
    assert.equal(projectLifecycle(lc, 4_500).detail, "interrupted");
    lc = observeActivity(lc, { ts: 5_000, state: "active", toolName: "edit" }, 5_000);
    assert.equal(projectLifecycle(lc, 5_600).status, "running");
    assert.equal(projectLifecycle(lc, 5_600).detail, "edit");
    assert.equal(projectLifecycle(markCancelRequested(lc, 6_000), 6_000).status, "stopping");
  });

  it("tracks status and detail changes and freezes elapsed time on completion", () => {
    let lc = createLifecycle(1_000);
    assert.equal(projectLifecycle(lc).status, "starting");
    lc = observeBlockInspection(lc, alive(1_500), 1_500);
    assert.equal(projectLifecycle(lc, 1_500).status, "running");
    assert.equal(projectLifecycle(lc, 1_500).detail, "pi");
    lc = observeBlockInspection(lc, alive(1_700, "bash"), 1_700);
    assert.equal(lc.stateSince, 1_700);
    lc = observeActivity(lc, { ts: 1_800, state: "waiting-user" }, 1_800);
    lc = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 13_000);
    assert.deepEqual(projectLifecycle(lc, 13_000), {
      status: "waiting", detail: "waiting for you", isActive: false, isTerminal: false,
      elapsedMs: 12_000, stateDurationMs: 11_200,
    });
    lc = observeActivity(lc, { ts: 14_000, state: "waiting-child" }, 14_000);
    assert.equal(projectLifecycle(lc, 15_000).isActive, true);
    lc = markTerminalOutcome(lc, "completed", 15_000);
    assert.deepEqual(projectLifecycle(lc, 17_000), {
      status: "completed", isActive: false, isTerminal: true, elapsedMs: 14_000, stateDurationMs: 2_000,
    });
  });

  it("prefers and consumes a sidecar ahead of the sentinel and process inspection", async () => {
    const sessionFile = join(tempDir, "child.jsonl");
    const sentinelFile = join(tempDir, "sentinel");
    writeFileSync(sentinelFile, "127\n");
    writeExitSidecarAtomic(sessionFile, { type: "done", summary: " All good ", keepOpen: false });
    let inspections = 0;
    const result = await waitForCompletion(new AbortController().signal, {
      sessionFile, sentinelFile, intervalMs: 1,
      inspectBlock: async () => { inspections++; return ended(127); },
    });
    assert.deepEqual(result, { reason: "done", exitCode: 0, summary: "All good", keepOpen: false });
    assert.equal(consumeExitSidecar(sessionFile), null);
    assert.equal(inspections, 0);
    const failed = await waitForCompletion(new AbortController().signal, { sessionFile, sentinelFile, intervalMs: 1 });
    assert.equal(failed.exitCode, 127);
    assert.match(failed.errorMessage ?? "", /export PI_BIN=/);
  });

  it("reports activity and inspection, then picks up a late sidecar or sentinel during grace", async () => {
    const activityFile = join(tempDir, "activity.json");
    const snapshot = { ts: 10, state: "active", toolName: "read", turnCount: 2 } as const;
    writeActivitySnapshotAtomic(activityFile, snapshot);
    const sessionFile = join(tempDir, "raced.jsonl");
    const sentinelFile = join(tempDir, "sentinel");
    for (const channel of ["sidecar", "sentinel"]) {
      const callbacks: string[] = [];
      const inspection: BlockInspection = channel === "sidecar" ? ended(7) : { kind: "missing" };
      const result = await waitForCompletion(new AbortController().signal, {
        sessionFile, sentinelFile, activityFile, intervalMs: 10,
        inspectBlock: async () => {
          setTimeout(() => {
            if (channel === "sidecar") writeExitSidecarAtomic(sessionFile, { type: "done", summary: "Raced" });
            else writeFileSync(sentinelFile, "0\n");
          }, 5);
          return inspection;
        },
        onActivitySnapshot(value) { assert.deepEqual(value, snapshot); callbacks.push("activity"); },
        onBlockInspection(value) { assert.deepEqual(value, inspection); callbacks.push("process"); },
      });
      assert.deepEqual(callbacks, ["activity", "process"]);
      assert.equal(result.exitCode, 0);
      assert.equal(result.reason, channel === "sidecar" ? "done" : "sentinel");
    }
  });

  it("requires file evidence for success and reports a missing block or process exit", async () => {
    const poll = (inspection: BlockInspection) => waitForCompletion(new AbortController().signal, {
      intervalMs: 1, disappearanceGraceMs: 0, inspectBlock: async () => inspection,
    });
    const missing = await poll({ kind: "missing" });
    assert.match(missing.errorMessage ?? "", /block disappeared/);
    assert.equal(missing.exitCode, 1);
    assert.equal((await poll(ended(7))).exitCode, 7);
    assert.equal((await poll(ended(0))).reason, "error");
  });

  it("retries unavailable inspection and aborts both poll sleep and the disappearance wait", async () => {
    const ac = new AbortController();
    let polls = 0;
    const keeper = sleep(40);
    await assert.rejects(waitForCompletion(ac.signal, {
      intervalMs: 5,
      inspectBlock: async () => ({ kind: "unavailable", error: "timeout" }),
      onBlockInspection() { if (++polls === 2) ac.abort(); },
    }), { name: "AbortError" });
    await keeper;
    const grace = new AbortController();
    setTimeout(() => grace.abort(), 5);
    await assert.rejects(waitForCompletion(grace.signal, {
      intervalMs: 5, inspectBlock: async () => ({ kind: "missing" }),
    }), { name: "AbortError" });
  });
});
