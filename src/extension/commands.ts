import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discoverVisibleAgents, loadAgentDefinition } from "../core/catalog.ts";
import {
  TASK_CATEGORIES,
  getRexAgentsConfigPath,
  readHerdrImportableConfig,
  writeTaskModelsConfig,
  type LoadedRexConfig,
  type RexAgentsConfig,
  type TaskCategory,
  type ThinkingLevel,
} from "../core/config.ts";
import { getModelFamily } from "../core/routing.ts";
import { launchSubagent, type RunnerDependencies } from "../core/runner.ts";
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
        ctx.ui.notify(
          `Failed to start "${roleName}": ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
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
        ctx.ui.notify(
          `Failed to launch worktree "${branch}": ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  // 3. /rex-init [preferences] | --import-herdr | --resume-rules
  pi.registerCommand("rex-init", {
    description: "Initialize ~/.pi/agent/rex-agents/config.json (--import-herdr, --resume-rules, or draft from live model registry)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (trimmed === "--resume-rules") {
        const lua = formatRexResumeTrustLua(agentDir);
        ctx.ui.notify(`Add these OSC 7577 trust rules to ~/.config/rex/init.lua:\n\n${lua}`, "info");
        return;
      }

      const targetPath = getRexAgentsConfigPath(agentDir);

      if (trimmed.includes("--import-herdr")) {
        const imported = readHerdrImportableConfig(agentDir);
        if (!imported) {
          ctx.ui.notify("No existing ~/.pi/agent/herdr-agents/config.json found to import.", "warning");
          return;
        }
        const previewLines = [
          `Import settings from ${imported.sourcePath} → ${targetPath}:`,
          ...Object.entries(imported.models.tasks ?? {}).map(
            ([cat, models]) =>
              `  ${cat}: ${(models ?? []).join(", ")} (thinking: ${imported.models.tasksThinking?.[cat as TaskCategory] ?? "default"})`,
          ),
        ];
        if (!ctx.hasUI) {
          ctx.ui.notify("Refusing config write without interactive UI approval.", "error");
          return;
        }
        const choice = await ctx.ui.select(
          previewLines.join("\n"),
          ["Cancel (keep unchanged)", "Approve & Write rex-agents/config.json"],
          { timeout: 60_000, blockedKind: "permission" },
        );
        if (choice !== "Approve & Write rex-agents/config.json") {
          ctx.ui.notify("Import cancelled; no config file written.", "info");
          return;
        }

        const saved = writeTaskModelsConfig({
          agentDir,
          examplePath,
          tasks: imported.models.tasks ?? {},
          tasksThinking: imported.models.tasksThinking,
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
        ctx.ui.notify(`Saved imported configuration to ${saved.path}.`, "info");
        return;
      }

      // Activate rex_agent_write_models tool for this session if user wants the LLM to help draft,
      // or draft deterministic defaults directly from available models.
      const currentActive = pi.getActiveTools();
      if (!currentActive.includes("rex_agent_write_models")) {
        pi.setActiveTools([...currentActive, "rex_agent_write_models"]);
      }

      const available = ctx.modelRegistry?.getAvailable?.() ?? [];
      if (available.length === 0) {
        ctx.ui.notify(
          `No authenticated models found in registry. Configure ${targetPath} manually or authenticate a provider first.`,
          "warning",
        );
        return;
      }

      const ranked = available.map((m) => `${m.provider}/${m.id}`);
      const tasks: Partial<Record<TaskCategory, string[]>> = {};
      const tasksThinking: Partial<Record<TaskCategory, ThinkingLevel>> = {};
      const preferHigh = ranked.filter((id) => /opus|astra|sol|pro|sonnet|gpt-6\.2|grok-4/i.test(id));
      const preferFast = ranked.filter((id) => /flash|haiku|luna|mini|fast/i.test(id));
      const primary = preferHigh[0] ?? ranked[0];
      const secondary = ranked.find((id) => getModelFamily(id) !== getModelFamily(primary)) ?? ranked[1] ?? primary;
      const fast = preferFast[0] ?? ranked[ranked.length - 1] ?? primary;

      for (const cat of TASK_CATEGORIES) {
        if (cat === "recon" || cat === "qa" || cat === "docs") {
          tasks[cat] = [fast];
          tasksThinking[cat] = "low";
        } else if (cat === "review") {
          tasks[cat] = secondary !== primary ? [secondary, primary] : [primary];
          tasksThinking[cat] = "high";
        } else {
          tasks[cat] = secondary !== primary ? [primary, secondary] : [primary];
          tasksThinking[cat] = cat === "architecture" ? "high" : "medium";
        }
      }

      const herdrExists = existsSync(`${agentDir}/herdr-agents/config.json`);
      const preview = [
        `Draft task model preferences → ${targetPath}${trimmed ? ` (note: ${trimmed})` : ""}:`,
        ...TASK_CATEGORIES.map((cat) => `  ${cat}: ${(tasks[cat] ?? []).join(", ")} [${tasksThinking[cat]}]`),
        ...(herdrExists ? ["\nTip: run `/rex-init --import-herdr` to import your existing herdr-agents config instead."] : []),
      ].join("\n");

      const choice = await ctx.ui.select(
        preview,
        ["Cancel (keep unchanged)", "Approve & Write rex-agents/config.json"],
        { timeout: 60_000, blockedKind: "permission" },
      );
      if (choice !== "Approve & Write rex-agents/config.json") {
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
          method: "registry-draft",
        },
      });
      onConfigUpdated(saved.config);
      ctx.ui.notify(`Saved task routing config to ${saved.path}.`, "info");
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
