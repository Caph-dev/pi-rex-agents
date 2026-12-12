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
  clearCancelRequested, createLifecycle, markCancelConfirmed, markCancelRequested, markInterruptRequested,
  markTerminalOutcome, observeActivity, observeBlockInspection, projectLifecycle,
} from "../../src/core/lifecycle.ts";
import type { BlockInspection } from "../../src/rex/client.ts";

const alive = (observedAt: number, foregroundName = "pi"): BlockInspection => ({ kind: "present", observedAt, alive: true, ended: false, foregroundName });
const ended = (exitCode: number): BlockInspection => ({ kind: "present", observedAt: Date.now(), alive: false, ended: true, exitCode });

describe("Lifecycle and completion polling", () => {
  let tempDir: string;
  beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "rex-lifecycle-test-")); });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it("keeps interrupt request through stale activity and accepts same-millisecond interrupted confirmation", () => {
    let lc = observeActivity(createLifecycle(1_000), { ts: 2_000, state: "active", toolName: "bash" }, 2_000);
    assert.equal(projectLifecycle(lc, 2_500).status, "running");
    lc = markInterruptRequested(lc, 3_000);
    // Activity timestamp strictly earlier than interruptRequestedAt is ignored
    lc = observeActivity(lc, { ts: 2_999, state: "active", toolName: "read" }, 3_300);
    lc = observeBlockInspection(lc, alive(4_500), 4_500);
    assert.equal(projectLifecycle(lc, 4_500).status, "waiting");
    assert.equal(projectLifecycle(lc, 4_500).detail, "interrupt requested");
    // Child writing interrupted at ts === interruptRequestedAt is accepted (not dropped as stale)
    lc = observeActivity(lc, { ts: 3_000, state: "interrupted" }, 4_800);
    assert.equal(projectLifecycle(lc, 4_900).detail, "interrupted");
    lc = observeActivity(lc, { ts: 5_000, state: "active", toolName: "edit" }, 5_000);
    assert.equal(projectLifecycle(lc, 5_600).status, "running");
    assert.equal(projectLifecycle(lc, 5_600).detail, "edit");
    const stopping = markCancelRequested(lc, 6_000);
    assert.equal(projectLifecycle(stopping, 6_000).status, "stopping");
    const reverted = clearCancelRequested(stopping, 6_100);
    assert.equal(projectLifecycle(reverted, 6_100).status, "running");
    const confirmed = markCancelConfirmed(stopping, 6_200);
    assert.equal(projectLifecycle(clearCancelRequested(confirmed, 6_300), 6_300).status, "stopping");
  });

  it("surfaces monitor unavailability after 3 failures and startup silence (including stuck at starting) after 30s", () => {
    let lc = createLifecycle(1_000);
    assert.equal(projectLifecycle(lc, 5_000).status, "starting");
    assert.equal(projectLifecycle(lc, 35_000).detail, "no child activity (/rex-doctor)");
    assert.equal(projectLifecycle(lc, 35_000).isActive, false);

    // Even after child writes initial "starting" snapshot, never entering active work still triggers startup warning at 30s
    lc = observeActivity(lc, { ts: 1_500, state: "starting" }, 1_500);
    lc = observeBlockInspection(lc, alive(2_000), 2_000);
    assert.equal(projectLifecycle(lc, 35_000).detail, "no child activity (/rex-doctor)");
    assert.equal(projectLifecycle(lc, 35_000).isActive, false);

    lc = observeActivity(lc, { ts: 2_000, state: "active", toolName: "read" }, 2_000);
    lc = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 3_000);
    lc = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 4_000);
    assert.equal(projectLifecycle(lc, 4_000).status, "running");
    lc = observeActivity(lc, { ts: 2_000, state: "active", toolName: "read" }, 4_500);
    lc = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 5_000);
    assert.deepEqual(projectLifecycle(lc, 5_000), {
      status: "waiting", detail: "monitor unavailable", isActive: false, isTerminal: false,
      elapsedMs: 4_000, stateDurationMs: 0,
    });
    lc = observeBlockInspection(lc, alive(6_000), 6_000);
    assert.equal(projectLifecycle(lc, 6_000).status, "running");
  });

  it("tracks status and detail changes and freezes elapsed time on completion", () => {
    let lc = createLifecycle(1_000);
    assert.equal(projectLifecycle(lc, 1_100).status, "starting");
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

  it("prefers and consumes a run-scoped sidecar ahead of sentinel and tags fromSidecar accurately", async () => {
    const exitFile = join(tempDir, "exit-r1.json");
    const sentinelFile = join(tempDir, "sentinel");
    writeFileSync(sentinelFile, "127\n");
    writeExitSidecarAtomic(exitFile, { type: "done", summary: " All good ", keepOpen: false });
    let inspections = 0;
    const result = await waitForCompletion(new AbortController().signal, {
      exitFile, sentinelFile, intervalMs: 1,
      inspectBlock: async () => { inspections++; return ended(127); },
    });
    assert.deepEqual(result, { reason: "done", exitCode: 0, fromSidecar: true, summary: "All good", keepOpen: false });
    assert.equal(consumeExitSidecar(exitFile), null);
    assert.equal(inspections, 0);

    writeFileSync(exitFile, "{ bad json");
    const malformed = consumeExitSidecar(exitFile);
    assert.equal(malformed?.reason, "error");
    assert.equal(malformed?.fromSidecar, true);
    assert.match(malformed?.errorMessage ?? "", /Malformed subagent completion sidecar/);
    assert.equal(consumeExitSidecar(exitFile), null);

    const failed = await waitForCompletion(new AbortController().signal, { exitFile, sentinelFile, intervalMs: 1 });
    assert.equal(failed.exitCode, 127);
    assert.equal(failed.fromSidecar, false);
    assert.match(failed.errorMessage ?? "", /PI_BIN=\/path\/to\/pi/);
  });

  it("reports activity and inspection, then picks up a late sidecar or sentinel during grace", async () => {
    const activityFile = join(tempDir, "activity.json");
    const snapshot = { ts: 10, state: "active", toolName: "read" } as const;
    writeActivitySnapshotAtomic(activityFile, snapshot);
    const exitFile = join(tempDir, "exit-raced.json");
    const sentinelFile = join(tempDir, "sentinel");
    for (const channel of ["sidecar", "sentinel"]) {
      const callbacks: string[] = [];
      const inspection: BlockInspection = channel === "sidecar" ? ended(7) : { kind: "missing" };
      const result = await waitForCompletion(new AbortController().signal, {
        exitFile, sentinelFile, activityFile, intervalMs: 10,
        inspectBlock: async () => {
          setTimeout(() => {
            if (channel === "sidecar") writeExitSidecarAtomic(exitFile, { type: "done", summary: "Raced" });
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
    assert.equal(missing.fromSidecar, false);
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
