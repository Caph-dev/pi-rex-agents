import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discoverVisibleAgents, inspectAgentCatalog } from "../core/catalog.ts";
import {
  getRexAgentsConfigPath, loadRexAgentsConfig, updateRoleModelsConfig,
  type LoadedRexConfig, type RexAgentsConfig, type RoleModelPref, type ThinkingLevel,
} from "../core/config.ts";
import { listAgentOverview, listWorktreesOverview, removeWorktreeAction, stopSubagent } from "../core/control.ts";
import { launchSubagent } from "../core/launch.ts";
import { projectLifecycle } from "../core/lifecycle.ts";
import { collectAvailableModels } from "../core/routing.ts";
import type { RunnerDependencies, RunningSubagent } from "../core/runtime.ts";
import { hasValidSessionHeader } from "../core/session.ts";
import { formatRexDoctorReport, inspectParentPi, inspectRoleModels } from "./doctor.ts";

function splitFirstToken(raw: string): { head: string; rest: string } {
  const trimmed = raw.trim();
  const space = trimmed.search(/\s/);
  if (space === -1) return { head: trimmed, rest: "" };
  return {
    head: trimmed.slice(0, space),
    rest: trimmed.slice(space + 1).trim(),
  };
}

function describeExistingPref(pref: string | RoleModelPref): string {
  if (typeof pref === "string") return pref;
  const parts = [pref.model ?? "parent model"];
  if (pref.thinking) parts.push(`thinking=${pref.thinking}`);
  return parts.join(", ");
}

async function runRexInit(
  ctx: ExtensionCommandContext,
  agentDir: string,
  onConfigUpdated: (config: RexAgentsConfig) => void,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/rex-init requires interactive UI approval.", "error");
    return;
  }
  const existing = loadRexAgentsConfig({ agentDir });
  if (existing.error) {
    ctx.ui.notify(`Cannot update config while it has an error: ${existing.error}`, "error");
    return;
  }

  const ids = [...new Set((collectAvailableModels(ctx) ?? []).map((entry) => entry.fullId))];
  if (ids.length === 0) {
    ctx.ui.notify("No authenticated models found. Authenticate a provider before running /rex-init.", "warning");
    return;
  }

  const roles = discoverVisibleAgents({ cwd: ctx.cwd, agentDir });
  if (roles.length === 0) {
    ctx.ui.notify("No visible Rex roles found.", "info");
    return;
  }

  const useParent = "Use parent model";
  const approve = "Approve & Write rex-agents/config.json";
  const updates: Record<string, string | null> = Object.create(null);
  const summary: string[] = [];
  let editableCount = 0;

  for (const role of roles) {
    const pinned = role.model?.trim();
    if (pinned) {
      summary.push(`${role.name} → ${pinned} (pinned in role frontmatter; unchanged)`);
      continue;
    }
    editableCount += 1;
    const currentPref = Object.hasOwn(existing.config.models, role.name) ? existing.config.models[role.name] : undefined;
    const currentThinking = typeof currentPref === "object" && currentPref !== null ? currentPref.thinking : undefined;
    const keepLabel = currentPref !== undefined ? `Keep current (${describeExistingPref(currentPref)})` : undefined;
    const options = [...(keepLabel ? [keepLabel] : []), ...ids, useParent, "Cancel"];

    const choice = await ctx.ui.select(`Choose a model for ${role.name}`, options, {
      timeout: 60_000,
      blockedKind: "question",
    });
    if (!choice || choice === "Cancel" || (choice !== keepLabel && choice !== useParent && !ids.includes(choice))) {
      ctx.ui.notify("Initialization cancelled. Config unchanged.", "info");
      return;
    }

    if (choice === keepLabel && currentPref !== undefined) {
      summary.push(`${role.name} → ${describeExistingPref(currentPref)} (kept)`);
    } else if (choice === useParent) {
      updates[role.name] = null;
      summary.push(
        currentThinking
          ? `${role.name} → Use parent model (thinking=${currentThinking} preserved)`
          : `${role.name} → Use parent model`,
      );
    } else {
      updates[role.name] = choice;
      summary.push(`${role.name} → ${choice}${currentThinking ? ` (thinking=${currentThinking} preserved)` : ""}`);
    }
  }

  if (editableCount === 0) {
    ctx.ui.notify(`All visible roles pin their model in frontmatter. Config unchanged.\n${summary.join("\n")}`, "info");
    return;
  }

  const path = getRexAgentsConfigPath(agentDir);
  const preview = summary.join("\n");
  const choice = await ctx.ui.select(`Write role models to ${path}?\n${preview}`, ["Cancel (keep unchanged)", approve], {
    timeout: 60_000,
    blockedKind: "permission",
  });
  if (choice !== approve) {
    ctx.ui.notify("Initialization cancelled. Config unchanged.", "info");
    return;
  }
  const saved = await updateRoleModelsConfig({ agentDir, expectedMtimeMs: existing.mtimeMs, updates });
  onConfigUpdated(saved.config);
  ctx.ui.notify(`Saved role models to ${saved.path}.\n${preview}`, "info");
}

const FOCUS_ACTION = "Focus";
const INTERRUPT_ACTION = "Interrupt turn";
const STOP_ACTION = "Stop run";
const OVERVIEW_CHOICE = "Overview (roles & worktrees)";

export function formatRunningAgents(runs: readonly RunningSubagent[]): string {
  if (runs.length === 0) return "No running Rex agents.";
  return runs
    .map((run) => {
      const { status, detail } = projectLifecycle(run.lifecycle);
      return `${run.name} (${run.id}) ${detail ?? status} block=${run.blockId}`;
    })
    .join("\n");
}

function agentChoice(run: RunningSubagent): string {
  return `${run.id} ${run.name}`;
}

async function runAgentAction(
  deps: RunnerDependencies,
  ctx: ExtensionCommandContext,
  run: RunningSubagent,
  action: string,
): Promise<void> {
  try {
    if (action === FOCUS_ACTION) {
      await deps.surface.focusBlock(run.rexSessionId, run.blockId);
      ctx.ui.notify(`Focused "${run.name}".`, "info");
    } else if (action === INTERRUPT_ACTION || action === STOP_ACTION) {
      const res = await stopSubagent(deps, { id: run.id, scope: action === INTERRUPT_ACTION ? "turn" : "run" });
      if (res.status === "interrupt-requested") ctx.ui.notify(`Sent interrupt request (Escape) to "${res.name}".`, "info");
      else if (res.status === "stopped") ctx.ui.notify(`Stopped "${res.name}".`, "info");
      else ctx.ui.notify(res.error ?? `Stop ${res.status} for "${res.name}".`, "warning");
    }
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

export function registerRexCommands(options: {
  pi: ExtensionAPI;
  deps: RunnerDependencies;
  agentDir: string;
  refreshConfig: () => void;
  configFile: () => LoadedRexConfig;
  onConfigUpdated: (next: RexAgentsConfig) => void;
}): void {
  const { pi, deps, agentDir, refreshConfig, configFile, onConfigUpdated } = options;

  pi.registerCommand("rex-agent", {
    description: "Start a named Rex subagent (/rex-agent <role> <task>)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const { head: roleName, rest: task } = splitFirstToken(trimmed);
      if (!roleName || !task) {
        ctx.ui.notify("Usage: /rex-agent <role> <task>  (use /rex-agents to view roles and manage runs)", "warning");
        return;
      }

      try {
        const res = await launchSubagent(deps, ctx, pi, { name: roleName, agent: roleName, task, caller: "user" });
        ctx.ui.notify(
          `Started ${res.agent ?? res.name} · ${res.mode} · id=${res.id} (${res.model} [${res.thinking}], block=${res.blockId}).`,
          "info",
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Failed to start "${roleName}": ${message}`, "error");
      }
    },
  });

  pi.registerCommand("rex-agents", {
    description: "View roles, worktrees, and active runs; focus, interrupt, or stop a running child",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const runs = [...deps.runtime.runningSubagents.values()].filter((run) => !run.lifecycle.terminalOutcome);
      if (runs.length === 0 || !ctx.hasUI) {
        const { text } = await listAgentOverview({ deps, cwd: ctx.cwd, agentDir });
        ctx.ui.notify(text, "info");
        return;
      }
      const text = formatRunningAgents(runs);
      const picked = await ctx.ui.select(text, [...runs.map(agentChoice), OVERVIEW_CHOICE], { timeout: 60_000 });
      if (!picked) return;
      if (picked === OVERVIEW_CHOICE) {
        const overview = await listAgentOverview({ deps, cwd: ctx.cwd, agentDir });
        ctx.ui.notify(overview.text, "info");
        return;
      }
      const run = runs.find((item) => agentChoice(item) === picked);
      if (!run) return;
      const action = await ctx.ui.select(picked, [FOCUS_ACTION, INTERRUPT_ACTION, STOP_ACTION], {
        timeout: 60_000,
      });
      if (!action) return;
      await runAgentAction(deps, ctx, run, action);
    },
  });

  pi.registerCommand("rex-worktree", {
    description: "Create, list, or safely remove managed Git worktree Rex sessions (/rex-worktree <branch> [task] | list | remove <target> [--preserve])",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const { head, rest } = splitFirstToken(trimmed);

      if (!trimmed || head === "list") {
        const { text } = await listWorktreesOverview(agentDir);
        ctx.ui.notify(text, "info");
        return;
      }

      if (head === "remove") {
        const preserve = /(?:^|\s)--preserve$/.test(rest);
        const target = preserve ? rest.slice(0, -"--preserve".length).trim() : rest;
        if (!target) {
          ctx.ui.notify("Usage: /rex-worktree remove <branch|path|id> [--preserve]", "warning");
          return;
        }
        const { removed, text } = await removeWorktreeAction({ deps, target, parentCwd: ctx.cwd, preserve, agentDir });
        ctx.ui.notify(text, removed ? "info" : "error");
        return;
      }

      const branch = head;
      const parentFile = ctx.sessionManager.getSessionFile();
      const canFork = hasValidSessionHeader(parentFile);
      const defaultTask = canFork
        ? "Continue working on the current task in this isolated Git worktree. Verify your changes. Do not commit, push, or merge unless requested."
        : "This is an isolated Git worktree without inherited conversation context. Wait for the user's instructions; do not commit, push, or merge unless requested.";
      const task = rest || defaultTask;
      try {
        const res = await launchSubagent(deps, ctx, pi, {
          name: `wt-${branch}`,
          task,
          fork: canFork,
          mode: "interactive",
          worktree: { branch },
          caller: "user",
        });
        ctx.ui.notify(
          `Opened worktree "${res.worktreeBranch}" at ${res.worktreePath} in Rex session ${res.rexSessionId}.`,
          "info",
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Failed to launch worktree "${branch}": ${message}`, "error");
      }
    },
  });

  pi.registerCommand("rex-init", {
    description: "Choose model preferences for visible Rex subagent roles",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      try {
        await runRexInit(ctx, agentDir, onConfigUpdated);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("rex-doctor", {
    description: "Check Rex connectivity, the Pi binary, config, roles, and effective models",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      refreshConfig();
      const state = configFile();
      const authenticatedModels = collectAvailableModels(ctx);
      const piBinary = inspectParentPi(process.env, ctx.cwd);
      const { agents, issues: catalogIssues } = inspectAgentCatalog({ cwd: ctx.cwd, agentDir });
      const visibleRoles = agents.filter((role) => !role.disableModelInvocation);
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const parentThinking = (pi.getThinkingLevel?.() ?? "off") as ThinkingLevel;
      const models = inspectRoleModels({
        configError: state.error,
        models: state.config.models,
        roles: visibleRoles,
        parentModel,
        parentThinking,
        authenticatedModels,
      });
      const availability = await deps.surface.checkAvailability();
      const text = formatRexDoctorReport({
        rexStatusText: availability.ok ? "Rex connected." : `Rex unavailable: ${availability.error}`,
        piText: piBinary.text,
        configError: state.error,
        configWarnings: state.config.warnings,
        catalogIssues,
        modelText: models.text,
      });
      const healthy =
        availability.ok &&
        !state.error &&
        state.config.warnings.length === 0 &&
        catalogIssues.length === 0 &&
        piBinary.ok &&
        models.ok;
      ctx.ui.notify(text, healthy ? "info" : "warning");
    },
  });
}
