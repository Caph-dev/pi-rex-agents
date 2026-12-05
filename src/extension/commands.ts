import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discoverVisibleAgents } from "../core/catalog.ts";
import { getRexAgentsConfigPath, writeRoleModelsConfig, type LoadedRexConfig, type RexAgentsConfig } from "../core/config.ts";
import { listAgentOverview, listWorktreesOverview, removeWorktreeAction, stopSubagent } from "../core/control.ts";
import { NEXT_STEP_DOCTOR, appendNextStep, shellQuote } from "../core/host-text.ts";
import { launchSubagent } from "../core/launch.ts";
import { projectLifecycle } from "../core/lifecycle.ts";
import type { RunnerDependencies, RunningSubagent } from "../core/runtime.ts";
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

async function runRexInit(
  ctx: ExtensionCommandContext,
  agentDir: string,
  onConfigUpdated: (config: RexAgentsConfig) => void,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/rex-init requires interactive UI approval.", "error");
    return;
  }
  const ids = [...new Set(ctx.modelRegistry?.getAvailable?.().map(({ provider, id }) => `${provider}/${id}`))];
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
  const models: RexAgentsConfig["models"] = Object.create(null);
  const summary: string[] = [];
  for (const role of roles) {
    const choice = await ctx.ui.select(`Choose a model for ${role.name}`, [...ids, useParent, "Cancel"], {
      timeout: 60_000,
      blockedKind: "question",
    });
    if (!choice || (choice !== useParent && !ids.includes(choice))) {
      ctx.ui.notify("Initialization cancelled. Config unchanged.", "info");
      return;
    }
    if (choice !== useParent) models[role.name] = choice;
    const override = role.model?.trim();
    summary.push(`${role.name} → ${choice}${override ? ` (role frontmatter pins ${override})` : ""}`);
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
  const saved = writeRoleModelsConfig({ agentDir, models });
  onConfigUpdated(saved.config);
  ctx.ui.notify(`Saved role models to ${saved.path}.\n${preview}`, "info");
}

const FOCUS_ACTION = "Focus";
const INTERRUPT_ACTION = "Interrupt turn";
const STOP_ACTION = "Stop run";
const COPY_ACTION = "Copy resume command";

export function formatRunningAgents(runs: readonly RunningSubagent[]): string {
  if (runs.length === 0) return "No running Rex agents.";
  return runs
    .map((run) => {
      const { status, detail } = projectLifecycle(run.lifecycle);
      return `${run.name} (${run.id}) ${detail ?? status} block=${run.blockId}`;
    })
    .join("\n");
}

export function childResumeCommand(run: { sessionFile: string }, childEntryPath: string): string {
  return `pi --session ${shellQuote(run.sessionFile)} -e ${shellQuote(childEntryPath)}`;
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
    } else if (action === COPY_ACTION) {
      const command = childResumeCommand(run, deps.childEntryPath);
      await copyToClipboard(command).catch(() => {});
      ctx.ui.notify(command, "info");
    } else if (action === INTERRUPT_ACTION || action === STOP_ACTION) {
      const res = await stopSubagent(deps, { id: run.id, scope: action === INTERRUPT_ACTION ? "turn" : "run" });
      if (res.status === "interrupted") ctx.ui.notify(`Interrupted the turn for "${res.name}".`, "info");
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
    description: "Spawn a named Rex subagent or show the Rex overview (/rex-agent <role> <task> | /rex-agent list)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "list") {
        const { text } = await listAgentOverview({ deps, cwd: ctx.cwd, agentDir });
        ctx.ui.notify(text, "info");
        return;
      }

      const { head: roleName, rest: task } = splitFirstToken(trimmed);
      if (!task) {
        ctx.ui.notify("Usage: /rex-agent <role> <task>  (or /rex-agent list)", "warning");
        return;
      }

      try {
        const res = await launchSubagent(deps, ctx, pi, { name: roleName, agent: roleName, task });
        ctx.ui.notify(
          `Started Rex subagent "${res.name}" (${res.id}) using ${res.model} [${res.thinking}] in block ${res.blockId}.`,
          "info",
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(appendNextStep(`Failed to start "${roleName}": ${message}`, NEXT_STEP_DOCTOR), "error");
      }
    },
  });

  pi.registerCommand("rex-agents", {
    description: "List running Rex children and focus, interrupt, stop, or copy a resume command",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const runs = [...deps.runtime.runningSubagents.values()];
      const text = formatRunningAgents(runs);
      if (runs.length === 0 || !ctx.hasUI) {
        ctx.ui.notify(text, "info");
        return;
      }
      const picked = await ctx.ui.select(text, runs.map(agentChoice), { timeout: 60_000 });
      if (!picked) return;
      const run = runs.find((item) => agentChoice(item) === picked);
      if (!run) return;
      const action = await ctx.ui.select(picked, [FOCUS_ACTION, INTERRUPT_ACTION, STOP_ACTION, COPY_ACTION], {
        timeout: 60_000,
      });
      if (!action) return;
      await runAgentAction(deps, ctx, run, action);
    },
  });

  pi.registerCommand("rex-worktree", {
    description: "Create, list, or safely remove managed Git worktree Rex sessions (/rex-worktree <name> [task] | list | remove <target>)",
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
      const task =
        rest ||
        "Continue working on the current task in this isolated Git worktree. Run tests and commit your changes when ready; do not push or merge.";
      try {
        const res = await launchSubagent(deps, ctx, pi, {
          name: `wt-${branch}`,
          task,
          fork: true,
          mode: "interactive",
          worktree: { branch },
        });
        ctx.ui.notify(
          `Opened worktree "${res.worktreeBranch}" at ${res.worktreePath} in Rex session ${res.rexSessionId}.`,
          "info",
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(
          appendNextStep(`Failed to launch worktree "${branch}": ${message}`, NEXT_STEP_DOCTOR),
          "error",
        );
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
    description: "Check Rex connectivity, the Pi binary, config, and role models",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      refreshConfig();
      const state = configFile();
      const catalog = ctx.modelRegistry?.getAvailable?.().map(({ provider, id }) => `${provider}/${id}`) ?? null;
      const piBinary = inspectParentPi();
      const models = inspectRoleModels({ configError: state.error, models: state.config.models, catalog });
      const rexConnected = await deps.surface.isAvailable();
      const text = formatRexDoctorReport({
        rexStatusText: rexConnected ? "Rex connected." : deps.surface.setupHint(),
        piText: piBinary.text,
        configError: state.error,
        modelText: models.text,
      });
      ctx.ui.notify(text, rexConnected && !state.error && piBinary.ok && models.ok ? "info" : "warning");
    },
  });
}
