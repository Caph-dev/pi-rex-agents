import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { discoverVisibleAgents } from "./catalog.ts";
import { markCancelRequested, markInterruptRequested, projectLifecycle } from "./lifecycle.ts";
import { resolveRunTarget, type RunnerDependencies, type RunningSubagent } from "./runtime.ts";
import { inspectWorktree, readWorktreeRegistry, removeManagedWorktree } from "./worktree.ts";

export type AgentStopScope = "turn" | "run";
export interface AgentStopResult {
  id: string;
  name: string;
  scope: AgentStopScope;
  status: "interrupted" | "stopped" | "unconfirmed" | "already-terminal";
  error?: string;
}

export async function stopSubagent(
  { runtime, surface }: RunnerDependencies,
  target: { id?: string; name?: string; scope: AgentStopScope },
): Promise<AgentStopResult> {
  const { scope } = target;
  if (scope !== "turn" && scope !== "run") throw new Error('rex_agent_stop requires scope "turn" or "run".');
  let run: RunningSubagent;
  try {
    run = resolveRunTarget(runtime, target);
  } catch (error) {
    if (scope === "turn") throw error;
    return { id: target.id ?? "", name: target.name ?? "", scope, status: "already-terminal", error: String(error) };
  }
  const { id, name, rexSessionId, blockId } = run;
  if (run.lifecycle.terminalOutcome) return { id, name, scope, status: "already-terminal" };
  if (scope === "turn") {
    await surface.sendEscape(rexSessionId, blockId);
    run.lifecycle = markInterruptRequested(run.lifecycle);
    runtime.onWidgetChange?.();
    return { id, name, scope, status: "interrupted" };
  }

  run.lifecycle = markCancelRequested(run.lifecycle);
  runtime.onWidgetChange?.();
  let signal: AbortSignal | undefined;
  try {
    if (run.worktree) {
      await surface.sendEscape(rexSessionId, blockId).catch(() => {});
      await surface.sendText(rexSessionId, blockId, "\u0003").catch(() => {});
    } else {
      await surface.closeBlock(rexSessionId, blockId);
    }
    signal = AbortSignal.timeout(5_000);
    while (!signal.aborted) {
      if (existsSync(run.sentinelFile) || run.lifecycle.terminalOutcome === "cancelled") {
        return { id, name, scope, status: "stopped" };
      }
      const inspection = await surface.inspectBlock(rexSessionId, blockId, signal);
      if (inspection.kind === "missing" || (inspection.kind === "present" && inspection.ended)) {
        return { id, name, scope, status: "stopped" };
      }
      await sleep(150, undefined, { signal });
    }
  } catch (error) {
    if (!signal?.aborted) {
      return { id, name, scope, status: "unconfirmed", error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { id, name, scope, status: "unconfirmed", error: "Could not confirm termination within 5s. Retry the stop if needed." };
}

export async function listWorktreesOverview(agentDir: string) {
  const records = readWorktreeRegistry(agentDir).filter((record) => record.status !== "removed");
  const worktrees = await Promise.all(records.map(inspectWorktree));
  const lines = worktrees.map(({ record, cleanState, commitsAhead, error }) =>
    `- ${record.branch} (${record.status}, ${cleanState}, +${commitsAhead ?? "?"} commits) | rex=${record.rexSessionId ?? "none"} | ${record.path}${error ? ` [${error}]` : ""}`);
  const text = lines.length ? `Managed Rex worktrees:\n${lines.join("\n")}` : "No managed Rex worktrees found.";
  return { worktrees, text };
}

export async function listAgentOverview({ deps, cwd, agentDir }: { deps: RunnerDependencies; cwd: string; agentDir: string }) {
  const roles = discoverVisibleAgents({ cwd, agentDir });
  const activeRuns = [...deps.runtime.runningSubagents.values()].filter((run) => !run.lifecycle.terminalOutcome).map((run) => ({
    id: run.id, name: run.name, agent: run.agent, mode: run.mode, blockId: run.blockId,
    rexSessionId: run.rexSessionId, sessionFile: run.sessionFile, ...projectLifecycle(run.lifecycle),
  }));
  const [rexAvailable, { worktrees, text: worktreeText }] = await Promise.all([
    deps.surface.isAvailable(), listWorktreesOverview(agentDir),
  ]);
  const text = [
    `Rex supervision: ${rexAvailable ? "available" : `unavailable (${deps.surface.setupHint()})`} | mode=${deps.config.panes.mode}`,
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
    if (run.worktree) activeWorktreePaths.add(run.worktree.path);
  }
  const outcome = await removeManagedWorktree({
    target, parentCwd, preserve, agentDir, activeWorktreePaths,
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
