import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { discoverVisibleAgents } from "../core/catalog.ts";
import {
  getRexAgentsConfigPath,
  loadRexAgentsConfig,
  resolveAgentConfigDir,
  writeTaskModelsConfig,
  type LoadedRexConfig,
  type RexAgentsConfig,
  type TaskCategory,
} from "../core/config.ts";
import { projectLifecycle } from "../core/lifecycle.ts";
import { THINKING_LEVELS } from "../core/routing.ts";
import {
  cleanupRuntimeOnShutdown,
  flushHeldDeliveries,
  getOrCreateRuntimeState,
  launchSubagent,
  resumeSubagent,
  sendToPersistentSpecialist,
  stopSubagent,
  type AgentStopResult,
  type RunnerDependencies,
} from "../core/runner.ts";
import { inspectWorktree, readWorktreeRegistry, removeManagedWorktree } from "../core/worktree.ts";
import { RexOscStatusTracker, attachRexOscStatusBridges } from "../rex/osc-status.ts";
import { RexSurfaceProvider } from "../rex/surface.ts";
import { registerRexCommands } from "./commands.ts";
import { registerRexMessageRenderers, renderRexAgentCall, renderToolTextResult } from "./renderers.ts";
import { createWidgetController, formatShortDuration } from "./widget.ts";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CHILD_ENTRY_PATH = join(EXTENSION_DIR, "child.ts");
export const DEFAULT_CONFIG_EXAMPLE_PATH = join(EXTENSION_DIR, "..", "..", "config.json.example");

export const REX_AGENTS_NAMESPACE: ToolNamespace = {
  name: "rex_agents",
  aliases: ["rex", "subagents"],
  description: "Asynchronous multi-agent orchestration inside Rex terminal multiplexer.",
  instructions:
    "Delegate investigation, coding, and review asynchronously with rex_agent. Never poll in a loop; completions arrive automatically as rex_agent_result messages.",
};

const ThinkingSchema = Type.Union(
  THINKING_LEVELS.map((level) => Type.Literal(level)),
  {
    description:
      "Pi thinking level (off, minimal, low, medium, high, xhigh, max). Omit to inherit role/task/parent defaults.",
  },
);

const RexAgentParams = Type.Object({
  name: Type.String({ description: "Short display name for widget and Rex block label" }),
  task: Type.String({ description: "Task prompt for the subagent" }),
  agent: Type.Optional(
    Type.String({
      description:
        "Named role definition (e.g. scout, worker, reviewer, planner) from .pi/agents, ~/.pi/agent/agents, or bundled roles.",
    }),
  ),
  systemPrompt: Type.Optional(
    Type.String({ description: "Role/system-prompt text for bare spawns (dropped when fork=true)." }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Exact provider/model-id, comma-separated fallback list, or task:<category> (coding, review, recon, qa, architecture, docs).",
    }),
  ),
  thinking: Type.Optional(ThinkingSchema),
  skills: Type.Optional(Type.String({ description: "Comma-separated skill names" })),
  tools: Type.Optional(Type.String({ description: "Comma-separated Pi tool allowlist" })),
  cwd: Type.Optional(
    Type.String({
      description: "Working directory (or source Git repository when worktree is provided).",
    }),
  ),
  fork: Type.Optional(
    Type.Boolean({ description: "Force full-context fork (true) or standalone (false)." }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("task"), Type.Literal("interactive"), Type.Literal("specialist")], {
      description:
        'Child lifetime. "task" exits and returns the result (default). "interactive" stays open until /rex-done. "specialist" stays open for rex_agent_send.',
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description: 'Deprecated. Use mode "interactive". When mode is omitted, true keeps the child open.',
    }),
  ),
  persistent: Type.Optional(
    Type.Boolean({
      description: 'Deprecated. Use mode "specialist" to keep the child open for rex_agent_send.',
    }),
  ),
  notify: Type.Optional(
    Type.Boolean({ description: "When persistent=true, allow rex_agent_notify updates between tasks." }),
  ),
  closeOnDone: Type.Optional(
    Type.Boolean({ description: "Override behavior.closeOnDone for this launch (false leaves pane open)." }),
  ),
  worktree: Type.Optional(
    Type.Union([
      Type.Object({
        branch: Type.String({ description: "New unique Git branch name for isolated worktree" }),
        base: Type.Optional(Type.String({ description: "Base Git ref or commit SHA (defaults to HEAD)" })),
      }),
      Type.Null(),
    ]),
  ),
  accept: Type.Optional(
    Type.Union([
      Type.Object({
        run: Type.String({ description: "Shell command verified by child and independently re-run by parent" }),
        timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default 120000)" })),
      }),
      Type.Null(),
    ]),
  ),
  resumeSessionId: Type.Optional(
    Type.String({ description: "Claude session ID to resume when agent uses cli: claude." }),
  ),
});

const TargetParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Exact subagent run ID" })),
  name: Type.Optional(Type.String({ description: "Exact unambiguous subagent display name" })),
});

const StopParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Exact subagent run ID" })),
  name: Type.Optional(Type.String({ description: "Exact unambiguous subagent display name" })),
  scope: Type.Optional(
    Type.Union([Type.Literal("turn"), Type.Literal("run")], {
      description:
        '"turn" interrupts the current turn and leaves the session open. "run" stops the child. The run type chooses a specialist shutdown or an ordinary cancel. Omitting scope is deprecated and stops the run.',
    }),
  ),
});

const INTERRUPT_DEPRECATION = 'rex_agent_interrupt is deprecated. Use rex_agent_stop({ scope: "turn" }).';
const CANCEL_DEPRECATION = 'rex_agent_cancel is deprecated. Use rex_agent_stop({ scope: "run" }).';
const STOP_DEPRECATION = 'rex_agent_stop without scope is deprecated. Pass scope "turn" or "run".';

function formatStopResult(res: AgentStopResult): string {
  if (res.scope === "turn") {
    return `Interrupted the turn for "${res.name}" (${res.id}). Session stays open.`;
  }
  if (res.status === "stopped") return `Stopped "${res.name}" (${res.id}).`;
  const detail = res.error ? `: ${res.error}` : ".";
  return `Stop ${res.status} for "${res.name}" (${res.id})${detail}`;
}

const SendParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Target persistent specialist ID" })),
  name: Type.Optional(Type.String({ description: "Target persistent specialist name" })),
  message: Type.String({ description: "Next task prompt to deliver to the idle specialist" }),
});

const ResumeParams = Type.Object({
  sessionPath: Type.String({ description: "Path to the previous Pi child .jsonl session file" }),
  name: Type.Optional(Type.String({ description: "Display name for resumed Rex pane (default Resume)" })),
  message: Type.Optional(Type.String({ description: "Follow-up prompt to send on resume" })),
  autoExit: Type.Optional(
    Type.Boolean({ description: "Whether resumed child auto-exits after settling (default true)" }),
  ),
});

const WorktreeRemoveParams = Type.Object({
  target: Type.String({ description: "Exact worktree branch, path, id, or Rex session ID" }),
  preserve: Type.Optional(
    Type.Boolean({ description: "Commit dirty changes as a WIP commit before removing the worktree" }),
  ),
});

const TasksMapSchema = Type.Object({
  coding: Type.Optional(Type.Array(Type.String())),
  review: Type.Optional(Type.Array(Type.String())),
  recon: Type.Optional(Type.Array(Type.String())),
  qa: Type.Optional(Type.Array(Type.String())),
  architecture: Type.Optional(Type.Array(Type.String())),
  docs: Type.Optional(Type.Array(Type.String())),
});

const ThinkingMapSchema = Type.Object({
  coding: Type.Optional(ThinkingSchema),
  review: Type.Optional(ThinkingSchema),
  recon: Type.Optional(ThinkingSchema),
  qa: Type.Optional(ThinkingSchema),
  architecture: Type.Optional(ThinkingSchema),
  docs: Type.Optional(ThinkingSchema),
});

const WriteModelsParams = Type.Object({
  tasks: TasksMapSchema,
  tasksThinking: Type.Optional(ThinkingMapSchema),
  note: Type.Optional(Type.String({ description: "Short rationale shown in user confirmation prompt" })),
});

export interface RexAgentsExtensionOptions {
  childEntryPath?: string;
  configExamplePath?: string;
  surface?: RexSurfaceProvider;
  config?: RexAgentsConfig;
  agentDir?: string;
}

export function createRexAgentsExtension(options: RexAgentsExtensionOptions = {}) {
  let writeApprovalInFlight = false;

  return function rexAgentsExtension(pi: ExtensionAPI): void {
    const agentDir = options.agentDir ?? resolveAgentConfigDir();
    const examplePath = options.configExamplePath ?? DEFAULT_CONFIG_EXAMPLE_PATH;
    const loaded = options.config
      ? {
          path: getRexAgentsConfigPath(agentDir),
          mtimeMs: null,
          error: null,
          config: options.config,
        }
      : loadRexAgentsConfig({ agentDir, examplePath });
    const config = loaded.config;
    let configFile: LoadedRexConfig = { ...loaded, config };
    const watchFile = options.config === undefined;

    const surface =
      options.surface ??
      new RexSurfaceProvider({
        allowOutsideRex: config.rex.allowOutsideRex,
        resumeWorktrees: config.rex.resumeWorktrees,
      });

    const adopt = (next: RexAgentsConfig): void => {
      Object.assign(config, next);
      surface.allowOutsideRex = config.rex.allowOutsideRex;
      surface.resumeWorktrees = config.rex.resumeWorktrees;
    };

    const applyConfig = (next: RexAgentsConfig): void => {
      adopt(next);
      let mtimeMs: number | null = null;
      try {
        mtimeMs = statSync(configFile.path).mtimeMs;
      } catch {
        mtimeMs = null;
      }
      configFile = { path: configFile.path, mtimeMs, error: null, config };
    };

    const refreshConfig = (): void => {
      if (!watchFile) return;
      let mtimeMs: number | null;
      try {
        mtimeMs = statSync(configFile.path).mtimeMs;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          mtimeMs = null;
        } else {
          const message = error instanceof Error ? error.message : String(error);
          configFile = { ...configFile, error: `Cannot read ${configFile.path}: ${message}` };
          return;
        }
      }
      if (mtimeMs === configFile.mtimeMs) return;
      const next = loadRexAgentsConfig({ agentDir, examplePath });
      if (next.error) {
        configFile = { ...configFile, mtimeMs: next.mtimeMs, error: next.error };
        return;
      }
      adopt(next.config);
      configFile = { ...next, config };
    };

    const runtime = getOrCreateRuntimeState();
    const oscTracker = new RexOscStatusTracker({
      enabled: config.rex.oscStatus,
    });
    runtime.config = config;
    runtime.surface = surface;
    runtime.oscTracker = oscTracker;

    const widget = createWidgetController({ runtime, config });
    runtime.onWidgetChange = () => widget.updateWidget();

    const deps: RunnerDependencies = {
      runtime,
      config,
      surface,
      childEntryPath: options.childEntryPath ?? DEFAULT_CHILD_ENTRY_PATH,
      agentDir,
      refreshConfig,
    };

    attachRexOscStatusBridges(pi, oscTracker);
    registerRexMessageRenderers(pi);

    const rosterGuideline = config.guidelines.launchRoster
      ? "When launching a coordinated group of Rex subagents, print a concise Markdown roster table (| name | role | model | worktree |)."
      : undefined;

    // 1. rex_agent
    pi.registerTool({
      name: "rex_agent",
      label: "Rex Agent",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        "Launch an asynchronous subagent in a dedicated Rex pane (grouped Agents tab by default) or isolated Git worktree Rex session. Returns immediately; results arrive automatically.",
      promptSnippet: "Launch an async subagent inside Rex (returns immediately, result steers back when finished).",
      promptGuidelines: [
        "Use rex_agent for parallel research, implementation, or review instead of blocking in one turn.",
        "Do not poll after calling rex_agent; completions arrive automatically as rex_agent_result messages.",
        ...(rosterGuideline ? [rosterGuideline] : []),
      ],
      parameters: RexAgentParams,
      renderCall: (args, theme) => renderRexAgentCall(args, theme),
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_toolCallId, params: Static<typeof RexAgentParams>, _signal, _onUpdate, ctx) {
        const res = await launchSubagent(deps, ctx, pi, params);
        const lines = [
          `Started Rex subagent "${res.name}" (id=${res.id})`,
          `model=${res.model} [${res.thinking}]`,
          `rexSession=${res.rexSessionId ?? "unknown"} block=${res.blockId ?? "unknown"}`,
          `sessionFile=${res.sessionFile}`,
        ];
        if (res.worktreePath) {
          lines.push(`worktree=${res.worktreePath} (branch=${res.worktreeBranch})`);
        }
        if (res.deprecation) lines.push(res.deprecation);
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: res,
        };
      },
    });

    // 2. rex_agent_list
    pi.registerTool({
      name: "rex_agent_list",
      label: "Rex Agent List",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        "List available subagent role definitions, active/idle runs (including persistent specialists), and Rex supervision state.",
      promptSnippet: "List available Rex subagent roles, active runs, and live persistent specialists.",
      parameters: Type.Object({}),
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const roles = discoverVisibleAgents({ cwd: ctx.cwd, agentDir });
        const roleLines =
          roles.length === 0
            ? ["(none)"]
            : roles.map(
                (r) =>
                  `- ${r.name} [${r.source}]${r.cli ? ` cli=${r.cli}` : ""}${r.model ? ` model=${r.model}` : ""}: ${r.description ?? ""}`,
              );

        const active = [...runtime.runningSubagents.values()];
        const activeLines =
          active.length === 0
            ? ["(none)"]
            : active.map((r) => {
                const proj = projectLifecycle(r.lifecycle);
                const extra = r.persistent
                  ? `persistent(${r.persistentState?.status ?? "?"}, completed=${r.persistentState?.completedTasks ?? 0})`
                  : "ordinary";
                return `- ${r.id} "${r.name}" [${proj.label} ${formatShortDuration(proj.elapsedMs)}] ${extra} block=${r.blockId}`;
              });

        const rexAvail = await surface.isAvailable();
        const text = [
          `Rex supervision: ${rexAvail ? "available" : `unavailable (${surface.setupHint()})`} | mode=${config.panes.mode}`,
          "",
          "Roles:",
          ...roleLines,
          "",
          "Active runs & persistent specialists:",
          ...activeLines,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          details: { rexAvailable: rexAvail, roles, activeCount: active.length },
        };
      },
    });

    // 3. rex_agent_interrupt
    pi.registerTool({
      name: "rex_agent_interrupt",
      label: "Rex Agent Interrupt",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        'Deprecated. Use rex_agent_stop({ scope: "turn" }). Sends Escape to interrupt the current turn without closing the pane.',
      parameters: TargetParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof TargetParams>) {
        const res = await stopSubagent(deps, { ...params, scope: "turn" });
        return {
          content: [
            {
              type: "text",
              text: `Sent Escape interrupt to "${res.name}" (${res.id}). Session stays open.\n${INTERRUPT_DEPRECATION}`,
            },
          ],
          details: res,
        };
      },
    });

    // 4. rex_agent_cancel
    pi.registerTool({
      name: "rex_agent_cancel",
      label: "Rex Agent Cancel",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        'Deprecated. Use rex_agent_stop({ scope: "run" }). Stops the child. A specialist shuts down gracefully. Any other run is cancelled.',
      parameters: TargetParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof TargetParams>) {
        const res = await stopSubagent(deps, { ...params, scope: "run" });
        const status = res.status === "stopped" ? "confirmed" : res.status;
        return {
          content: [
            {
              type: "text",
              text: `Cancel ${status} for "${res.name || params.name || params.id}" (${res.id || "n/a"})${res.error ? `: ${res.error}` : "."}\n${CANCEL_DEPRECATION}`,
            },
          ],
          details: res,
        };
      },
    });

    // 5. rex_agent_resume
    pi.registerTool({
      name: "rex_agent_resume",
      label: "Rex Agent Resume",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        "Resume a previous Pi child session by its .jsonl path in a new Rex block, restoring its saved launch tool policy.",
      parameters: ResumeParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof ResumeParams>, _signal, _onUpdate, ctx) {
        const res = await resumeSubagent(deps, ctx, pi, params);
        return {
          content: [
            {
              type: "text",
              text: `Resumed session "${res.name}" (id=${res.id}) in block ${res.blockId} (${res.sessionFile}).`,
            },
          ],
          details: res,
        };
      },
    });

    // 6. rex_agent_send
    pi.registerTool({
      name: "rex_agent_send",
      label: "Rex Agent Send",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        "Deliver the next sequential task to an idle persistent Rex specialist (rejects with rejected-busy while working).",
      parameters: SendParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof SendParams>) {
        const res = await sendToPersistentSpecialist(deps, params);
        return {
          content: [
            {
              type: "text",
              text:
                res.status === "sent"
                  ? `Sent task ${res.taskId} to persistent specialist "${res.name}" (${res.id}).`
                  : `Rejected (${res.status}): ${res.reason}`,
            },
          ],
          details: res,
          isError: res.status !== "sent",
        };
      },
    });

    // 7. rex_agent_stop
    pi.registerTool({
      name: "rex_agent_stop",
      label: "Rex Agent Stop",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        'Interrupt the current turn with scope "turn", or stop the child with scope "run". A specialist run shuts down through its inbox. Any other run is cancelled. Omitting scope is deprecated and stops the run.',
      parameters: StopParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof StopParams>) {
        const scope = params.scope === "turn" || params.scope === "run" ? params.scope : undefined;
        const res = await stopSubagent(deps, {
          id: params.id,
          name: params.name,
          scope: scope ?? "run",
        });
        const text = formatStopResult(res);
        return {
          content: [{ type: "text", text: scope ? text : `${text}\n${STOP_DEPRECATION}` }],
          details: res,
          isError: res.status !== "interrupted" && res.status !== "stopped",
        };
      },
    });

    // 8. rex_worktree_list
    pi.registerTool({
      name: "rex_worktree_list",
      label: "Rex Worktree List",
      namespace: REX_AGENTS_NAMESPACE,
      description: "Inspect managed Git worktrees, their associated Rex sessions, and Git status.",
      parameters: Type.Object({}),
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute() {
        const records = readWorktreeRegistry(agentDir).filter((r) => r.status !== "removed");
        if (records.length === 0) {
          return { content: [{ type: "text", text: "No managed Rex worktrees found." }], details: { worktrees: [] } };
        }
        const inspected = await Promise.all(records.map((rec) => inspectWorktree(rec)));
        const lines = inspected.map(
          (i) =>
            `- ${i.record.branch} (${i.record.status}, ${i.cleanState}, +${i.commitsAhead ?? "?"} commits) | rex=${i.record.rexSessionId ?? "none"} | ${i.record.path}${i.error ? ` [err: ${i.error}]` : ""}`,
        );
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { worktrees: inspected },
        };
      },
    });

    // 9. rex_worktree_remove
    pi.registerTool({
      name: "rex_worktree_remove",
      label: "Rex Worktree Remove",
      namespace: REX_AGENTS_NAMESPACE,
      description:
        "Safely remove one managed Git worktree (and close its Rex session) after verifying ownership, inactivity, and clean state.",
      parameters: WorktreeRemoveParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof WorktreeRemoveParams>, _signal, _onUpdate, ctx) {
        const activePaths = new Set(
          [...runtime.runningSubagents.values()].filter((r) => r.worktree).map((r) => r.worktree!.path),
        );
        const outcome = await removeManagedWorktree({
          target: params.target,
          parentCwd: ctx.cwd,
          activeWorktreePaths: activePaths,
          preserve: params.preserve,
          killRexSession: (sid) => surface.killSession(sid),
          agentDir,
        });
        if (!outcome.removed) {
          return {
            content: [{ type: "text", text: outcome.error ?? "Worktree removal refused." }],
            details: outcome,
            isError: true,
          };
        }
        const extra = outcome.wipCommitSha ? ` (WIP commit ${outcome.wipCommitSha})` : "";
        const warns = outcome.warnings.length > 0 ? `\nWarnings: ${outcome.warnings.join("; ")}` : "";
        return {
          content: [{ type: "text", text: `Removed worktree ${outcome.record?.branch}${extra}.${warns}` }],
          details: outcome,
        };
      },
    });

    // 10. rex_agent_write_models (inactive until /rex-init "Let the model draft")
    pi.registerTool({
      name: "rex_agent_write_models",
      label: "Rex Agent Write Models",
      namespace: REX_AGENTS_NAMESPACE,
      defaultActive: false,
      description:
        "Validate and atomically update models.tasks and models.tasksThinking in ~/.pi/agent/rex-agents/config.json after user confirmation.",
      parameters: WriteModelsParams,
      renderResult: (res, opts, theme) => renderToolTextResult(res, opts, theme),
      async execute(_id, params: Static<typeof WriteModelsParams>, _signal, _onUpdate, ctx) {
        if (!ctx.hasUI || ctx.mode !== "tui") {
          return {
            content: [{ type: "text", text: "Refused: rex_agent_write_models requires an interactive TUI parent session for user approval." }],
            details: undefined,
            isError: true,
          };
        }
        if (writeApprovalInFlight) {
          return {
            content: [{ type: "text", text: "Refused: another model configuration approval prompt is already open." }],
            details: undefined,
            isError: true,
          };
        }
        writeApprovalInFlight = true;
        try {
          const preview = [
            `Update rex-agents task model preferences${params.note ? ` (${params.note})` : ""}:`,
            ...Object.entries(params.tasks).map(
              ([cat, list]) =>
                `  ${cat}: ${(list ?? []).join(", ")} (thinking: ${params.tasksThinking?.[cat as TaskCategory] ?? "unchanged"})`,
            ),
          ].join("\n");
          const choice = await ctx.ui.select(
            preview,
            ["Cancel (keep unchanged)", "Approve & Write rex-agents/config.json"],
            { timeout: 60_000, blockedKind: "permission" },
          );
          if (choice !== "Approve & Write rex-agents/config.json") {
            return {
              content: [{ type: "text", text: "Declined or timed out; config.json was not modified." }],
              details: { written: false },
            };
          }
          const saved = writeTaskModelsConfig({
            agentDir,
            examplePath,
            tasks: params.tasks,
            tasksThinking: params.tasksThinking,
            tasksMeta: {
              generatedAt: new Date().toISOString(),
              method: "tool-approved",
            },
          });
          applyConfig(saved.config);
          return {
            content: [{ type: "text", text: `Updated task model preferences in ${saved.path}.` }],
            details: { written: true, path: saved.path, tasks: saved.config.models.tasks },
          };
        } finally {
          writeApprovalInFlight = false;
        }
      },
    });

    registerRexCommands({
      pi,
      deps,
      config,
      examplePath,
      agentDir,
      refreshConfig,
      configFile: () => configFile,
      onConfigUpdated: applyConfig,
    });

    pi.on("session_start", (_event, ctx) => {
      runtime.liveApi = pi;
      runtime.liveCtx = ctx;
      flushHeldDeliveries(runtime);
      widget.startRefresh(ctx);
      widget.updateWidget(ctx);
      const lines: string[] = [];
      if (configFile.error) lines.push(configFile.error);
      lines.push(...config.warnings);
      if (lines.length > 0 && ctx.ui) ctx.ui.notify(lines.join("\n"), "warning");
    });

    pi.on("session_shutdown", (event) => {
      widget.stopRefresh();
      cleanupRuntimeOnShutdown(event.reason, runtime);
    });
  };
}

const defaultExtension = createRexAgentsExtension();
export default defaultExtension;
export { existsSync };
