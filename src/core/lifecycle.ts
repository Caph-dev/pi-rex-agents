import type { BlockInspection } from "../rex/client.ts";

type TerminalStatus = "completed" | "failed" | "cancelled";
export type SubagentStatus = "starting" | "running" | "waiting" | "stopping" | TerminalStatus;

export interface ActivitySnapshot {
  ts: number;
  runningChildId?: string;
  state: "starting" | "active" | "waiting-user" | "waiting-child" | "interrupted" | "done" | "error";
  toolName?: string;
  turnCount?: number;
}

export interface SubagentLifecycle {
  startedAt: number;
  stateSince: number;
  frozenElapsedMs?: number;
  interruptRequestedAt?: number;
  cancelRequestedAt?: number;
  terminalOutcome?: TerminalStatus;
  delivery: "pending" | "delivered" | "suppressed";
  lastActivity?: ActivitySnapshot;
  lastPane?: BlockInspection;
}

export interface LifecycleProjection {
  status: SubagentStatus;
  detail?: string;
  isActive: boolean;
  isTerminal: boolean;
  elapsedMs: number;
  stateDurationMs: number;
}

export function createLifecycle(now = Date.now()): SubagentLifecycle {
  return { startedAt: now, stateSince: now, delivery: "pending" };
}

export function markInterruptRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return update(lc, { interruptRequestedAt: now }, now);
}

export function markCancelRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return update(lc, { cancelRequestedAt: lc.cancelRequestedAt ?? now }, now);
}

export function markTerminalOutcome(lc: SubagentLifecycle, terminalOutcome: TerminalStatus, now = Date.now()): SubagentLifecycle {
  return { ...lc, terminalOutcome, stateSince: now, frozenElapsedMs: Math.max(0, now - lc.startedAt) };
}

export function observeActivity(lc: SubagentLifecycle, snapshot: ActivitySnapshot, now = Date.now()): SubagentLifecycle {
  if (lc.lastActivity && snapshot.ts < lc.lastActivity.ts) return lc;
  if (lc.interruptRequestedAt !== undefined && snapshot.ts <= lc.interruptRequestedAt) return lc;
  return update(lc, {
    lastActivity: snapshot,
    interruptRequestedAt: snapshot.state === "active" ? undefined : lc.interruptRequestedAt,
  }, now);
}

export function observeBlockInspection(lc: SubagentLifecycle, lastPane: BlockInspection, now = Date.now()): SubagentLifecycle {
  return update(lc, { lastPane }, now);
}

function update(lc: SubagentLifecycle, changes: Partial<SubagentLifecycle>, now: number): SubagentLifecycle {
  const prev = projectLifecycle(lc, now);
  const next = { ...lc, ...changes };
  const { status, detail } = projectLifecycle(next, now);
  if (prev.status !== status || prev.detail !== detail) next.stateSince = now;
  return next;
}

type DisplayState = Pick<LifecycleProjection, "status" | "detail" | "isActive">;

function displayState(lc: SubagentLifecycle): DisplayState {
  if (lc.terminalOutcome) return { status: lc.terminalOutcome, isActive: false };
  if (lc.cancelRequestedAt !== undefined) return { status: "stopping", isActive: false };
  const activity = lc.lastActivity;
  if (lc.interruptRequestedAt !== undefined || activity?.state === "interrupted") {
    return { status: "waiting", detail: "interrupted", isActive: false };
  }
  if (activity?.state === "waiting-child") return { status: "waiting", detail: "waiting on child", isActive: true };
  if (activity?.state === "waiting-user") return { status: "waiting", detail: "waiting for you", isActive: false };
  const pane = lc.lastPane?.kind === "present" && lc.lastPane.alive ? lc.lastPane : undefined;
  if (activity?.state === "active" || pane) {
    return { status: "running", detail: activity?.toolName ?? pane?.foregroundName, isActive: true };
  }
  return { status: "starting", isActive: true };
}

export function projectLifecycle(lc: SubagentLifecycle, now = Date.now()): LifecycleProjection {
  return {
    ...displayState(lc),
    isTerminal: lc.terminalOutcome !== undefined,
    elapsedMs: lc.frozenElapsedMs ?? Math.max(0, now - lc.startedAt),
    stateDurationMs: Math.max(0, now - lc.stateSince),
  };
}
