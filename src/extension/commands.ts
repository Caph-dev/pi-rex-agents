import { readFileSync } from "node:fs";
import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discoverVisibleAgents, loadAgentDefinition } from "../core/catalog.ts";
import {
  getRexAgentsConfigPath,
  readHerdrImportableConfig,
  writeTaskModelsConfig,
  type HerdrImportPayload,
  type LoadedRexConfig,
  type ModelConfig,
  type RexAgentsConfig,
  type TaskCategory,
  type ThinkingLevel,
} from "../core/config.ts";
import { NEXT_STEP_DOCTOR, appendNextStep, shellQuote } from "../core/host-text.ts";
import { projectLifecycle } from "../core/lifecycle.ts";
import { isThinkingLevel, resolveRuntimePlans } from "../core/routing.ts";
import { launchSubagent, stopSubagent, type RunnerDependencies, type RunningSubagent } from "../core/runner.ts";
import { inspectWorktree, readWorktreeRegistry, removeManagedWorktree } from "../core/worktree.ts";
import { formatRexResumeTrustLua } from "../rex/osc-resume.ts";
import {
  formatRexDoctorReport,
  inspectCategoryModels,
  inspectParentPi,
  inspectResumeRule,
  readOutcomeLedgerTail,
} from "./doctor.ts";
import { buildRexIteratePrompt, buildRexPlanPrompt } from "./plan-prompt.ts";

function canonicalSafe(p: string): string {
  return p;
}

function splitFirstToken(raw: string): { head: string; rest: string } {
  const trimmed = raw.trim();
  const space = trimmed.search(/\s/);
  if (space === -1) return { head: trimmed, rest: "" };
  return {
    head: trimmed.slice(0, space),
    rest: trimmed.slice(space + 1).trim(),
  };
}

const WRITE_MODELS_TOOL = "rex_agent_write_models";
const LET_MODEL_DRAFT = "Let the model draft";
const CANCEL = "Cancel";
const CANCEL_KEEP = "Cancel (keep unchanged)";
const APPROVE_WRITE = "Approve & Write rex-agents/config.json";
const SKIP = "Skip";
const BUILTIN_ROLES = ["scout", "worker", "reviewer", "planner"] as const;
const WIZARD_CATEGORIES: readonly { category: TaskCategory; required: boolean }[] = [
  { category: "coding", required: true },
  { category: "review", required: true },
  { category: "recon", required: true },
  { category: "architecture", required: true },
  { category: "qa", required: false },
  { category: "docs", required: false },
];

interface InitHost {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  agentDir: string;
  examplePath: string;
  refreshConfig: () => void;
  configFile: () => LoadedRexConfig;
  onConfigUpdated: (next: RexAgentsConfig) => void;
}

function initFlags(raw: string): { draft: boolean; importHerdr: boolean } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  return {
    draft: tokens.includes("--draft"),
    importHerdr: tokens.includes("--import-herdr"),
  };
}

function enableWriteModels(pi: ExtensionAPI): void {
  const current = pi.getActiveTools();
  if (current.includes(WRITE_MODELS_TOOL)) return;
  pi.setActiveTools([...current, WRITE_MODELS_TOOL]);
}

function enableModelDraft(pi: ExtensionAPI, ctx: ExtensionCommandContext): void {
  enableWriteModels(pi);
  ctx.ui.notify("rex_agent_write_models is enabled for this session. Nothing was written.", "info");
}

function refuseWithoutUi(ctx: ExtensionCommandContext): boolean {
  if (ctx.hasUI) return false;
  ctx.ui.notify("Refusing config write without interactive UI approval.", "error");
  return true;
}

function authenticatedModelIds(ctx: ExtensionCommandContext): string[] {
  const available = ctx.modelRegistry?.getAvailable?.() ?? [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const model of available) {
    const id = `${model.provider}/${model.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sessionModelId(ctx: ExtensionCommandContext): string | undefined {
  const model = ctx.model;
  if (!model) return undefined;
  return `${model.provider}/${model.id}`;
}

function parentThinkingLevel(pi: ExtensionAPI): ThinkingLevel {
  const level = pi.getThinkingLevel();
  return isThinkingLevel(level) ? level : "medium";
}

function modelsForPreview(
  base: ModelConfig,
  tasks: Partial<Record<TaskCategory, string[]>>,
  tasksThinking: Partial<Record<TaskCategory, ThinkingLevel>> | undefined,
  agents?: Record<string, string>,
): ModelConfig {
  return {
    ...base,
    agents: agents ? { ...base.agents, ...agents } : base.agents,
    tasks,
    tasksThinking: tasksThinking ?? base.tasksThinking,
  };
}

function thinkingForCategory(category: TaskCategory, cwd: string): ThinkingLevel {
  for (const role of BUILTIN_ROLES) {
    const def = loadAgentDefinition(role, { cwd });
    if (def?.task !== category || !def.thinking || !isThinkingLevel(def.thinking)) continue;
    return def.thinking;
  }
  return "low";
}

function builtinRoleLines(options: {
  cwd: string;
  modelConfig: ModelConfig;
  parentModel?: string;
  parentThinking: ThinkingLevel;
  authenticated: ReadonlySet<string>;
}): string[] {
  return BUILTIN_ROLES.map((role) => {
    const def = loadAgentDefinition(role, { cwd: options.cwd });
    let model = "(unresolved)";
    try {
      const plans = resolveRuntimePlans({
        agentName: role,
        agentModel: def?.model,
        agentThinking: def?.thinking,
        agentTask: def?.task,
        modelConfig: options.modelConfig,
        parentModel: options.parentModel,
        parentThinking: options.parentThinking,
      });
      const first = plans[0];
      if (first) model = first.model;
    } catch {
      model = "(unresolved)";
    }
    const catalog = options.authenticated.has(model) ? "authenticated" : "not authenticated";
    return `${role} → ${model} (${catalog})`;
  });
}

async function confirmHerdrImport(host: InitHost, imported: HerdrImportPayload): Promise<void> {
  const { pi, ctx, agentDir, examplePath, refreshConfig, configFile, onConfigUpdated } = host;
  if (refuseWithoutUi(ctx)) return;
  refreshConfig();
  const targetPath = getRexAgentsConfigPath(agentDir);
  const tasks = imported.models.tasks ?? {};
  const tasksThinking = imported.models.tasksThinking;
  const modelConfig = modelsForPreview(configFile().config.models, tasks, tasksThinking, imported.models.agents);
  const roles = builtinRoleLines({
    cwd: ctx.cwd,
    modelConfig,
    parentModel: sessionModelId(ctx),
    parentThinking: parentThinkingLevel(pi),
    authenticated: new Set(authenticatedModelIds(ctx)),
  });
  const preview = [
    `Import settings from ${imported.sourcePath} → ${targetPath}:`,
    ...Object.entries(tasks).map(
      ([cat, models]) =>
        `  ${cat}: ${(models ?? []).join(", ")} (thinking: ${tasksThinking?.[cat as TaskCategory] ?? "default"})`,
    ),
    ...roles,
  ].join("\n");
  const choice = await ctx.ui.select(preview, [CANCEL_KEEP, APPROVE_WRITE, LET_MODEL_DRAFT], {
    timeout: 60_000,
    blockedKind: "permission",
  });
  if (choice === LET_MODEL_DRAFT) {
    enableModelDraft(pi, ctx);
    return;
  }
  if (choice !== APPROVE_WRITE) {
    ctx.ui.notify("Import cancelled; no config file written.", "info");
    return;
  }
  const saved = writeTaskModelsConfig({
    agentDir,
    examplePath,
    tasks,
    tasksThinking,
    tasksMeta: {
      generatedAt: new Date().toISOString(),
      method: "imported-from-herdr-agents",
    },
    patchSections: {
      ...(imported.models.default ? { defaultModel: imported.models.default } : {}),
      ...(imported.models.agents ? { agents: imported.models.agents } : {}),
      ...(imported.panes ? { panes: imported.panes } : {}),
      ...(imported.persistent ? { persistent: imported.persistent } : {}),
      ...(imported.supervision ? { supervision: imported.supervision } : {}),
      ...(imported.status ? { status: imported.status } : {}),
    },
  });
  onConfigUpdated(saved.config);
  ctx.ui.notify([`Saved imported configuration to ${saved.path}.`, ...roles].join("\n"), "info");
}

async function chooseTaskModels(host: InitHost): Promise<void> {
  const { pi, ctx, agentDir, examplePath, refreshConfig, configFile, onConfigUpdated } = host;
  if (refuseWithoutUi(ctx)) return;
  const ids = authenticatedModelIds(ctx);
  const targetPath = getRexAgentsConfigPath(agentDir);
  if (ids.length === 0) {
    ctx.ui.notify(
      `No authenticated models found in registry. Configure ${targetPath} manually or authenticate a provider first.`,
      "warning",
    );
    return;
  }
  const authenticated = new Set(ids);
  const tasks: Partial<Record<TaskCategory, string[]>> = {};
  const tasksThinking: Partial<Record<TaskCategory, ThinkingLevel>> = {};
  for (const step of WIZARD_CATEGORIES) {
    const choice = await ctx.ui.select(
      `Choose an authenticated model for ${step.category}`,
      [
        ...ids,
        ...(step.required ? [] : [SKIP]),
        ...(step.category === "coding" ? [LET_MODEL_DRAFT] : []),
        CANCEL,
      ],
      { timeout: 60_000, blockedKind: "question" },
    );
    if (choice === LET_MODEL_DRAFT) {
      enableModelDraft(pi, ctx);
      return;
    }
    if (!step.required && choice === SKIP) continue;
    if (!choice || !authenticated.has(choice)) {
      ctx.ui.notify("Initialization cancelled; no file written.", "info");
      return;
    }
    tasks[step.category] = [choice];
    tasksThinking[step.category] = thinkingForCategory(step.category, ctx.cwd);
  }

  refreshConfig();
  const roles = builtinRoleLines({
    cwd: ctx.cwd,
    modelConfig: modelsForPreview(configFile().config.models, tasks, tasksThinking),
    parentModel: sessionModelId(ctx),
    parentThinking: parentThinkingLevel(pi),
    authenticated,
  });
  const summary = [
    `Write task models → ${targetPath}:`,
    ...WIZARD_CATEGORIES.map((step) => {
      const chosen = tasks[step.category];
      if (!chosen) return `  ${step.category}: skipped`;
      return `  ${step.category}: ${chosen.join(", ")} [${tasksThinking[step.category]}]`;
    }),
    ...roles,
  ].join("\n");
  const choice = await ctx.ui.select(summary, [CANCEL_KEEP, APPROVE_WRITE, LET_MODEL_DRAFT], {
    timeout: 60_000,
    blockedKind: "permission",
  });
  if (choice === LET_MODEL_DRAFT) {
    enableModelDraft(pi, ctx);
    return;
  }
  if (choice !== APPROVE_WRITE) {
    ctx.ui.notify("Initialization cancelled; no file written.", "info");
    return;
  }
  const saved = writeTaskModelsConfig({
    agentDir,
    examplePath,
    tasks,
    tasksThinking,
    tasksMeta: {
      generatedAt: new Date().toISOString(),
      method: "category-select",
    },
  });
  onConfigUpdated(saved.config);
  ctx.ui.notify([`Saved task routing config to ${saved.path}.`, ...roles].join("\n"), "info");
}

async function runRexInit(host: InitHost, args: string): Promise<void> {
  const flags = initFlags(args);
  const imported = flags.draft ? null : readHerdrImportableConfig(host.agentDir);
  if (flags.importHerdr && !flags.draft && !imported) {
    host.ctx.ui.notify("No existing ~/.pi/agent/herdr-agents/config.json found to import.", "warning");
    return;
  }
  if (imported && !flags.draft) {
    await confirmHerdrImport(host, imported);
    return;
  }
  await chooseTaskModels(host);
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOCUS_ACTION = "Focus";
const INTERRUPT_ACTION = "Interrupt turn";
const STOP_ACTION = "Stop run";
const COPY_ACTION = "Copy resume command";

export function formatRunningAgents(runs: readonly RunningSubagent[]): string {
  if (runs.length === 0) return "No running Rex agents.";
  return runs
    .map((run) => {
      const label = projectLifecycle(run.lifecycle).label;
      return `${run.name} (${run.id}) ${label} block=${run.blockId}`;
    })
    .join("\n");
}

export function childResumeCommand(
  run: { sessionFile: string; worktree?: unknown },
  childEntryPath: string,
): string {
  if (run.worktree) {
    const id = readPiSessionId(run.sessionFile);
    const session = id && SESSION_UUID.test(id) ? id : run.sessionFile;
    return `pi --session ${shellQuote(session)}`;
  }
  return `pi --session ${shellQuote(run.sessionFile)} -e ${shellQuote(childEntryPath)}`;
}

function readPiSessionId(sessionFile: string): string | undefined {
  try {
    const first = readFileSync(sessionFile, "utf8")
      .split(/\r?\n/)
      .find((line) => line.length > 0);
    if (!first) return undefined;
    const parsed = JSON.parse(first) as { id?: unknown };
    return typeof parsed.id === "string" ? parsed.id : undefined;
  } catch {
    return undefined;
  }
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
  if (action === FOCUS_ACTION) {
    try {
      await deps.surface.focusBlock(run.rexSessionId, run.blockId);
      ctx.ui.notify(`Focused "${run.name}".`, "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
    return;
  }
  if (action === INTERRUPT_ACTION) {
    try {
      const res = await stopSubagent(deps, { id: run.id, scope: "turn" });
      ctx.ui.notify(`Interrupted the turn for "${res.name}".`, "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
    return;
  }
  if (action === STOP_ACTION) {
    const res = await stopSubagent(deps, { id: run.id, scope: "run" });
    const detail = res.error ? ` ${res.error}` : "";
    ctx.ui.notify(
      res.status === "stopped" ? `Stopped "${res.name}".` : `Stop ${res.status} for "${res.name}".${detail}`,
      res.status === "stopped" ? "info" : "warning",
    );
    return;
  }
  if (action === COPY_ACTION) {
    const command = childResumeCommand(run, deps.childEntryPath);
    try {
      await copyToClipboard(command);
    } catch {
      // The notification still shows the command the user can copy.
    }
    ctx.ui.notify(command, "info");
  }
}

export function registerRexCommands(options: {
  pi: ExtensionAPI;
  deps: RunnerDependencies;
  config: RexAgentsConfig;
  examplePath: string;
  agentDir: string;
  refreshConfig: () => void;
  configFile: () => LoadedRexConfig;
  onConfigUpdated: (next: RexAgentsConfig) => void;
}): void {
  const { pi, deps, examplePath, agentDir, refreshConfig, configFile, onConfigUpdated } = options;

  // 1. /rex-agent <role> <task> | /rex-agent list
  pi.registerCommand("rex-agent", {
    description: "Spawn a named Rex subagent or list available roles (/rex-agent <role> <task> | /rex-agent list)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "list") {
        const agents = discoverVisibleAgents({ cwd: ctx.cwd });
        if (agents.length === 0) {
          ctx.ui.notify("No subagent roles discovered.", "info");
          return;
        }
        const lines = agents.map(
          (a) => `- ${a.name} [${a.source}]${a.cli ? ` (${a.cli})` : ""}: ${a.description ?? "(no description)"}`,
        );
        ctx.ui.notify(`Available Rex subagent roles:\n${lines.join("\n")}`, "info");
        return;
      }

      const { head: roleName, rest: task } = splitFirstToken(trimmed);
      if (!task) {
        ctx.ui.notify("Usage: /rex-agent <role> <task>  (or /rex-agent list)", "warning");
        return;
      }

      const def = loadAgentDefinition(roleName, { cwd: ctx.cwd });
      if (!def) {
        ctx.ui.notify(`Role "${roleName}" not found. Run /rex-agent list to see available roles.`, "error");
        return;
      }

      try {
        const res = await launchSubagent(deps, ctx, pi, {
          name: roleName,
          agent: roleName,
          task,
        });
        const started = `Started Rex subagent "${res.name}" (${res.id}) using ${res.model} [${res.thinking}] in block ${res.blockId}.`;
        ctx.ui.notify(res.deprecation ? `${started}\n${res.deprecation}` : started, "info");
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

  // 2. /rex-worktree <name> [task] | list | remove <target> [--preserve]
  pi.registerCommand("rex-worktree", {
    description: "Create, list, or safely remove managed Git worktree Rex sessions (/rex-worktree <name> [task] | list | remove <target>)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const { head, rest } = splitFirstToken(trimmed);

      if (!trimmed || head === "list") {
        const records = readWorktreeRegistry().filter((r) => r.status !== "removed");
        if (records.length === 0) {
          ctx.ui.notify("No managed Rex worktrees found.", "info");
          return;
        }
        const lines: string[] = [];
        for (const rec of records) {
          const insp = await inspectWorktree(rec);
          lines.push(
            `- ${rec.branch} (${rec.status}, ${insp.cleanState}, +${insp.commitsAhead ?? "?"} commits) | rex=${rec.rexSessionId ?? "none"} | ${rec.path}`,
          );
        }
        ctx.ui.notify(`Managed Rex worktrees:\n${lines.join("\n")}`, "info");
        return;
      }

      if (head === "remove") {
        const preserve = rest.includes("--preserve");
        const target = rest.replace(/--preserve/g, "").trim();
        if (!target) {
          ctx.ui.notify("Usage: /rex-worktree remove <branch|path|id> [--preserve]", "warning");
          return;
        }
        const activePaths = new Set(
          [...deps.runtime.runningSubagents.values()]
            .filter((r) => r.worktree)
            .map((r) => canonicalSafe(r.worktree!.path)),
        );
        const outcome = await removeManagedWorktree({
          target,
          parentCwd: ctx.cwd,
          activeWorktreePaths: activePaths,
          preserve,
          killRexSession: (sessionId) => deps.surface.killSession(sessionId),
        });
        if (!outcome.removed) {
          ctx.ui.notify(outcome.error ?? "Worktree removal refused.", "error");
          return;
        }
        const extra = outcome.wipCommitSha ? ` (WIP commit ${outcome.wipCommitSha.slice(0, 8)})` : "";
        const warns = outcome.warnings.length > 0 ? `\nWarnings: ${outcome.warnings.join("; ")}` : "";
        ctx.ui.notify(`Removed worktree ${outcome.record?.branch}${extra}.${warns}`, "info");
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

  // 3. /rex-init [--draft | --import-herdr | --resume-rules]
  pi.registerCommand("rex-init", {
    description: "Initialize ~/.pi/agent/rex-agents/config.json (--draft, --import-herdr, --resume-rules)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (trimmed === "--resume-rules") {
        const lua = formatRexResumeTrustLua(agentDir);
        ctx.ui.notify(`Add these OSC 7577 trust rules to ~/.config/rex/init.lua:\n\n${lua}`, "info");
        return;
      }
      await runRexInit(
        { pi, ctx, agentDir, examplePath, refreshConfig, configFile, onConfigUpdated },
        trimmed,
      );
    },
  });

  pi.registerCommand("rex-doctor", {
    description: "Check Rex, the pi binary, config, category models, and the worktree resume rule",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      refreshConfig();
      const state = configFile();
      const available = ctx.modelRegistry?.getAvailable?.() ?? [];
      const catalog = available.length === 0 ? null : available.map((model) => `${model.provider}/${model.id}`);
      const piBinary = inspectParentPi();
      const models = inspectCategoryModels({
        configError: state.error,
        tasks: state.config.models.tasks,
        catalog,
      });
      const resume = inspectResumeRule(agentDir);
      const text = formatRexDoctorReport({
        rexBlockSet: Boolean(process.env.REX_BLOCK?.trim()),
        piText: piBinary.text,
        configError: state.error,
        modelText: models.text,
        resumeText: resume.text,
        ledgerLines: readOutcomeLedgerTail(agentDir),
      });
      const warning = Boolean(state.error) || !piBinary.ok || !models.ok || !resume.ok;
      ctx.ui.notify(text, warning ? "warning" : "info");
    },
  });

  // 4. /rex-plan <goal>
  pi.registerCommand("rex-plan", {
    description: "Run multi-phase planning, implementation, and review using Rex subagents",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const goal = args.trim();
      if (!goal) {
        ctx.ui.notify("Usage: /rex-plan <goal>", "warning");
        return;
      }
      pi.sendUserMessage(buildRexPlanPrompt(goal));
    },
  });

  // 5. /rex-iterate <task>
  pi.registerCommand("rex-iterate", {
    description: "Fork the current conversation into an interactive Rex subagent for quick fixes",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const task = args.trim();
      if (!task) {
        ctx.ui.notify("Usage: /rex-iterate <task>", "warning");
        return;
      }
      pi.sendUserMessage(buildRexIteratePrompt(task));
    },
  });
}
