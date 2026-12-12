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

export type DeliveryOutcome = "sent" | "held" | "suppressed";

export interface RunningSubagent {
  id: string;
  name: string;
  agent?: string;
  parentSessionId?: string;
  rexSessionId: string;
  blockId: string;
  cwd: string;
  sessionFile: string;
  sessionLockToken?: string;
  exitSidecarFile: string;
  sentinelFile: string;
  activityFile?: string;
  initialSessionBytes?: number;
  mode: AgentMode;
  closeOnDone: boolean;
  accept?: AcceptSpec;
  worktree?: ManagedWorktreeRecord;
  plan?: ResolvedModelPlan;
  lifecycle: SubagentLifecycle;
  abortController: AbortController;
  acceptAbortController?: AbortController;
  acceptDonePromise?: Promise<void>;
  stopFailureError?: string;
  monitorPromise?: Promise<void>;
  wakeMonitor?: () => void;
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
  worktree?: WorktreeSpec;
  accept?: AcceptSpec;
  resumeSession?: string;
  caller?: "model" | "user";
}

export interface RunnerDependencies {
  runtime: RuntimeState;
  config: RexAgentsConfig;
  surface: RexSurfaceProvider;
  childEntryPath: string;
  agentDir?: string;
  refreshConfig?: () => void;
}

export interface HeldDelivery {
  customType: string;
  content: string;
  details: unknown;
  targetSessionId?: string;
}

export interface OwnedAgentsWindow {
  sessionId: string;
  blocks: string[];
}

export interface RuntimeState {
  runningSubagents: Map<string, RunningSubagent>;
  pendingSessionPaths: Set<string>;
  heldDeliveries: HeldDelivery[];
  agentsWindows: Map<string, OwnedAgentsWindow>;
  placementTail: Promise<void>;
  widgetInterval: ReturnType<typeof setInterval> | null;
  sessionEpoch: number;
  liveApi?: ExtensionAPI;
  liveCtx?: ExtensionContext;
  liveSessionId?: string;
  onWidgetChange?: () => void;
  sessionSwitching?: boolean;
}

export function createRuntimeState(): RuntimeState {
  return {
    runningSubagents: new Map(),
    pendingSessionPaths: new Set(),
    heldDeliveries: [],
    agentsWindows: new Map(),
    placementTail: Promise.resolve(),
    widgetInterval: null,
    sessionEpoch: 0,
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
  return [...runtime.runningSubagents.values()].some((run) => !run.lifecycle.terminalOutcome);
}

export function shouldPreserveOnShutdown(reason: string | undefined): boolean {
  return reason === "reload";
}

export function matchesTargetSession(liveSessionId: string | undefined, targetSessionId: string | undefined): boolean {
  if (targetSessionId === undefined) return liveSessionId === undefined;
  return liveSessionId === targetSessionId;
}

const SHUTDOWN_ACCEPT_WAIT_MS = 2_000;

export function cleanupRuntimeOnShutdown(reason: string | undefined, runtime = getSharedRuntimeState()): Promise<void> {
  if (runtime.widgetInterval) clearInterval(runtime.widgetInterval);
  runtime.widgetInterval = null;
  runtime.liveApi = runtime.liveCtx = runtime.onWidgetChange = undefined;
  runtime.sessionSwitching = shouldPreserveOnShutdown(reason);
  if (runtime.sessionSwitching) return Promise.resolve();
  runtime.sessionEpoch += 1;
  runtime.liveSessionId = undefined;
  const acceptWaits: Promise<void>[] = [];
  for (const run of runtime.runningSubagents.values()) {
    run.lifecycle.delivery = "suppressed";
    if (run.acceptDonePromise) acceptWaits.push(run.acceptDonePromise);
    run.acceptAbortController?.abort();
    run.abortController.abort();
  }
  runtime.runningSubagents.clear();
  runtime.heldDeliveries.length = 0;
  runtime.agentsWindows.clear();
  if (acceptWaits.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SHUTDOWN_ACCEPT_WAIT_MS);
    timer.unref?.();
    Promise.allSettled(acceptWaits).finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function flushHeldDeliveries(runtime = getSharedRuntimeState(), currentSessionId?: string): void {
  if (currentSessionId !== undefined && runtime.liveSessionId !== undefined && runtime.liveSessionId !== currentSessionId) {
    runtime.sessionEpoch += 1;
  }
  if (currentSessionId !== undefined) {
    runtime.liveSessionId = currentSessionId;
    for (const [id, run] of runtime.runningSubagents) {
      if (run.parentSessionId && run.parentSessionId !== currentSessionId) {
        run.lifecycle.delivery = "suppressed";
        run.acceptAbortController?.abort();
        run.abortController.abort();
        runtime.runningSubagents.delete(id);
      }
    }
  }
  runtime.sessionSwitching = false;
  if (!runtime.liveApi) return;
  for (const item of runtime.heldDeliveries.splice(0)) {
    if (!matchesTargetSession(runtime.liveSessionId, item.targetSessionId)) continue;
    deliverCustomMessage(runtime, item.customType, item.content, item.details, item.targetSessionId);
  }
}

export function deliverCustomMessage(
  runtime: RuntimeState,
  customType: string,
  content: string,
  details: unknown,
  targetSessionId?: string,
): DeliveryOutcome {
  if (runtime.liveApi && !runtime.sessionSwitching) {
    if (!matchesTargetSession(runtime.liveSessionId, targetSessionId)) {
      return "suppressed";
    }
    try {
      const idle = runtime.liveCtx?.isIdle?.() ?? true;
      runtime.liveApi.sendMessage(
        { customType, content, display: true, details },
        idle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "steer" },
      );
      return "sent";
    } catch {
      // Keep the result for the next reload of the same parent session.
    }
  }
  runtime.heldDeliveries.push({
    customType,
    content,
    details,
    ...(targetSessionId ? { targetSessionId } : {}),
  });
  return "held";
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
