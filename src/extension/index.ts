import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_ACCEPT_TIMEOUT_MS } from "../core/accept.ts";
import { getRexAgentsConfigPath, loadRexAgentsConfig, resolveAgentConfigDir, THINKING_LEVELS, type RexAgentsConfig } from "../core/config.ts";
import { listAgentOverview, removeWorktreeAction, stopSubagent } from "../core/control.ts";
import { launchSubagent } from "../core/launch.ts";
import { cleanupRuntimeOnShutdown, flushHeldDeliveries, getSharedRuntimeState, type RunnerDependencies, type RuntimeState } from "../core/runtime.ts";
import { RexSurfaceProvider } from "../rex/surface.ts";
import { registerRexCommands } from "./commands.ts";
import { registerRexMessageRenderers, renderRexAgentCall, renderToolTextResult } from "./renderers.ts";
import { createWidgetController } from "./widget.ts";

export const DEFAULT_CHILD_ENTRY_PATH = join(dirname(fileURLToPath(import.meta.url)), "child.ts");

export const REX_AGENTS_NAMESPACE: ToolNamespace = {
  name: "rex_agents",
  aliases: ["rex", "subagents"],
  description: "Asynchronous multi-agent orchestration inside Rex terminal multiplexer.",
  instructions: "Delegate with rex_agent. Never poll for completion. Results arrive automatically as rex_agent_result messages.",
};

const RexAgentParams = Type.Object({
  name: Type.Optional(Type.String({ description: "Short name for the Rex block and parent widget" })),
  task: Type.Optional(Type.String({ description: 'Required task for a new run; for resumeSession, required unless mode is "interactive"' })),
  agent: Type.Optional(Type.String({ description: "Role for a new run (scout, worker, reviewer, planner). Not allowed with resumeSession." })),
  model: Type.Optional(Type.String({ description: "Exact provider/model-id for a new run. Not allowed with resumeSession." })),
  thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), {
    description: "Thinking level for a new run. Not allowed with resumeSession.",
  })),
  mode: Type.Optional(Type.Union([Type.Literal("task"), Type.Literal("interactive")], {
    description: 'Child lifetime. "task" completes automatically (default). "interactive" waits for /rex-done or rex_agent_done.',
  })),
  fork: Type.Optional(Type.Boolean({
    description: "Force a full-context fork (true; skips role prompt body and requires parent transcript) or standalone session (false). Not allowed with resumeSession.",
  })),
  cwd: Type.Optional(Type.String({ description: "Working directory for a new run (or source repository for a new worktree). Resume always uses the original session directory." })),
  worktree: Type.Optional(Type.Object({
    branch: Type.String({ description: "Unique new Git branch" }),
    base: Type.Optional(Type.String({ description: "Git ref or SHA (default HEAD)" })),
  }, { description: "Create an isolated managed Git worktree with its own Rex session. Not allowed with resumeSession." })),
  accept: Type.Optional(Type.Object({
    run: Type.String({ description: "Trusted, repeatable shell command checked by the child and independently verified by the parent" }),
    timeoutMs: Type.Optional(Type.Integer({
      minimum: 1,
      maximum: MAX_ACCEPT_TIMEOUT_MS,
      description: "Verification timeout in milliseconds (default 120000)",
    })),
  })),
  resumeSession: Type.Optional(Type.String({
    description: "Previous ordinary child .jsonl path with its saved launch policy (cannot resume managed worktrees, hidden roles, or active runs)",
  })),
});

export interface RexAgentsExtensionOptions {
  childEntryPath?: string;
  surface?: RexSurfaceProvider;
  config?: RexAgentsConfig;
  agentDir?: string;
  runtime?: RuntimeState;
}

function toolResult<T>(text: string, details: T, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError } : {}) };
}

export function createRexAgentsExtension(options: RexAgentsExtensionOptions = {}) {
  return (pi: ExtensionAPI): void => {
    const agentDir = options.agentDir ?? resolveAgentConfigDir();
    const runtime = options.runtime ?? getSharedRuntimeState();
    let configFile = options.config
      ? { path: getRexAgentsConfigPath(agentDir), mtimeMs: null, error: null, config: options.config }
      : loadRexAgentsConfig({ agentDir });
    const { config } = configFile;
    const surface = options.surface ?? new RexSurfaceProvider({ state: runtime, allowOutsideRex: config.rex.allowOutsideRex });
    const widget = createWidgetController({ runtime, config });
    const adopt = (next: RexAgentsConfig) => {
      Object.assign(config, next);
      surface.allowOutsideRex = config.rex.allowOutsideRex;
      widget.updateWidget();
    };
    const refreshConfig = () => {
      if (options.config) return;
      try {
        const mtimeMs = statSync(configFile.path, { throwIfNoEntry: false })?.mtimeMs ?? null;
        if (mtimeMs === configFile.mtimeMs) return;
        const next = loadRexAgentsConfig({ agentDir });
        if (!next.error) adopt(next.config);
        configFile = { ...next, config };
      } catch (error) {
        configFile = { ...configFile, error: `Cannot read ${configFile.path}: ${String(error)}` };
      }
    };
    const deps: RunnerDependencies = {
      runtime, config, surface, agentDir, refreshConfig,
      childEntryPath: options.childEntryPath ?? DEFAULT_CHILD_ENTRY_PATH,
    };
    registerRexMessageRenderers(pi);

    pi.registerTool({
      name: "rex_agent",
      label: "Rex Agent",
      namespace: REX_AGENTS_NAMESPACE,
      description: "Start or resume an asynchronous Pi subagent inside Rex. New runs can use an isolated managed Git worktree. Results arrive automatically.",
      promptSnippet: "Launch or resume an async Rex subagent and receive its result automatically.",
      parameters: RexAgentParams,
      renderCall: renderRexAgentCall,
      renderResult: renderToolTextResult,
      async execute(_id, params, signal, _onUpdate, ctx) {
        const run = await launchSubagent(deps, ctx, pi, { ...params, caller: "model" }, signal);
        const verb = params.resumeSession?.trim() ? "Resumed" : "Started";
        const label = run.agent && run.agent !== run.name ? `${run.name} (${run.agent})` : run.name;
        const lines = [
          `${verb} ${label} · ${run.mode} · id=${run.id}`,
          ...(run.mode === "interactive" ? ["Waiting for user input in the child pane (finish there with /rex-done)."] : []),
          run.model ? `model=${run.model} [${run.thinking}]` : "model=from session",
          `rexSession=${run.rexSessionId} block=${run.blockId}`,
          `sessionFile=${run.sessionFile}`,
        ];
        if (run.acceptCommand) lines.push(`accept=${run.acceptCommand}`);
        if (run.worktreePath) lines.push(`worktree=${run.worktreePath} (branch=${run.worktreeBranch})`);
        return toolResult(lines.join("\n"), run);
      },
    });

    pi.registerTool({
      name: "rex_agent_list",
      label: "Rex Agent List",
      namespace: REX_AGENTS_NAMESPACE,
      description: "List visible roles, active runs, and managed worktrees.",
      parameters: Type.Object({}),
      renderResult: renderToolTextResult,
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const { text, ...details } = await listAgentOverview({ deps, cwd: ctx.cwd, agentDir });
        return toolResult(text, details);
      },
    });

    pi.registerTool({
      name: "rex_agent_stop",
      label: "Rex Agent Stop",
      namespace: REX_AGENTS_NAMESPACE,
      description: 'Send an Escape interrupt for the current turn with scope "turn", or cancel the run with scope "run".',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Exact run ID" })),
        name: Type.Optional(Type.String({ description: "Unambiguous display name" })),
        scope: Type.Union([Type.Literal("turn"), Type.Literal("run")]),
      }),
      renderResult: renderToolTextResult,
      async execute(_id, params) {
        const res = await stopSubagent(deps, params);
        const who = `"${res.name}" (${res.id})`;
        if (res.status === "interrupt-requested") {
          return toolResult(`Sent interrupt request (Escape) to ${who}. Session stays open.`, res);
        }
        if (res.status === "stopped") return toolResult(`Stopped ${who}.`, res);
        return toolResult(res.error ?? `Stop ${res.status} for ${who}.`, res, true);
      },
    });

    pi.registerTool({
      name: "rex_worktree_remove",
      label: "Rex Worktree Remove",
      namespace: REX_AGENTS_NAMESPACE,
      executionMode: "sequential",
      description: "Safely remove a managed, inactive worktree and close its Rex session.",
      parameters: Type.Object({
        target: Type.String({ description: "Exact branch, path, worktree ID, or Rex session ID" }),
        preserve: Type.Optional(Type.Boolean({ description: "Commit dirty changes as WIP before removal" })),
      }),
      renderResult: renderToolTextResult,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const { removed, text, outcome } = await removeWorktreeAction({ deps, ...params, parentCwd: ctx.cwd, agentDir });
        return toolResult(text, outcome, !removed);
      },
    });

    registerRexCommands({
      pi, deps, agentDir, refreshConfig, configFile: () => configFile,
      onConfigUpdated(next) {
        adopt(next);
        const mtimeMs = statSync(configFile.path, { throwIfNoEntry: false })?.mtimeMs ?? null;
        configFile = { ...configFile, mtimeMs, error: null };
      },
    });

    pi.on("session_start", (_event, ctx) => {
      runtime.liveApi = pi;
      runtime.liveCtx = ctx;
      runtime.onWidgetChange = () => widget.updateWidget();
      const sessionId = ctx.sessionManager?.getSessionId?.();
      flushHeldDeliveries(runtime, sessionId);
      widget.updateWidget(ctx);
      const notices = [configFile.error, ...config.warnings].filter(Boolean);
      if (notices.length) ctx.ui?.notify(notices.join("\n"), "warning");
    });
    pi.on("session_shutdown", (event) => cleanupRuntimeOnShutdown(event.reason, runtime));
  };
}

export default createRexAgentsExtension();
