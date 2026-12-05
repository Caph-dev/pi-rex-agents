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
  createLifecycle, markCancelRequested, markInterruptRequested, observeActivity, observeBlockInspection, projectLifecycle,
} from "../../src/core/lifecycle.ts";
import type { BlockInspection } from "../../src/rex/client.ts";

const alive = (observedAt: number): BlockInspection => ({ kind: "present", observedAt, alive: true, ended: false, foregroundName: "pi" });
const ended = (exitCode: number): BlockInspection => ({ kind: "present", observedAt: Date.now(), alive: false, ended: true, exitCode });

describe("Lifecycle and completion polling", () => {
  let tempDir: string;
  beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "rex-lifecycle-test-")); });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it("keeps interrupt intent through stale activity and live process checks until new active work", () => {
    let lc = observeActivity(createLifecycle(1_000), { ts: 2_000, state: "active", toolName: "bash" }, 2_000);
    assert.equal(projectLifecycle(lc, 2_500).label, "active");
    lc = markInterruptRequested(lc, 3_000);
    lc = observeActivity(lc, { ts: 2_900, state: "active", toolName: "read" }, 3_300);
    lc = observeBlockInspection(lc, alive(4_500), 4_500).lifecycle;
    assert.equal(projectLifecycle(lc, 4_500).label, "interrupted");
    lc = observeActivity(lc, { ts: 5_000, state: "active", toolName: "edit" }, 5_000);
    assert.equal(projectLifecycle(lc, 5_600).label, "active");
    assert.equal(projectLifecycle(lc, 5_600).detail, "edit");
    assert.equal(projectLifecycle(markCancelRequested(lc, 6_000), 6_000).label, "cancelling…");
  });

  it("projects a live process as running and detects sustained inspection failures", () => {
    let lc = observeBlockInspection(createLifecycle(1_000), alive(1_500), 1_500).lifecycle;
    assert.equal(projectLifecycle(lc, 1_500).label, "running");
    assert.equal(projectLifecycle(lc, 1_500).detail, "pi");
    const snapshot = { ts: 1_800, state: "waiting-user" } as const;
    lc = observeActivity(lc, snapshot, 1_800);
    const unavailable = { kind: "unavailable", error: "timeout" } as const;
    const first = observeBlockInspection(lc, unavailable, 2_000);
    assert.equal(first.stallTransition, null);
    lc = observeActivity(first.lifecycle, snapshot, 13_000);
    const stalled = observeBlockInspection(lc, unavailable, 13_000);
    assert.equal(stalled.stallTransition, "entered");
    assert.equal(projectLifecycle(stalled.lifecycle, 13_000).label, "stalled");
    const recovered = observeBlockInspection(stalled.lifecycle, alive(15_000), 15_000);
    assert.equal(recovered.stallTransition, "recovered");
    assert.equal(projectLifecycle(recovered.lifecycle, 15_000).label, "waiting for you");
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
      onTick() { if (++polls === 2) ac.abort(); },
    }), { name: "AbortError" });
    await keeper;
    const grace = new AbortController();
    setTimeout(() => grace.abort(), 5);
    await assert.rejects(waitForCompletion(grace.signal, {
      intervalMs: 5, inspectBlock: async () => ({ kind: "missing" }),
    }), { name: "AbortError" });
  });
});
