import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RexSurfaceProvider } from "../rex/surface.ts";
import type { AcceptResult, AcceptSpec } from "./accept.ts";
import type { RexAgentsConfig, ThinkingLevel } from "./config.ts";
import type { SubagentLifecycle } from "./lifecycle.ts";
import type { AgentMode } from "./mode.ts";
import type { ResolvedModelPlan } from "./routing.ts";
import type { ManagedWorktreeRecord, WorktreeSpec } from "./worktree.ts";

export const REX_RESULT_MESSAGE_TYPE = "rex_agent_result";
const RUNTIME_SYMBOL = Symbol.for("pi-rex-agents:runtime");

export interface RunningSubagent {
  id: string;
  name: string;
  agent?: string;
  rexSessionId: string;
  blockId: string;
  cwd: string;
  sessionFile: string;
  sentinelFile: string;
  activityFile?: string;
  mode: AgentMode;
  closeOnDone: boolean;
  accept?: AcceptSpec;
  worktree?: ManagedWorktreeRecord;
  plan?: ResolvedModelPlan;
  lifecycle: SubagentLifecycle;
  abortController: AbortController;
}

export interface SubagentResultDetails {
  id: string;
  name: string;
  agent?: string;
  model?: string;
  thinking?: ThinkingLevel;
  outcome: "completed" | "failed" | "cancelled" | "help-request";
  durationMs: number;
  sessionFile: string;
  sessionId: string;
  blockId: string;
  keepOpen: boolean;
  summary: string;
  errorMessage?: string;
  pingMessage?: string;
  acceptResult: AcceptResult;
  worktree?: Pick<ManagedWorktreeRecord, "path" | "branch" | "baseSha" | "rexSessionId"> & {
    headSha?: string;
    commitsAhead?: number;
    cleanState: string;
  };
  cancellation?: { requestedAt: number; confirmedAt: number; termination: "confirmed" };
}

export interface SubagentLaunchInput {
  name?: string;
  task?: string;
  agent?: string;
  model?: string;
  thinking?: ThinkingLevel;
  mode?: AgentMode;
  fork?: boolean;
  cwd?: string;
  worktree?: WorktreeSpec | null;
  accept?: AcceptSpec | null;
  resumeSession?: string;
}

export interface RunnerDependencies {
  runtime: RuntimeState;
  config: RexAgentsConfig;
  surface: RexSurfaceProvider;
  childEntryPath: string;
  agentDir?: string;
  refreshConfig?: () => void;
}

export interface HeldDelivery { customType: string; content: string; details: unknown }
export interface OwnedAgentsWindow { sessionId: string; blocks: string[] }

export interface RuntimeState {
  runningSubagents: Map<string, RunningSubagent>;
  heldDeliveries: HeldDelivery[];
  agentsWindows: Map<string, OwnedAgentsWindow>;
  placementTail: Promise<void>;
  widgetInterval: ReturnType<typeof setInterval> | null;
  liveApi?: ExtensionAPI;
  liveCtx?: ExtensionContext;
  onWidgetChange?: () => void;
  sessionSwitching?: boolean;
}

export function createRuntimeState(): RuntimeState {
  return {
    runningSubagents: new Map(), heldDeliveries: [], agentsWindows: new Map(),
    placementTail: Promise.resolve(), widgetInterval: null,
  };
}

export function getSharedRuntimeState(): RuntimeState {
  const globals = globalThis as Record<symbol, RuntimeState | undefined>;
  return globals[RUNTIME_SYMBOL] ??= createRuntimeState();
}

export function getCurrentDepth(): number {
  const depth = Number.parseInt(process.env.PI_REX_AGENT_DEPTH ?? "0", 10);
  return Number.isFinite(depth) && depth >= 0 ? depth : 0;
}

export function hasActiveChildren(runtime = getSharedRuntimeState()): boolean {
  return [...runtime.runningSubagents.values()].some((run) => run.lifecycle.delivery === "pending");
}

export function shouldPreserveOnShutdown(reason: string | undefined): boolean {
  return reason === "reload" || reason === "new" || reason === "resume" || reason === "fork";
}

export function cleanupRuntimeOnShutdown(reason: string | undefined, runtime = getSharedRuntimeState()): void {
  if (runtime.widgetInterval) clearInterval(runtime.widgetInterval);
  runtime.widgetInterval = null;
  runtime.liveApi = runtime.liveCtx = runtime.onWidgetChange = undefined;
  runtime.sessionSwitching = shouldPreserveOnShutdown(reason);
  if (runtime.sessionSwitching) return;
  for (const run of runtime.runningSubagents.values()) {
    run.lifecycle.delivery = "suppressed";
    run.abortController.abort();
  }
  runtime.runningSubagents.clear();
  runtime.heldDeliveries.length = 0;
  runtime.agentsWindows.clear();
}

export function flushHeldDeliveries(runtime = getSharedRuntimeState()): void {
  runtime.sessionSwitching = false;
  if (!runtime.liveApi) return;
  for (const item of runtime.heldDeliveries.splice(0)) {
    deliverCustomMessage(runtime, item.customType, item.content, item.details);
  }
}

export function deliverCustomMessage(runtime: RuntimeState, customType: string, content: string, details: unknown): void {
  if (runtime.liveApi && !runtime.sessionSwitching) {
    try {
      const idle = runtime.liveCtx?.isIdle?.() ?? true;
      runtime.liveApi.sendMessage({ customType, content, display: true, details },
        idle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "steer" });
      return;
    } catch {
      // Keep the result for the next available parent session.
    }
  }
  runtime.heldDeliveries.push({ customType, content, details });
}

export function resolveRunTarget(runtime: RuntimeState, target: { id?: string; name?: string }): RunningSubagent {
  const id = target.id?.trim();
  const name = target.name?.trim();
  if (id) {
    const run = runtime.runningSubagents.get(id);
    if (run) return run;
    throw new Error(`No active subagent with id "${id}".`);
  }
  if (!name) throw new Error("Specify either id or name to select a running subagent.");
  const matches = [...runtime.runningSubagents.values()].filter((run) => run.name === name);
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error(`No active subagent named "${name}".`);
  throw new Error(`Multiple active subagents are named "${name}" (${matches.map((run) => run.id).join(", ")}). Target by exact id instead.`);
}
