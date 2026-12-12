import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeExitSidecarAtomic, writePingSidecarAtomic } from "../../src/core/completion.ts";
import { defaultRexAgentsConfig, getWorktreeRegistryPath } from "../../src/core/config.ts";
import { stopSubagent } from "../../src/core/control.ts";
import { createLifecycle, observeActivity, projectLifecycle } from "../../src/core/lifecycle.ts";
import { monitorRun } from "../../src/core/monitor.ts";
import {
  cleanupRuntimeOnShutdown, createRuntimeState, deliverCustomMessage, flushHeldDeliveries, getSharedRuntimeState,
  matchesTargetSession, REX_RESULT_MESSAGE_TYPE, type RunningSubagent, type SubagentResultDetails,
} from "../../src/core/runtime.ts";
import { getSessionLockPath, writeLaunchPolicy } from "../../src/core/session.ts";
import { canonicalPath, createManagedWorktree, readWorktreeRegistry, removeManagedWorktree, upsertWorktreeRecord } from "../../src/core/worktree.ts";
import { inspectParentPi } from "../../src/extension/doctor.ts";
import { createRexAgentsExtension } from "../../src/extension/index.ts";
import { RexClient, RexCliError, type RexExecutor } from "../../src/rex/client.ts";
import { RexSurfaceProvider, type SurfaceLaunchOptions } from "../../src/rex/surface.ts";

describe("Rex extension control & product contracts", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rex-extension-control-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("a failed completion leaves keepOpen true when closeOnDone is true", async () => {
    const screenReads: number[] = [];
    const closed: string[] = [];
    const runtime = createRuntimeState();
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async readScreen(_sessionId: string, _blockId: string, lines = 40) {
          screenReads.push(lines);
          return "pi: command not found\n";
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
    // Process-level startup failure (code 127, no child sidecar) captures pane screen for diagnosis
    writeFileSync(failed.sentinelFile, "127\n");
    runtime.runningSubagents.set(failed.id, failed);
    await monitorRun(deps, failed, tempDir);

    const failedDelivery = runtime.heldDeliveries.at(-1);
    assert.equal(failedDelivery?.customType, REX_RESULT_MESSAGE_TYPE);
    const failedDetails = failedDelivery?.details as SubagentResultDetails;
    assert.equal(failedDetails.outcome, "failed");
    assert.equal(failedDetails.keepOpen, true);
    assert.equal(failedDetails.summary, "pi: command not found");
    assert.deepEqual(screenReads, [120]);
    assert.deepEqual(closed, []);

    // Child-emitted session-switch error sidecar (fromSidecar: true) MUST NEVER capture Rex screen (prevents leaking session B)
    const switched = makeRun(tempDir, "switch-1", "interactive-child");
    switched.closeOnDone = true;
    writeExitSidecarAtomic(switched.exitSidecarFile, {
      type: "error",
      errorMessage: "Subagent left its managed session via /resume before completing.",
      keepOpen: true,
    });
    runtime.runningSubagents.set(switched.id, switched);
    await monitorRun(deps, switched, tempDir);
    const switchedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(switchedDetails.outcome, "failed");
    assert.equal(switchedDetails.summary, "");
    assert.deepEqual(screenReads, [120]);

    const succeeded = makeRun(tempDir, "ok-1", "scout-auth");
    succeeded.closeOnDone = true;
    writeExitSidecarAtomic(succeeded.exitSidecarFile, {
      type: "done",
      summary: "PONG",
      keepOpen: false,
    });
    runtime.runningSubagents.set(succeeded.id, succeeded);
    await monitorRun(deps, succeeded, tempDir);
    const successDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(successDetails.outcome, "completed");
    assert.equal(successDetails.keepOpen, false);
    assert.deepEqual(closed, [succeeded.blockId]);

    const stayed = makeRun(tempDir, "stay-1", "planner");
    stayed.closeOnDone = false;
    writeExitSidecarAtomic(stayed.exitSidecarFile, { type: "done", summary: "plan", keepOpen: true });
    runtime.runningSubagents.set(stayed.id, stayed);
    await monitorRun(deps, stayed, tempDir);
    const stayedDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(stayedDetails.keepOpen, true);
    assert.deepEqual(closed, [succeeded.blockId]);
    assert.deepEqual(screenReads, [120]);
  });

  it("fails the run and keeps the pane open when parent accept verification is rejected OR times out (error)", async () => {
    const closed: string[] = [];
    const runtime = createRuntimeState();
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async closeBlock(_s: string, b: string) { closed.push(b); },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    // Case 1: rejected (nonzero exit)
    const rejectedRun = makeRun(tempDir, "accept-reject", "worker");
    rejectedRun.closeOnDone = true;
    rejectedRun.accept = { run: 'echo "ASSERT_FAILURE_DETAIL" >&2; exit 2' };
    writeExitSidecarAtomic(rejectedRun.exitSidecarFile, { type: "done", summary: "I think it works", keepOpen: false });
    runtime.runningSubagents.set(rejectedRun.id, rejectedRun);
    await monitorRun(deps, rejectedRun, tempDir);
    const rejDelivery = runtime.heldDeliveries.at(-1);
    const rejDetails = rejDelivery?.details as SubagentResultDetails;
    assert.equal(rejDetails.outcome, "failed");
    assert.equal(rejDetails.acceptResult.verdict, "rejected");
    assert.equal(rejDetails.keepOpen, true);
    assert.match(rejDetails.errorMessage ?? "", /ASSERT_FAILURE_DETAIL/);
    assert.deepEqual(closed, []);

    // Case 2: error (timeout)
    const timeoutRun = makeRun(tempDir, "accept-timeout", "worker");
    timeoutRun.closeOnDone = true;
    timeoutRun.accept = { run: "sleep 10", timeoutMs: 120 };
    writeExitSidecarAtomic(timeoutRun.exitSidecarFile, { type: "done", summary: "done", keepOpen: false });
    runtime.runningSubagents.set(timeoutRun.id, timeoutRun);
    await monitorRun(deps, timeoutRun, tempDir);
    const timeoutDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(timeoutDetails.outcome, "failed");
    assert.equal(timeoutDetails.acceptResult.verdict, "error");
    assert.equal(timeoutDetails.keepOpen, true);
    assert.match(timeoutDetails.errorMessage ?? "", /timed out/);
    assert.deepEqual(closed, []);
  });

  it("refuses turn interrupt during parent accept and waits for real process termination when cancelling accept", async () => {
    const runtime = createRuntimeState();
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async closeBlock() {},
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    const pidFile = join(tempDir, "accept-child.pid");
    const run = makeRun(tempDir, "accept-cancel", "worker");
    run.accept = { run: `echo $$ > "${pidFile}"; exec sleep 30`, timeoutMs: 10_000 };
    writeExitSidecarAtomic(run.exitSidecarFile, { type: "done", summary: "done" });
    runtime.runningSubagents.set(run.id, run);

    run.monitorPromise = monitorRun(deps, run, tempDir);
    const deadline = Date.now() + 3_000;
    while ((!run.acceptAbortController || !existsSync(pidFile)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(run.acceptAbortController, "Expected parent accept check to start");
    assert.ok(existsSync(pidFile), "Expected accept child pid file");
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);

    // scope "turn" is rejected while parent accept runs
    await assert.rejects(
      () => stopSubagent(deps, { id: run.id, scope: "turn" }),
      /parent accept verification is running/,
    );

    const stopped = await stopSubagent(deps, { id: run.id, scope: "run" });
    assert.equal(stopped.status, "stopped");
    // By the time stopSubagent returns "stopped", the accept child process is already dead!
    let stillAlive = true;
    try { process.kill(childPid, 0); } catch (e) { stillAlive = (e as NodeJS.ErrnoException).code !== "ESRCH"; }
    assert.equal(stillAlive, false);

    await run.monitorPromise;
    const details = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(details.outcome, "cancelled");
    assert.equal(details.acceptResult.verdict, "skipped");

    // If closing a still-running child block fails during accept cancellation, stopSubagent MUST report "unconfirmed"
    const failCloseRun = makeRun(tempDir, "accept-cancel-close-fail", "worker");
    const pidFile2 = join(tempDir, "accept-child2.pid");
    failCloseRun.accept = { run: `echo $$ > "${pidFile2}"; exec sleep 30`, timeoutMs: 10_000 };
    writeExitSidecarAtomic(failCloseRun.exitSidecarFile, { type: "done", summary: "done" });
    runtime.runningSubagents.set(failCloseRun.id, failCloseRun);
    const failCloseDeps = {
      ...deps,
      surface: {
        async closeBlock() { throw new Error("rex block close timeout"); },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
    };
    failCloseRun.monitorPromise = monitorRun(failCloseDeps, failCloseRun, tempDir);
    const deadline2 = Date.now() + 3_000;
    while ((!failCloseRun.acceptAbortController || !existsSync(pidFile2)) && Date.now() < deadline2) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const unconfirmedStop = await stopSubagent(failCloseDeps, { id: failCloseRun.id, scope: "run" });
    assert.equal(unconfirmedStop.status, "unconfirmed");
    assert.match(unconfirmedStop.error ?? "", /closing child Rex block .* failed/);
    await failCloseRun.monitorPromise;
    const failedCancelDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(failedCancelDetails.outcome, "failed");

    // P1-3: Even when closeBlock returns cleanly, if inspectBlock STILL reports alive, stop MUST be unconfirmed and lock retained!
    const stillAliveRun = makeRun(tempDir, "accept-cancel-still-alive", "worker");
    const pidFile3 = join(tempDir, "accept-child3.pid");
    stillAliveRun.sessionLockToken = "tok-alive-cancel";
    writeFileSync(
      getSessionLockPath(stillAliveRun.sessionFile),
      JSON.stringify({ pid: process.pid, token: "tok-alive-cancel", runId: stillAliveRun.id, phase: "running", rexSessionId: stillAliveRun.rexSessionId, rexBlockId: stillAliveRun.blockId }),
    );
    stillAliveRun.accept = { run: `echo $$ > "${pidFile3}"; exec sleep 30`, timeoutMs: 10_000 };
    writeExitSidecarAtomic(stillAliveRun.exitSidecarFile, { type: "done", summary: "done" });
    runtime.runningSubagents.set(stillAliveRun.id, stillAliveRun);
    const stillAliveDeps = {
      ...deps,
      surface: {
        async closeBlock() {},
        async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
    };
    stillAliveRun.monitorPromise = monitorRun(stillAliveDeps, stillAliveRun, tempDir);
    const deadline3 = Date.now() + 3_000;
    while ((!stillAliveRun.acceptAbortController || !existsSync(pidFile3)) && Date.now() < deadline3) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const stillAliveStop = await stopSubagent(stillAliveDeps, { id: stillAliveRun.id, scope: "run" });
    assert.equal(stillAliveStop.status, "unconfirmed");
    assert.match(stillAliveStop.error ?? "", /could not be confirmed stopped/);
    await stillAliveRun.monitorPromise;
    assert.equal((runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails).outcome, "failed");
    assert.equal(existsSync(getSessionLockPath(stillAliveRun.sessionFile)), true);
    assert.equal(JSON.parse(readFileSync(getSessionLockPath(stillAliveRun.sessionFile), "utf8")).pid, 0);

    // P1-2: Parent Pi session_shutdown MUST await termination of detached TERM-ignoring parent accept descendants!
    const shutdownRun = makeRun(tempDir, "parent-shutdown-accept", "worker");
    const descPidFile = join(tempDir, "parent-shutdown-desc.pid");
    shutdownRun.accept = {
      run: `(trap '' TERM; exec >/dev/null 2>&1; exec sleep 30) & echo $! > "${descPidFile}"; wait`,
      timeoutMs: 10_000,
    };
    writeExitSidecarAtomic(shutdownRun.exitSidecarFile, { type: "done", summary: "done" });
    runtime.runningSubagents.set(shutdownRun.id, shutdownRun);
    shutdownRun.monitorPromise = monitorRun(deps, shutdownRun, tempDir);
    const deadline4 = Date.now() + 3_000;
    while ((!shutdownRun.acceptAbortController || !existsSync(descPidFile)) && Date.now() < deadline4) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(existsSync(descPidFile), "Expected parent accept descendant pid file");
    const descPid = Number.parseInt(readFileSync(descPidFile, "utf8").trim(), 10);
    await cleanupRuntimeOnShutdown("quit", runtime);
    let descAlive = true;
    try { process.kill(descPid, 0); } catch (e) { descAlive = (e as NodeJS.ErrnoException).code !== "ESRCH"; }
    assert.equal(descAlive, false, `Expected parent accept descendant pid ${descPid} to be dead after shutdown`);
    await shutdownRun.monitorPromise;
  });

  it("rejects bare sentinel exit code 0 in BOTH task and interactive modes (requires explicit done sidecar)", async () => {
    const closed: string[] = [];
    const runtime = createRuntimeState();
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async closeBlock(_s: string, b: string) { closed.push(b); },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    for (const mode of ["task", "interactive"] as const) {
      const run = makeRun(tempDir, `bare-${mode}`, "agent");
      run.mode = mode;
      writeFileSync(run.sentinelFile, "0\n");
      runtime.runningSubagents.set(run.id, run);
      await monitorRun(deps, run, tempDir);
      const details = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
      assert.equal(details.outcome, "failed");
      assert.equal(details.keepOpen, true);
    }
    assert.deepEqual(closed, []);
  });

  it("arbitrates concurrent stop + monitor cleanly: sidecar error/done wins over racing stop, and unconfirmed stop reverts", async () => {
    const runtime = createRuntimeState();
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async closeBlock() { await closeGate; },
        async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    // Race 1: stop is in flight while child writes an explicit error sidecar -> outcome MUST remain "failed" (NOT cancelled)
    const errRun = makeRun(tempDir, "race-err", "worker");
    runtime.runningSubagents.set(errRun.id, errRun);
    errRun.monitorPromise = monitorRun(deps, errRun, tempDir);
    const stopPromise = stopSubagent(deps, { id: errRun.id, scope: "run" });
    writeExitSidecarAtomic(errRun.exitSidecarFile, { type: "error", errorMessage: "Real runtime failure" });
    errRun.wakeMonitor?.();
    await errRun.monitorPromise;
    releaseClose();
    const stopResult = await stopPromise;
    assert.equal(stopResult.status, "already-terminal");
    const errDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(errDetails.outcome, "failed");
    assert.equal(errDetails.errorMessage, "Real runtime failure");

    // Race 2: unconfirmed stop failure reverts cancelRequestedAt so later normal done stays completed
    const revertDeps = {
      ...deps,
      surface: {
        async closeBlock() { throw new Error("rex unreachable"); },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
    };
    const okRun = makeRun(tempDir, "unconfirmed-stop", "worker");
    runtime.runningSubagents.set(okRun.id, okRun);
    const failedStop = await stopSubagent(revertDeps, { id: okRun.id, scope: "run" });
    assert.equal(failedStop.status, "unconfirmed");
    assert.equal(okRun.lifecycle.cancelRequestedAt, undefined);
    writeExitSidecarAtomic(okRun.exitSidecarFile, { type: "done", summary: "Finished normally", keepOpen: true });
    await monitorRun(revertDeps, okRun, tempDir);
    const okDetails = runtime.heldDeliveries.at(-1)?.details as SubagentResultDetails;
    assert.equal(okDetails.outcome, "completed");
    assert.equal(okDetails.summary, "Finished normally");
  });

  it("delivers worktree help-request without ending monitor, then delivers final completed on /rex-done", async () => {
    const repoDir = join(tempDir, "wt-repo");
    mkdirSync(repoDir);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", "commit-tree", tree, "-m", "init"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });

    const record = await createManagedWorktree({ id: "wt-ping", name: "wt-ping", sourceCwd: repoDir, branch: "feat/ping", agentDir: tempDir });
    const runtime = createRuntimeState();
    const run = makeRun(tempDir, "wt-ping", "wt-worker");
    run.worktree = record;
    runtime.runningSubagents.set(run.id, run);
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
        async readScreen() { return ""; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
      agentDir: tempDir,
    };

    run.monitorPromise = monitorRun(deps, run, tempDir);
    // Two consecutive unconsumed pings are BOTH delivered in FIFO order without overwriting each other!
    writePingSidecarAtomic(run.exitSidecarFile, { type: "ping", message: "Need design choice", keepOpen: true });
    writePingSidecarAtomic(run.exitSidecarFile, { type: "ping", message: "Also need target env", keepOpen: true });
    run.wakeMonitor?.();
    const deadline = Date.now() + 3_000;
    while (runtime.heldDeliveries.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const first = runtime.heldDeliveries[0]?.details as SubagentResultDetails;
    const second = runtime.heldDeliveries[1]?.details as SubagentResultDetails;
    assert.equal(first.outcome, "help-request");
    assert.equal(first.pingMessage, "Need design choice");
    assert.equal(second.outcome, "help-request");
    assert.equal(second.pingMessage, "Also need target env");
    // Monitor stays alive in runningSubagents waiting for final /rex-done
    assert.equal(runtime.runningSubagents.has(run.id), true);
    assert.equal(run.lifecycle.lastActivity?.state, "waiting-user");

    // Even if another ping AND final done are published concurrently, terminal done is NEVER lost or deleted!
    writePingSidecarAtomic(run.exitSidecarFile, { type: "ping", message: "Last ping", keepOpen: true });
    writeExitSidecarAtomic(run.exitSidecarFile, { type: "done", summary: "All resolved", keepOpen: true });
    run.wakeMonitor?.();
    await run.monitorPromise;
    assert.equal(runtime.runningSubagents.has(run.id), false);
    const final = runtime.heldDeliveries[2]?.details as SubagentResultDetails;
    assert.equal(final.outcome, "completed");
    assert.equal(final.summary, "All resolved");
  });

  it("uses deterministic closeBlock for BOTH ordinary and worktree stop (scope=run) and throws target errors", async () => {
    const calls: string[] = [];
    const runtime = createRuntimeState();
    const turnRun = makeRun(tempDir, "turn-1", "worker");
    const wtRun = makeRun(tempDir, "wt-1", "wt-worker");
    wtRun.worktree = {
      id: "wt-1", name: "wt-worker", branch: "feat/x", baseSha: "abc", path: tempDir,
      sourceCwd: tempDir, principalCheckout: tempDir, createdAt: new Date().toISOString(), status: "active",
    };
    runtime.runningSubagents.set(turnRun.id, turnRun);
    runtime.runningSubagents.set(wtRun.id, wtRun);
    const deps = {
      runtime,
      config: defaultRexAgentsConfig(),
      surface: {
        async sendEscape() { calls.push("escape"); },
        async sendText() { calls.push("text"); },
        async closeBlock() { calls.push("close"); },
        async inspectBlock() { return { kind: "missing" as const }; },
      } as unknown as RexSurfaceProvider,
      childEntryPath: join(tempDir, "child.ts"),
    };

    await assert.rejects(() => stopSubagent(deps, { id: "missing", scope: "run" }), /No active subagent with id "missing"/);
    await assert.rejects(() => stopSubagent(deps, { scope: "run" }), /Specify either id or name/);

    const turned = await stopSubagent(deps, { id: turnRun.id, scope: "turn" });
    assert.equal(turned.status, "interrupt-requested");
    assert.deepEqual(calls, ["escape"]);

    const stoppedWt = await stopSubagent(deps, { id: wtRun.id, scope: "run" });
    assert.equal(stoppedWt.status, "stopped");
    assert.deepEqual(calls, ["escape", "close"]);

    // Real Promise interleaving: if child emits "interrupted" while sendEscape is still awaiting,
    // resolving sendEscape MUST NOT overwrite "interrupted" back to "interrupt requested"!
    let resolveEscape!: () => void;
    const raceRun = makeRun(tempDir, "turn-race", "worker");
    runtime.runningSubagents.set(raceRun.id, raceRun);
    const raceDeps = {
      ...deps,
      surface: {
        async sendEscape() {
          await new Promise<void>((resolve) => { resolveEscape = resolve; });
        },
      } as unknown as RexSurfaceProvider,
    };
    const interruptPromise = stopSubagent(raceDeps, { id: raceRun.id, scope: "turn" });
    assert.equal(projectLifecycle(raceRun.lifecycle).detail, "interrupt requested");
    raceRun.lifecycle = observeActivity(raceRun.lifecycle, { ts: Date.now() + 5, state: "interrupted" });
    assert.equal(projectLifecycle(raceRun.lifecycle).detail, "interrupted");
    resolveEscape();
    await interruptPromise;
    assert.equal(projectLifecycle(raceRun.lifecycle).detail, "interrupted");

    // Failed sendEscape reverts interruptRequestedAt
    const failEscapeRun = makeRun(tempDir, "turn-fail", "worker");
    runtime.runningSubagents.set(failEscapeRun.id, failEscapeRun);
    await assert.rejects(
      () => stopSubagent({
        ...deps,
        surface: { async sendEscape() { throw new Error("rex unreachable"); } } as unknown as RexSurfaceProvider,
      }, { id: failEscapeRun.id, scope: "turn" }),
      /rex unreachable/,
    );
    assert.equal(failEscapeRun.lifecycle.interruptRequestedAt, undefined);
  });

  it("registers the four parent tools (with sequential worktree remove), five commands, and single result renderer", () => {
    const { tools, commands, renderers } = install(tempDir);
    assert.deepEqual([...tools.keys()], ["rex_agent", "rex_agent_list", "rex_agent_stop", "rex_worktree_remove"]);
    assert.equal(tools.get("rex_worktree_remove")?.executionMode, "sequential");
    assert.deepEqual([...commands.keys()].sort(), ["rex-agent", "rex-agents", "rex-doctor", "rex-init", "rex-worktree"]);
    assert.deepEqual(renderers, [REX_RESULT_MESSAGE_TYPE]);
    for (const tool of tools.values()) assert.equal(tool.namespace?.name, "rex_agents");
    assert.deepEqual(Object.keys(tools.get("rex_agent")!.parameters.properties ?? {}).sort(), [
      "accept", "agent", "cwd", "fork", "mode", "model", "name", "resumeSession", "task", "thinking", "worktree",
    ]);
  });

  it("blocks concurrent resume races, cross-process session locks, cwd changes, blank resumeSession, and hidden-role resume", async () => {
    const sessionFile = join(tempDir, "previous.jsonl");
    const originalCwd = join(tempDir, "orig-cwd");
    const otherCwd = join(tempDir, "other-cwd");
    mkdirSync(originalCwd);
    mkdirSync(otherCwd);

    let releaseLaunch!: () => void;
    let blockLaunch = false;
    const launches: SurfaceLaunchOptions[] = [];
    let inspectResult: { kind: "present"; observedAt: number; alive: boolean; ended: boolean } | { kind: "missing" } = { kind: "missing" };

    const { runtime, execute, ctx } = install(tempDir, {
      async launchSurface(options) {
        launches.push(options);
        if (blockLaunch) await new Promise<void>((resolve) => { releaseLaunch = resolve; });
        const match = options.scriptPreamble.match(/export PI_REX_AGENT_EXIT_FILE=(\S+)/);
        assert.ok(match);
        const exitFile = match[1].replace(/^'|'$/g, "");
        writeExitSidecarAtomic(exitFile, { type: "done", summary: "resumed" });
        return { sessionId: "s", blockId: "b", windowId: "w", worktreeSession: false };
      },
      async inspectBlock() { return inspectResult; },
      async closeBlock() {},
    });

    // Blank resumeSession is rejected instead of falling through to new launch
    await assert.rejects(() => execute("rex_agent", { resumeSession: "   ", task: "x" }, ctx), /must be a non-empty/);

    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "prev", cwd: originalCwd })}\n`);
    writeLaunchPolicy(sessionFile, {
      tools: "read,rex_agent_done,rex_agent_ping",
      denyTools: ["bash", "rex_agent"],
      worktree: false,
      agent: "scout",
      cwd: originalCwd,
      mode: "task",
      disableModelInvocation: true,
    });

    // Model cannot resume a session whose role disables model invocation
    await assert.rejects(
      () => execute("rex_agent", { resumeSession: sessionFile, task: "bypass" }, ctx),
      /disables model invocation and cannot be resumed/,
    );

    // Allow model invocation now, test cwd override refusal
    writeLaunchPolicy(sessionFile, {
      tools: "read,rex_agent_done,rex_agent_ping",
      denyTools: ["bash", "rex_agent"],
      worktree: false,
      agent: "scout",
      cwd: originalCwd,
      mode: "task",
    });
    await assert.rejects(
      () => execute("rex_agent", { resumeSession: sessionFile, task: "follow up", cwd: otherCwd }, ctx),
      /resumeSession cannot change cwd/,
    );

    // Cross-process lock with alive kept-open Rex block blocks resume until block ends
    writeFileSync(
      getSessionLockPath(sessionFile),
      JSON.stringify({ pid: 0, token: "prev-run", runId: "old", rexSessionId: "s", rexBlockId: "b-alive" }),
    );
    inspectResult = { kind: "present", observedAt: Date.now(), alive: true, ended: false };
    await assert.rejects(
      () => execute("rex_agent", { resumeSession: sessionFile, task: "follow up" }, ctx),
      /previous Pi process is still running in Rex block b-alive/,
    );

    // Once prior block ends, stale lock is reclaimed; TWO concurrent resumes -> ONLY ONE wins!
    inspectResult = { kind: "missing" };
    blockLaunch = true;
    const p1 = execute("rex_agent", { resumeSession: sessionFile, task: "first" }, ctx);
    const p2 = execute("rex_agent", { resumeSession: sessionFile, task: "second" }, ctx);
    await assert.rejects(() => p2, /already in progress|already running/);
    const launchWait = Date.now() + 3_000;
    while (!releaseLaunch && Date.now() < launchWait) await new Promise((r) => setTimeout(r, 10));
    assert.ok(releaseLaunch, "Expected winning resume to enter launchSurface");
    releaseLaunch();
    const res1 = await p1;
    assert.match(textOf(res1), /Resumed scout · task/);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].cwd, realpathSync(originalCwd));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runtime.runningSubagents.size, 0);

    // If closeBlock fails on a closeOnDone=true ordinary task AND block is still alive,
    // monitorRun MUST preserve the session lock with pid=0 + blockId so immediate resume is REFUSED!
    const lockedRun = makeRun(tempDir, "close-fail-lock", "scout");
    lockedRun.sessionFile = sessionFile;
    lockedRun.closeOnDone = true;
    lockedRun.sessionLockToken = "tok-close-fail";
    writeFileSync(
      getSessionLockPath(sessionFile),
      JSON.stringify({ pid: process.pid, token: "tok-close-fail", runId: lockedRun.id, rexSessionId: "s", rexBlockId: "b-still-alive" }),
    );
    writeExitSidecarAtomic(lockedRun.exitSidecarFile, { type: "done", summary: "done", keepOpen: false });
    runtime.runningSubagents.set(lockedRun.id, lockedRun);
    await monitorRun(
      {
        runtime,
        config: defaultRexAgentsConfig(),
        surface: {
          async closeBlock() { throw new Error("closeBlock timeout"); },
          async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
          async readScreen() { return ""; },
        } as unknown as RexSurfaceProvider,
        childEntryPath: join(tempDir, "child.ts"),
        agentDir: tempDir,
      },
      lockedRun,
      tempDir,
    );
    assert.equal(existsSync(getSessionLockPath(sessionFile)), true);
    const retainedLock = JSON.parse(readFileSync(getSessionLockPath(sessionFile), "utf8"));
    assert.equal(retainedLock.pid, 0);
    assert.equal(retainedLock.rexBlockId, lockedRun.blockId);
    inspectResult = { kind: "present", observedAt: Date.now(), alive: true, ended: false };
    await assert.rejects(
      () => execute("rex_agent", { resumeSession: sessionFile, task: "second Pi must be blocked" }, ctx),
      /previous Pi process is still running/,
    );
  });

  it("aborts and cleans up mid-launch if parent session switches before registration", async () => {
    let releaseLaunch!: () => void;
    const closed: string[] = [];
    const { runtime, execute, ctx } = install(tempDir, {
      async launchSurface() {
        await new Promise<void>((resolve) => { releaseLaunch = resolve; });
        return { sessionId: "s1", blockId: "b-orphan", windowId: "w1", worktreeSession: false };
      },
      async closeBlock(_s, b) { closed.push(b); },
    });

    const launchPromise = execute("rex_agent", { task: "slow launch" }, ctx);
    const waitDeadline = Date.now() + 3_000;
    while (!releaseLaunch && Date.now() < waitDeadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(releaseLaunch, "Expected launchSurface to be called");
    // Simulate switching parent session while launchSurface is still in flight
    cleanupRuntimeOnShutdown("new", runtime);
    releaseLaunch();

    await assert.rejects(() => launchPromise, /parent session changed/);
    assert.equal(runtime.runningSubagents.size, 0);
    assert.deepEqual(closed, ["b-orphan"]);

    // If closeBlock ALSO fails during mid-launch abort on resume, session lock MUST be preserved with pid=0 + blockId!
    const resumeFile = join(tempDir, "mid-abort-resume.jsonl");
    writeFileSync(resumeFile, `${JSON.stringify({ type: "session", version: 3, id: "s-mid", cwd: tempDir })}\n`);
    writeLaunchPolicy(resumeFile, { tools: null, denyTools: [], worktree: false, cwd: tempDir, mode: "task" });
    let releaseFailClose!: () => void;
    const { runtime: rt2, execute: exec2, ctx: ctx2 } = install(tempDir, {
      async launchSurface() {
        await new Promise<void>((resolve) => { releaseFailClose = resolve; });
        return { sessionId: "s2", blockId: "b-still-live", windowId: "w2", worktreeSession: false };
      },
      async closeBlock() { throw new Error("close failed"); },
    });
    const pFail = exec2("rex_agent", { resumeSession: resumeFile, task: "resume mid abort" }, ctx2);
    const wait2 = Date.now() + 3_000;
    while (!releaseFailClose && Date.now() < wait2) await new Promise((r) => setTimeout(r, 10));
    cleanupRuntimeOnShutdown("new", rt2);
    releaseFailClose();
    await assert.rejects(() => pFail, /parent session changed/);
    assert.equal(existsSync(getSessionLockPath(resumeFile)), true);
    const preserved = JSON.parse(readFileSync(getSessionLockPath(resumeFile), "utf8"));
    assert.equal(preserved.pid, 0);
    assert.equal(preserved.rexBlockId, "b-still-live");
    // If closeBlock succeeds WITHOUT throwing, YET inspectBlock still reports alive, session lock MUST be preserved!
    const resumeFile2 = join(tempDir, "mid-abort-alive.jsonl");
    writeFileSync(resumeFile2, `${JSON.stringify({ type: "session", version: 3, id: "s-mid2", cwd: tempDir })}\n`);
    writeLaunchPolicy(resumeFile2, { tools: null, denyTools: [], worktree: false, cwd: tempDir, mode: "task" });
    let releaseStillAlive!: () => void;
    const { runtime: rt3, execute: exec3, ctx: ctx3 } = install(tempDir, {
      async launchSurface() {
        await new Promise<void>((resolve) => { releaseStillAlive = resolve; });
        return { sessionId: "s3", blockId: "b-alive-after-close", windowId: "w3", worktreeSession: false };
      },
      async closeBlock() {},
      async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
    });
    const pAlive = exec3("rex_agent", { resumeSession: resumeFile2, task: "still alive" }, ctx3);
    const wait3 = Date.now() + 3_000;
    while (!releaseStillAlive && Date.now() < wait3) await new Promise((r) => setTimeout(r, 10));
    cleanupRuntimeOnShutdown("new", rt3);
    releaseStillAlive();
    await assert.rejects(() => pAlive, /parent session changed/);
    assert.equal(existsSync(getSessionLockPath(resumeFile2)), true);
    const preservedAlive = JSON.parse(readFileSync(getSessionLockPath(resumeFile2), "utf8"));
    assert.equal(preservedAlive.pid, 0);
    assert.equal(preservedAlive.rexBlockId, "b-alive-after-close");
  });

  it("enforces disable-model-invocation, worktree failure recovery, uncertain launch protection, and safe compensation", async () => {
    const repoDir = join(tempDir, "repo");
    mkdirSync(repoDir);
    mkdirSync(join(repoDir, ".pi", "agents"), { recursive: true });
    writeFileSync(join(repoDir, ".pi", "agents", "secret.md"), "---\nname: secret\ndisable-model-invocation: true\n---\nSecret\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-c", "user.name=Rex Test", "-c", "user.email=test@example.com", "commit-tree", tree, "-m", "fixture"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });

    const launchedPrompts: string[] = [];
    const closedBlocks: string[] = [];
    const killedSessions: string[] = [];
    const regLockPath = `${getWorktreeRegistryPath(tempDir)}.lock`;
    const { runtime, commands, execute, ctx } = install(tempDir, {
      async preflight() {},
      async launchSurface(options) {
        if (options.worktreeSession && options.name === "fail-unavailable") {
          throw new RexCliError("Not running inside Rex", "unavailable");
        }
        if (options.worktreeSession && options.name === "fail-uncertain") {
          throw new RexCliError("session.create timed out", "timeout");
        }
        if (options.worktreeSession && options.name === "fail-reg") {
          writeFileSync(join(tempDir, "rex-agents", "worktrees.json"), "{ bad");
          return { sessionId: "s-orphan-wt", blockId: "b-orphan-wt", windowId: "w1", worktreeSession: true };
        }
        if (options.worktreeSession && options.name === "mid-upsert-switch") {
          // Hold the worktree registry lock so the second upsertWorktreeRecord awaits while we switch parent session!
          writeFileSync(regLockPath, JSON.stringify({ pid: process.pid, token: "hold-upsert" }));
          setTimeout(() => {
            cleanupRuntimeOnShutdown("new", runtime);
            rmSync(regLockPath, { force: true });
          }, 40);
          return { sessionId: "s-mid-upsert", blockId: "b-mid-upsert", windowId: "w1", worktreeSession: true };
        }
        launchedPrompts.push(options.command);
        throw new Error("stop-after-check");
      },
      async closeBlock(_sid, bid) { closedBlocks.push(bid); },
      async inspectBlock() { return { kind: "missing" as const }; },
      async inspectSessionBlocks(sid) {
        if (sid === "s-mid-upsert") {
          // Simulate another user pane still alive in the newly created worktree session!
          return {
            ok: true as const,
            blocks: [{ blockId: "b-other-user-pane", inspection: { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false } }],
          };
        }
        return { ok: true as const, blocks: [] };
      },
      async killSession(id) {
        killedSessions.push(id);
      },
    }, repoDir);

    await assert.rejects(() => execute("rex_agent", { agent: "secret", task: "do work" }, ctx), /disables model invocation/);
    await commands.get("rex-agent")!("secret do work", ctx);
    assert.equal(launchedPrompts.length, 1);

    // Surface launch failure retains the created worktree cleanly with an actionable remove command
    await assert.rejects(
      () => execute("rex_agent", { name: "fail-unavailable", task: "wt task", worktree: { branch: "feat/failed-unavail" } }, ctx),
      /marked retained[\s\S]*\/rex-worktree remove /,
    );
    const unavailRec = readWorktreeRegistry(tempDir).find((r) => r.branch === "feat/failed-unavail");
    assert.equal(unavailRec?.status, "retained");

    // Mid-upsert parent session switch closes ONLY our block, does NOT kill the session while another pane is alive,
    // and retains Rex IDs on the worktree record!
    await assert.rejects(
      () => execute("rex_agent", { name: "mid-upsert-switch", task: "wt task", worktree: { branch: "feat/mid-upsert" } }, ctx),
      /parent session changed[\s\S]*Rex session=s-mid-upsert block=b-mid-upsert/,
    );
    assert.equal(runtime.runningSubagents.size, 0);
    const midRec = readWorktreeRegistry(tempDir).find((r) => r.branch === "feat/mid-upsert");
    assert.equal(midRec?.status, "retained");
    assert.equal(midRec?.rexSessionId, "s-mid-upsert");
    assert.equal(midRec?.rexBlockId, "b-mid-upsert");
    assert.deepEqual(closedBlocks, ["b-mid-upsert"]);
    assert.deepEqual(killedSessions, []);

    // Second upsert failure with NO other live panes closes our block AND cleans up the empty Rex session!
    await assert.rejects(
      () => execute("rex_agent", { name: "fail-reg", task: "wt task", worktree: { branch: "feat/failed-reg" } }, ctx),
      /updating the registry failed[\s\S]*Rex session=s-orphan-wt/,
    );
    assert.deepEqual(closedBlocks, ["b-mid-upsert", "b-orphan-wt"]);
    assert.deepEqual(killedSessions, ["s-orphan-wt"]);
  });

  it("validates cwd existence, canonicalizes symlink/case aliases, and blocks removing a worktree while an active run uses it", async () => {
    const repoDir = join(tempDir, "occ-repo");
    mkdirSync(repoDir);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", "commit-tree", tree, "-m", "init"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });

    const wt = await createManagedWorktree({ id: "wt-occ", name: "wt-occ", sourceCwd: repoDir, branch: "feat/occ", agentDir: tempDir });
    await upsertWorktreeRecord({ ...wt, status: "retained" }, tempDir);
    const subDir = join(wt.path, "nested");
    mkdirSync(subDir);

    // Non-existent cwd (even via symlink alias) is rejected before launchSurface
    const wtAlias = join(tempDir, "wt-root-alias");
    symlinkSync(join(tempDir, "rex-agents", "worktrees"), wtAlias);
    let aliasLaunchCalls = 0;
    const { execute: execMissing, ctx: ctxMissing } = install(tempDir, {
      async launchSurface() {
        aliasLaunchCalls += 1;
        return { sessionId: "s", blockId: "b", windowId: "w", worktreeSession: false };
      },
    }, repoDir);
    await assert.rejects(
      () => execMissing("rex_agent", { name: "missing-dir", task: "do work", cwd: join(wtAlias, "not-created-yet") }, ctxMissing),
      /Working directory does not exist or is not a directory/,
    );
    assert.equal(aliasLaunchCalls, 0);

    // Symlink alias to an existing worktree subdir is canonicalized and blocks worktree removal while active
    const subDirAlias = join(tempDir, "wt-sub-alias");
    symlinkSync(subDir, subDirAlias);
    let launchedCwd: string | undefined;
    let exitFilePath: string | undefined;
    const { runtime, execute, ctx } = install(tempDir, {
      async launchSurface(options) {
        launchedCwd = options.cwd;
        const match = options.scriptPreamble.match(/export PI_REX_AGENT_EXIT_FILE=(\S+)/);
        assert.ok(match);
        exitFilePath = match[1].replace(/^'|'$/g, "");
        return { sessionId: "parent-rex-session", blockId: "b-active-sub", windowId: "w1", worktreeSession: false };
      },
      async inspectSessionBlocks() { return { ok: true as const, blocks: [] }; },
      async inspectBlock() { return { kind: "present" as const, observedAt: Date.now(), alive: true, ended: false }; },
      async closeBlock() {},
      async killSession() {},
    }, repoDir);

    await execute("rex_agent", { name: "helper", task: "inspect wt", cwd: subDirAlias }, ctx);
    assert.equal(launchedCwd, canonicalPath(subDir));

    // While helper is active in the worktree subdir, removal MUST be refused
    const blocked = await execute("rex_worktree_remove", { target: wt.id }, ctx);
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /active subagent is still using/);

    // Complete helper so monitor finishes, then removal succeeds
    writeExitSidecarAtomic(exitFilePath!, { type: "done", summary: "finished", keepOpen: false });
    const waitMonitor = Date.now() + 3_000;
    while (runtime.runningSubagents.size > 0 && Date.now() < waitMonitor) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(runtime.runningSubagents.size, 0);

    const ok = await execute("rex_worktree_remove", { target: wt.id }, ctx);
    assert.equal(ok.isError, undefined);
    assert.match(textOf(ok), /Removed worktree feat\/occ/);
  });

  it("handles Rex launch failures cleanly on real RexSurfaceProvider without leaking locks or killing partial sessions", async () => {
    const savedRexBlock = process.env.REX_BLOCK;
    process.env.REX_BLOCK = "block:parent-1";
    try {
      const repoDir = join(tempDir, "rpc-boundary-repo");
      mkdirSync(repoDir);
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
      const commit = execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", "commit-tree", tree, "-m", "init"], { cwd: repoDir, encoding: "utf8" }).trim();
      execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });

      const sessionFile = join(tempDir, "rpc-resume.jsonl");
      writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "r1", cwd: repoDir })}\n`);
      writeLaunchPolicy(sessionFile, { tools: null, denyTools: [], worktree: false, cwd: repoDir, mode: "task" });

      let phase: "whoami-timeout" | "view-timeout" | "create-bad-ids" | "wt-partial" | "ok" = "whoami-timeout";
      let createRpcCalls = 0;
      const killed: string[] = [];
      const executor: RexExecutor = {
        async exec(args) {
          if (args[0] === "whoami") {
            if (phase === "whoami-timeout") throw new RexCliError("whoami timed out", "timeout");
            return { stdout: JSON.stringify({ session_id: "s1", block_id: "block:parent-1" }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "ls" && args[1] === "--json") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "s1" }] }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "kill") {
            killed.push(args[1] ?? "");
            return { stdout: "{}", stderr: "", exitCode: 0 };
          }
          if (args[0] === "api" && args[1] === "call" && args[4] === "session.view") {
            if (phase === "view-timeout") throw new RexCliError("session.view timed out", "timeout");
            return { stdout: JSON.stringify({ session_id: "s1", windows: [] }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "api" && args[1] === "call" && args[4] === "session.new_window") {
            createRpcCalls += 1;
            if (phase === "create-bad-ids") return { stdout: JSON.stringify({ window_id: "w1", block_ids: "block:abc" }), stderr: "", exitCode: 0 };
            return { stdout: JSON.stringify({ window_id: "w1", block_ids: ["b1"] }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "api" && args[1] === "call" && args[2] === "session.create") {
            createRpcCalls += 1;
            if (phase === "wt-partial") return { stdout: JSON.stringify({ session_id: "s-partial-wt" }), stderr: "", exitCode: 0 };
            return { stdout: JSON.stringify({ session_id: "s-wt", initial_windows: [{ window_id: "w1", block_ids: ["b1"] }] }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "block" && args[1] === "call") {
            return { stdout: JSON.stringify({ last_exit: 0 }), stderr: "", exitCode: 0 };
          }
          throw new Error(`Unexpected rex CLI args: ${args.join(" ")}`);
        },
      };

      const runtime = createRuntimeState();
      const realSurface = new RexSurfaceProvider({ client: new RexClient(executor), state: runtime });
      const { execute, ctx } = install(tempDir, realSurface, repoDir, runtime);

      // Pre-RPC whoami/view timeouts release session lock so immediate retry works
      phase = "whoami-timeout";
      await assert.rejects(() => execute("rex_agent", { resumeSession: sessionFile, task: "try 1" }, ctx), /whoami timed out/);
      assert.equal(existsSync(getSessionLockPath(sessionFile)), false);
      assert.equal(createRpcCalls, 0);

      phase = "view-timeout";
      await assert.rejects(() => execute("rex_agent", { resumeSession: sessionFile, task: "try 2" }, ctx), /session\.view timed out/);
      assert.equal(existsSync(getSessionLockPath(sessionFile)), false);
      assert.equal(createRpcCalls, 0);

      // Aborting while queued in placementTail never enters create RPC and releases session lock
      phase = "ok";
      let releasePlacementGate!: () => void;
      runtime.placementTail = new Promise<void>((resolve) => { releasePlacementGate = resolve; });
      const ac = new AbortController();
      const queuedResume = execute("rex_agent", { resumeSession: sessionFile, task: "queued abort" }, ctx, ac.signal);
      await new Promise((r) => setTimeout(r, 20));
      ac.abort(new Error("user cancelled in queue"));
      releasePlacementGate();
      await assert.rejects(() => queuedResume, /aborted/i);
      assert.equal(createRpcCalls, 0);
      assert.equal(existsSync(getSessionLockPath(sessionFile)), false);

      // Malformed block_ids fails cleanly instead of extracting single character "b"
      phase = "create-bad-ids";
      await assert.rejects(() => execute("rex_agent", { resumeSession: sessionFile, task: "bad ids" }, ctx), /incomplete IDs/);
      assert.equal(existsSync(getSessionLockPath(sessionFile)), false);

      // Partial worktree session.create never calls `rex kill` and retains rexSessionId on the worktree record
      phase = "wt-partial";
      await assert.rejects(
        () => execute("rex_agent", { name: "partial-wt", task: "wt", worktree: { branch: "feat/partial-wt" } }, ctx),
        /Rex session=s-partial-wt/,
      );
      assert.deepEqual(killed, []);
      const partialRec = readWorktreeRegistry(tempDir).find((r) => r.branch === "feat/partial-wt");
      assert.equal(partialRec?.status, "retained");
      assert.equal(partialRec?.rexSessionId, "s-partial-wt");
    } finally {
      if (savedRexBlock === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = savedRexBlock;
    }
  });

  it("lists slim roles, runs, and worktrees and shares the custom worktree registry across tools and commands", async () => {
    const repoDir = join(tempDir, "repo");
    const agentDir = join(tempDir, "custom-agent");
    mkdirSync(repoDir);
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "custom.md"), "---\nname: registry-role\n---\nRole body\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const tree = execFileSync("git", ["mktree"], { cwd: repoDir, input: "", encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-c", "user.name=Rex Test", "-c", "user.email=test@example.com", "commit-tree", tree, "-m", "fixture"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], { cwd: repoDir });
    const record = await createManagedWorktree({ id: "wt", name: "wt", sourceCwd: repoDir, branch: "test/custom-agent-dir", agentDir });
    await upsertWorktreeRecord({ ...record, rexSessionId: "test-session", rexBlockId: "block-wt" }, agentDir);
    const killed: string[] = [];
    const { commands, runtime, execute, notices, ctx } = install(agentDir, {
      async checkAvailability() { return { ok: true as const, context: { sessionId: "s" } }; },
      async inspectSessionBlocks() { return { ok: true as const, blocks: [] }; },
      async inspectBlock() { return { kind: "missing" as const }; },
      async killSession(id) { killed.push(id); },
    }, repoDir);
    const run = makeRun(tempDir, "active", "worker");
    run.worktree = record;
    runtime.runningSubagents.set(run.id, run);
    const result = await execute("rex_agent_list", {}, ctx);
    const details = result.details as { roles: Record<string, unknown>[]; activeRuns: { id: string }[]; worktrees: { record: { id: string } }[] };
    const customRole = details.roles.find((role) => role.name === "registry-role");
    assert.ok(customRole);
    assert.equal(Object.hasOwn(customRole, "body"), false);
    assert.equal(Object.hasOwn(customRole, "filePath"), false);
    assert.equal(details.activeRuns[0].id, run.id);
    assert.equal(details.worktrees[0].record.id, record.id);
    assert.match(textOf(result), /panes=grouped/);
    const worktree = commands.get("rex-worktree")!;
    await worktree("list", ctx);
    assert.match(notices.at(-1) ?? "", /test\/custom-agent-dir/);
    const blocked = await execute("rex_worktree_remove", { target: record.branch }, ctx);
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /active subagent/);
    runtime.runningSubagents.clear();
    await worktree(`remove ${record.branch}`, ctx);
    assert.match(notices.at(-1) ?? "", /Removed worktree test\/custom-agent-dir/);
    assert.equal(readWorktreeRegistry(agentDir)[0].status, "removed");
    assert.equal(existsSync(record.path), false);
    assert.deepEqual(killed, ["test-session"]);
  });

  it("/rex-agents offers Overview even when runs are active and omits unsafe Copy resume command", async () => {
    const { commands, runtime, ctx, notices } = install(tempDir, {
      async checkAvailability() { return { ok: true as const, context: { sessionId: "s" } }; },
    });
    const agentList = commands.get("rex-agents")!;

    await agentList("", ctx);
    assert.match(notices.at(-1) ?? "", /Roles:/);

    const run = makeRun(tempDir, "kid", "scout-auth");
    runtime.runningSubagents.set(run.id, run);
    const choices: string[] = [];
    const interactive = { ...ctx, hasUI: true, ui: { ...ctx.ui, async select(title: string, options: string[]) {
      choices.push(title, ...options);
      return "Overview (roles & worktrees)";
    } } } as ExtensionCommandContext;
    await agentList("", interactive);
    assert.ok(choices.includes("Overview (roles & worktrees)"));
    assert.equal(choices.includes("Copy resume command"), false);
    assert.match(notices.at(-1) ?? "", /Roles:/);
  });

  it("enforces strict session isolation (no fail-open when liveSessionId is missing) and returns honest delivery status", () => {
    assert.equal(matchesTargetSession(undefined, "session-A"), false);
    assert.equal(matchesTargetSession("session-A", undefined), false);
    assert.equal(matchesTargetSession(undefined, undefined), true);
    assert.equal(matchesTargetSession("session-A", "session-A"), true);

    const { runtime } = install(tempDir);
    assert.notEqual(runtime, createRuntimeState());
    assert.equal(getSharedRuntimeState(), getSharedRuntimeState());

    const run = makeRun(tempDir, "worker", "worker");
    run.parentSessionId = "session-A";
    runtime.runningSubagents.set(run.id, run);
    runtime.agentsWindows.set("window", { sessionId: "s", blocks: [run.blockId] });
    runtime.widgetInterval = setInterval(() => {}, 1_000);
    runtime.heldDeliveries.push({
      customType: REX_RESULT_MESSAGE_TYPE,
      content: "from-A",
      details: {},
      targetSessionId: "session-A",
    });

    cleanupRuntimeOnShutdown("reload", runtime);
    assert.equal(runtime.sessionSwitching, true);
    assert.equal(runtime.runningSubagents.get(run.id), run);

    const deliveredB: string[] = [];
    runtime.liveApi = { sendMessage: (message: { content: string }) => deliveredB.push(message.content) } as unknown as ExtensionAPI;
    flushHeldDeliveries(runtime, "session-B");
    assert.deepEqual(deliveredB, []);
    assert.equal(runtime.runningSubagents.size, 0);
    assert.equal(run.abortController.signal.aborted, true);
    assert.equal(deliverCustomMessage(runtime, REX_RESULT_MESSAGE_TYPE, "late-from-A", {}, "session-A"), "suppressed");

    const deliveredA: string[] = [];
    runtime.liveApi = { sendMessage: (message: { content: string }) => deliveredA.push(message.content) } as unknown as ExtensionAPI;
    flushHeldDeliveries(runtime, "session-A");
    assert.equal(deliverCustomMessage(runtime, REX_RESULT_MESSAGE_TYPE, "direct-A", {}, "session-A"), "sent");
    assert.deepEqual(deliveredA, ["direct-A"]);

    for (const reason of ["new", "resume", "fork", "quit"]) {
      const r = makeRun(tempDir, `run-${reason}`, "worker");
      runtime.runningSubagents.set(r.id, r);
      const beforeEpoch = runtime.sessionEpoch;
      cleanupRuntimeOnShutdown(reason, runtime);
      assert.equal(runtime.sessionEpoch, beforeEpoch + 1);
      assert.equal(runtime.sessionSwitching, false);
      assert.equal(runtime.runningSubagents.size, 0);
      assert.equal(r.abortController.signal.aborted, true);
      assert.equal(r.lifecycle.delivery, "suppressed");
    }
  });

  it("a non-git worktree error and missing pi error give actionable instructions", async (t) => {
    const bare = join(tempDir, "not-a-repo");
    mkdirSync(bare);
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = realpathSync(tempDir);
    t.after(() => {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    });
    await assert.rejects(
      () => createManagedWorktree({ id: "nogit", name: "nogit", sourceCwd: bare, branch: "feat/x", agentDir: tempDir }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Open Pi from a Git repository root, then run: \/rex-worktree feat\/x$/);
        return true;
      },
    );

    const missing = inspectParentPi({ PATH: "" });
    assert.equal(missing.ok, false);
    assert.match(missing.text, /Install pi or set PI_BIN=\/path\/to\/pi/);

    const badBin = inspectParentPi({ PI_BIN: "/no/such/pi", PATH: "" });
    assert.equal(badBin.ok, false);
    assert.match(badBin.text, /unset PI_BIN/);
  });
});

type ToolResult = { content: Array<{ type: string; text?: string }>; details: unknown; isError?: boolean };

function textOf(result: ToolResult): string {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

function install(agentDir: string, surface: Partial<RexSurfaceProvider> = {}, cwd = agentDir, runtimeOverride = createRuntimeState()) {
  type Tool = {
    name: string;
    namespace?: { name: string };
    executionMode?: string;
    parameters: { properties?: object };
    execute(id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionContext): Promise<ToolResult>;
  };
  type Command = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const runtime = runtimeOverride;
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const renderers: string[] = [];
  const notices: string[] = [];
  const pi = {
    getThinkingLevel: () => "off",
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, { handler }: { handler: Command }) => commands.set(name, handler),
    registerMessageRenderer: (name: string) => renderers.push(name),
    on() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, hasUI: false, model: { provider: "test", id: "parent" },
    sessionManager: { getSessionFile: () => join(cwd, "parent.jsonl"), getSessionId: () => "parent" },
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext;
  const childEntryPath = join(agentDir, "child extension.ts");
  createRexAgentsExtension({ agentDir, runtime, childEntryPath, surface: surface as RexSurfaceProvider, config: defaultRexAgentsConfig() })(pi);
  const execute = (name: string, params: object, context = ctx, signal?: AbortSignal) =>
    tools.get(name)!.execute("call", params, signal, undefined, context);
  return { runtime, tools, commands, renderers, notices, execute, ctx, childEntryPath };
}

function makeRun(root: string, id: string, name: string): RunningSubagent {
  return {
    id,
    name,
    rexSessionId: `session-${id}`,
    blockId: `block-${id}`,
    cwd: root,
    sessionFile: join(root, `${id}.jsonl`),
    exitSidecarFile: join(root, `exit-${id}.json`),
    sentinelFile: join(root, `${id}.done`),
    mode: "task",
    closeOnDone: true,
    plan: { model: "p/m", provider: "p", modelId: "m", thinking: "low", source: "parent" },
    lifecycle: createLifecycle(1_000),
    abortController: new AbortController(),
  };
}
