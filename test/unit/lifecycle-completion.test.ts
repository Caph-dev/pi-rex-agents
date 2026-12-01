import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  consumeExitSidecar,
  extractTerminalExitCode,
  waitForCompletion,
  writeExitSidecarAtomic,
} from "../../src/core/completion.ts";
import {
  createLifecycle,
  markCancelRequested,
  markInterruptRequested,
  observeActivity,
  observeBlockInspection,
  projectLifecycle,
} from "../../src/core/lifecycle.ts";
import { interpretRexBlockState } from "../../src/rex/inspect.ts";

describe("Lifecycle projection, stall detection & completion watcher", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-lifecycle-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("ignores stale pre-interrupt snapshots and preserves interrupted state until newer activity arrives", () => {
    let lc = createLifecycle(1_000);
    lc = observeActivity(lc, { ts: 2_000, state: "active", toolName: "bash" }, 2_000);
    assert.equal(projectLifecycle(lc, 2_500).label, "active");

    lc = markInterruptRequested(lc, 3_000);
    assert.equal(projectLifecycle(lc, 3_200).label, "interrupted");

    // Stale snapshot from before interrupt must be ignored
    lc = observeActivity(lc, { ts: 2_900, state: "active", toolName: "read" }, 3_300);
    assert.equal(projectLifecycle(lc, 3_400).label, "interrupted");

    // Newer active snapshot clears interrupt
    lc = observeActivity(lc, { ts: 3_500, state: "active", toolName: "edit" }, 3_500);
    assert.equal(projectLifecycle(lc, 3_600).label, "active");
    assert.equal(projectLifecycle(lc, 3_600).detail, "edit");
  });

  it("transitions to stalled after 10s unavailable inspection and fires recovery transition", () => {
    let lc = createLifecycle(1_000);
    let res = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 2_000);
    lc = res.lifecycle;
    assert.equal(res.stallTransition, null);
    assert.equal(projectLifecycle(lc, 5_000).label, "starting");

    res = observeBlockInspection(lc, { kind: "unavailable", error: "timeout" }, 13_000);
    lc = res.lifecycle;
    assert.equal(res.stallTransition, "entered");
    assert.equal(projectLifecycle(lc, 13_000).label, "stalled");

    res = observeBlockInspection(
      lc,
      { kind: "present", observedAt: 15_000, alive: true, ended: false, agentStatus: "working" },
      15_000,
    );
    assert.equal(res.stallTransition, "recovered");
    assert.equal(projectLifecycle(res.lifecycle, 15_000).label, "active");
  });

  it("records cancel intent immediately and blocks fallback semantics", () => {
    let lc = createLifecycle(1_000);
    lc = markCancelRequested(lc, 2_000);
    assert.equal(projectLifecycle(lc, 2_500).label, "cancelling…");
  });

  it("consumes sidecar atomically and resolves disappearance race via grace window", async () => {
    const sessionFile = join(tempDir, "child.jsonl");
    writeExitSidecarAtomic(sessionFile, { type: "done", summary: "All good", keepOpen: false });
    const first = consumeExitSidecar(sessionFile);
    assert.equal(first?.reason, "done");
    assert.equal(first?.summary, "All good");
    assert.equal(consumeExitSidecar(sessionFile), null);

    // Simulate block exiting right before sidecar lands
    const racedSession = join(tempDir, "raced.jsonl");
    setTimeout(() => {
      writeExitSidecarAtomic(racedSession, { type: "done", summary: "Raced summary" });
    }, 80);

    const ac = new AbortController();
    const result = await waitForCompletion(ac.signal, {
      sessionFile: racedSession,
      intervalMs: 50,
      disappearanceGraceMs: 600,
      inspectBlock: async () => ({
        kind: "present",
        observedAt: Date.now(),
        alive: false,
        ended: true,
        exitCode: 0,
        agentStatus: "done",
      }),
      readTerminalTail: async () => "",
    });
    assert.equal(result.reason, "done");
    assert.equal(result.summary, "Raced summary");
    assert.equal(extractTerminalExitCode("foo\n__REX_AGENT_DONE_2__\n"), 2);
  });

  it("interprets Rex process last_exit object and program_status records accurately", () => {
    const running = interpretRexBlockState(
      { last_exit: null, foreground: { pid: 42, name: "pi" } },
      { records: [{ state: "working", app: "pi" }] },
      1000,
    );
    assert.equal(running.kind, "present");
    if (running.kind === "present") {
      assert.equal(running.ended, false);
      assert.equal(running.alive, true);
      assert.equal(running.agentStatus, "working");
    }

    const exited = interpretRexBlockState(
      { last_exit: { exit_code: 7, error: "exit status 7" } },
      { records: [{ state: "done", app: "pi", msg: "Finished" }] },
      2000,
    );
    assert.equal(exited.kind, "present");
    if (exited.kind === "present") {
      assert.equal(exited.ended, true);
      assert.equal(exited.alive, false);
      assert.equal(exited.exitCode, 7);
      assert.equal(exited.agentStatus, "done");
      assert.equal(exited.statusMessage, "Finished");
    }
  });
});
