import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { discoverVisibleAgents } from "./catalog.ts";
import {
  clearCancelRequested,
  clearInterruptRequested,
  markCancelConfirmed,
  markCancelRequested,
  markInterruptRequested,
  projectLifecycle,
} from "./lifecycle.ts";
import { resolveRunTarget, type RunnerDependencies } from "./runtime.ts";
import { inspectWorktree, readWorktreeRegistry, removeManagedWorktree } from "./worktree.ts";

export type AgentStopScope = "turn" | "run";
export interface AgentStopResult {
  id: string;
  name: string;
  scope: AgentStopScope;
  status: "interrupt-requested" | "stopped" | "unconfirmed" | "already-terminal";
  error?: string;
}

const STOP_CONFIRM_TIMEOUT_MS = 5_000;

async function waitForPromiseWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const completed = await Promise.race([
      promise.then(() => true, () => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return completed;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function stopSubagent(
  { runtime, surface }: RunnerDependencies,
  target: { id?: string; name?: string; scope: AgentStopScope },
): Promise<AgentStopResult> {
  const { scope } = target;
  if (scope !== "turn" && scope !== "run") throw new Error('rex_agent_stop requires scope "turn" or "run".');
  const run = resolveRunTarget(runtime, target);
  const { id, name, rexSessionId, blockId } = run;
  if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };

  if (scope === "turn") {
    if (run.acceptAbortController) {
      throw new Error(
        `Cannot interrupt turn for "${name}" (${id}): child already finished and parent accept verification is running. Use scope "run" to cancel.`,
      );
    }
    const requestedAt = Date.now();
    run.lifecycle = markInterruptRequested(run.lifecycle, requestedAt);
    runtime.onWidgetChange?.();
    try {
      await surface.sendEscape(rexSessionId, blockId);
    } catch (error) {
      run.lifecycle = clearInterruptRequested(run.lifecycle, requestedAt);
      runtime.onWidgetChange?.();
      throw error;
    }
    return { id, name, scope, status: "interrupt-requested" };
  }

  run.lifecycle = markCancelRequested(run.lifecycle);
  runtime.onWidgetChange?.();

  // If parent accept verification is running, abort it and wait for process-group + child termination to finish.
  if (run.acceptAbortController) {
    const acceptDone = run.acceptDonePromise;
    run.acceptAbortController.abort(new Error("Cancelled during accept verification"));
    const settled = acceptDone ? await waitForPromiseWithTimeout(acceptDone, STOP_CONFIRM_TIMEOUT_MS) : true;
    if (run.monitorPromise) {
      await waitForPromiseWithTimeout(run.monitorPromise, STOP_CONFIRM_TIMEOUT_MS);
    }
    if (run.stopFailureError) {
      return { id, name, scope, status: "unconfirmed", error: run.stopFailureError };
    }
    if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
    if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
    if (!run.monitorPromise && settled) {
      run.lifecycle = markCancelConfirmed(run.lifecycle);
      return { id, name, scope, status: "stopped" };
    }
    run.lifecycle = clearCancelRequested(run.lifecycle);
    runtime.onWidgetChange?.();
    return {
      id,
      name,
      scope,
      status: "unconfirmed",
      error: "Could not confirm accept check and child termination within 5s.",
    };
  }

  // Deterministic stop: close the managed Rex block for both ordinary and worktree runs (Git checkout stays intact).
  try {
    await surface.closeBlock(rexSessionId, blockId);
  } catch (error) {
    if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
    if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
    run.lifecycle = clearCancelRequested(run.lifecycle);
    runtime.onWidgetChange?.();
    return { id, name, scope, status: "unconfirmed", error: error instanceof Error ? error.message : String(error) };
  }

  // When monitorRun is active, defer terminal outcome adjudication to the single authority in monitorRun.
  if (run.monitorPromise) {
    run.wakeMonitor?.();
    const settled = await waitForPromiseWithTimeout(run.monitorPromise, STOP_CONFIRM_TIMEOUT_MS);
    if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
    if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
    if (!settled) {
      run.lifecycle = clearCancelRequested(run.lifecycle);
      runtime.onWidgetChange?.();
      return {
        id,
        name,
        scope,
        status: "unconfirmed",
        error: "Could not confirm termination within 5s. The child may still be running; retry the stop if needed.",
      };
    }
    return { id, name, scope, status: "already-terminal" };
  }

  // Fallback for isolated stop calls when no monitor loop is attached.
  const signal = AbortSignal.timeout(STOP_CONFIRM_TIMEOUT_MS);
  try {
    while (!signal.aborted) {
      if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
      if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
      if (existsSync(run.sentinelFile)) {
        run.lifecycle = markCancelConfirmed(run.lifecycle);
        return { id, name, scope, status: "stopped" };
      }
      const inspection = await surface.inspectBlock(rexSessionId, blockId, signal);
      if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
      if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
      if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
        run.lifecycle = markCancelConfirmed(run.lifecycle);
        return { id, name, scope, status: "stopped" };
      }
      await sleep(150, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) {
      if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
      if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
      run.lifecycle = clearCancelRequested(run.lifecycle);
      runtime.onWidgetChange?.();
      return { id, name, scope, status: "unconfirmed", error: error instanceof Error ? error.message : String(error) };
    }
  }

  if (run.lifecycle.terminalOutcome === "cancelled") return { id, name, scope, status: "stopped" };
  if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
  run.lifecycle = clearCancelRequested(run.lifecycle);
  runtime.onWidgetChange?.();
  return {
    id,
    name,
    scope,
    status: "unconfirmed",
    error: "Could not confirm termination within 5s. The child may still be running; retry the stop if needed.",
  };
}

export async function listWorktreesOverview(agentDir: string) {
  try {
    const records = readWorktreeRegistry(agentDir).filter((record) => record.status !== "removed");
    const worktrees = await Promise.all(records.map(inspectWorktree));
    const lines = worktrees.map(({ record, cleanState, commitsAhead, error }) =>
      `- ${record.branch} [${record.id}] (${record.status}, ${cleanState}, +${commitsAhead ?? "?"} commits) | rex=${record.rexSessionId ?? "none"} | ${record.path}${error ? ` [${error}]` : ""}`);
    const text = lines.length ? `Managed Rex worktrees:\n${lines.join("\n")}` : "No managed Rex worktrees found.";
    return { worktrees, text };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { worktrees: [], text: `Managed Rex worktrees unavailable: ${message}` };
  }
}

export async function listAgentOverview({ deps, cwd, agentDir }: { deps: RunnerDependencies; cwd: string; agentDir: string }) {
  const discovered = discoverVisibleAgents({ cwd, agentDir });
  const roles = discovered.map(({ name, source, description, model, thinking, mode }) => ({
    name,
    source,
    ...(description ? { description } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(mode ? { mode } : {}),
  }));
  const activeRuns = [...deps.runtime.runningSubagents.values()]
    .filter((run) => !run.lifecycle.terminalOutcome)
    .map((run) => ({
      id: run.id, name: run.name, agent: run.agent, mode: run.mode, blockId: run.blockId,
      rexSessionId: run.rexSessionId, sessionFile: run.sessionFile, ...projectLifecycle(run.lifecycle),
    }));
  const [availability, { worktrees, text: worktreeText }] = await Promise.all([
    deps.surface.checkAvailability(),
    listWorktreesOverview(agentDir),
  ]);
  const rexAvailable = availability.ok;
  const rexStatus = availability.ok ? "available" : `unavailable (${availability.error})`;
  const text = [
    `Rex supervision: ${rexStatus} | panes=${deps.config.panes.mode}`,
    "", "Roles:", ...(roles.length ? roles.map((role) =>
      `- ${role.name} [${role.source}]${role.model ? ` model=${role.model}` : ""}${role.description ? `: ${role.description}` : ""}`) : ["(none)"]),
    "", "Active runs:", ...(activeRuns.length ? activeRuns.map((run) =>
      `- ${run.id} "${run.name}" [${run.detail ?? run.status}, ${Math.round(run.elapsedMs / 1000)}s] ${run.mode} block=${run.blockId}`) : ["(none)"]),
    "", worktreeText,
  ].join("\n");
  return { rexAvailable, roles, activeRuns, worktrees, text };
}

export async function removeWorktreeAction({ deps, target, parentCwd, preserve, agentDir }: {
  deps: RunnerDependencies; target: string; parentCwd: string; preserve?: boolean; agentDir: string;
}) {
  const activeWorktreePaths = new Set<string>();
  for (const run of deps.runtime.runningSubagents.values()) {
    if (run.lifecycle.terminalOutcome) continue;
    if (run.worktree) activeWorktreePaths.add(run.worktree.path);
    if (run.cwd) activeWorktreePaths.add(run.cwd);
  }
  const outcome = await removeManagedWorktree({
    target,
    parentCwd,
    preserve,
    agentDir,
    activeWorktreePaths,
    inspectSession: deps.surface.inspectSessionBlocks
      ? (sessionId) => deps.surface.inspectSessionBlocks(sessionId)
      : undefined,
    inspectBlock: (sessionId, blockId) => deps.surface.inspectBlock(sessionId, blockId),
    killRexSession: (sessionId) => deps.surface.killSession(sessionId),
  });
  const text = outcome.removed
    ? [
        `Removed worktree ${outcome.record?.branch}${outcome.wipCommitSha ? ` (WIP commit ${outcome.wipCommitSha})` : ""}.`,
        ...outcome.warnings,
      ].join("\n")
    : outcome.error ?? "Worktree removal refused.";
  return { removed: outcome.removed, text, outcome };
}
