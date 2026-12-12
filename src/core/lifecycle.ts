import type { BlockInspection } from "../rex/client.ts";

type TerminalStatus = "completed" | "failed" | "cancelled";
export type SubagentStatus = "starting" | "running" | "waiting" | "stopping" | TerminalStatus;

export const MONITOR_UNAVAILABLE_THRESHOLD = 3;
export const STARTUP_ACTIVITY_GRACE_MS = 30_000;

export interface ActivitySnapshot {
  ts: number;
  state: "starting" | "active" | "waiting-user" | "waiting-child" | "interrupted" | "done" | "error";
  toolName?: string;
}

export interface SubagentLifecycle {
  startedAt: number;
  stateSince: number;
  frozenElapsedMs?: number;
  interruptRequestedAt?: number;
  cancelRequestedAt?: number;
  cancelConfirmedAt?: number;
  terminalOutcome?: TerminalStatus;
  delivery: "pending" | "delivered" | "suppressed";
  lastActivity?: ActivitySnapshot;
  lastPane?: BlockInspection;
  consecutiveUnavailable: number;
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
  return { startedAt: now, stateSince: now, delivery: "pending", consecutiveUnavailable: 0 };
}

export function markInterruptRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return update(lc, { interruptRequestedAt: now }, now);
}

export function clearInterruptRequested(lc: SubagentLifecycle, requestedAt: number, now = Date.now()): SubagentLifecycle {
  if (lc.interruptRequestedAt !== requestedAt) return lc;
  return update(lc, { interruptRequestedAt: undefined }, now);
}

export function markCancelRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return update(lc, { cancelRequestedAt: lc.cancelRequestedAt ?? now }, now);
}

export function markCancelConfirmed(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return update(lc, { cancelRequestedAt: lc.cancelRequestedAt ?? now, cancelConfirmedAt: lc.cancelConfirmedAt ?? now }, now);
}

export function clearCancelRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  if (lc.cancelConfirmedAt !== undefined) return lc;
  return update(lc, { cancelRequestedAt: undefined }, now);
}

export function markTerminalOutcome(lc: SubagentLifecycle, terminalOutcome: TerminalStatus, now = Date.now()): SubagentLifecycle {
  return { ...lc, terminalOutcome, stateSince: now, frozenElapsedMs: Math.max(0, now - lc.startedAt) };
}

export function observeActivity(lc: SubagentLifecycle, snapshot: ActivitySnapshot, now = Date.now()): SubagentLifecycle {
  if (lc.lastActivity) {
    if (snapshot.ts < lc.lastActivity.ts) return lc;
    if (
      snapshot.ts === lc.lastActivity.ts &&
      snapshot.state === lc.lastActivity.state &&
      snapshot.toolName === lc.lastActivity.toolName
    ) {
      return lc;
    }
  }
  if (lc.interruptRequestedAt !== undefined && snapshot.ts < lc.interruptRequestedAt) return lc;
  const clearInterrupt =
    snapshot.state === "active" || snapshot.state === "interrupted" || snapshot.state === "waiting-user";
  return update(lc, {
    lastActivity: snapshot,
    interruptRequestedAt: clearInterrupt ? undefined : lc.interruptRequestedAt,
  }, now);
}

export function observeBlockInspection(lc: SubagentLifecycle, lastPane: BlockInspection, now = Date.now()): SubagentLifecycle {
  const consecutiveUnavailable = lastPane.kind === "unavailable" ? lc.consecutiveUnavailable + 1 : 0;
  return update(lc, { lastPane, consecutiveUnavailable }, now);
}

function update(lc: SubagentLifecycle, changes: Partial<SubagentLifecycle>, now: number): SubagentLifecycle {
  const prev = projectLifecycle(lc, now);
  const next = { ...lc, ...changes };
  const { status, detail } = projectLifecycle(next, now);
  if (prev.status !== status || prev.detail !== detail) next.stateSince = now;
  return next;
}

type DisplayState = Pick<LifecycleProjection, "status" | "detail" | "isActive">;

function displayState(lc: SubagentLifecycle, now: number): DisplayState {
  if (lc.terminalOutcome) return { status: lc.terminalOutcome, isActive: false };
  if (lc.cancelRequestedAt !== undefined) return { status: "stopping", isActive: false };
  if (lc.consecutiveUnavailable >= MONITOR_UNAVAILABLE_THRESHOLD) {
    return { status: "waiting", detail: "monitor unavailable", isActive: false };
  }
  const activity = lc.lastActivity;
  if (lc.interruptRequestedAt !== undefined) {
    return { status: "waiting", detail: "interrupt requested", isActive: false };
  }
  if (activity?.state === "interrupted") {
    return { status: "waiting", detail: "interrupted", isActive: false };
  }
  if (activity?.state === "waiting-child") return { status: "waiting", detail: "waiting on child", isActive: true };
  if (activity?.state === "waiting-user") return { status: "waiting", detail: "waiting for you", isActive: false };
  if ((!activity || activity.state === "starting") && now - lc.startedAt >= STARTUP_ACTIVITY_GRACE_MS) {
    return { status: "waiting", detail: "no child activity (/rex-doctor)", isActive: false };
  }
  const pane = lc.lastPane?.kind === "present" && lc.lastPane.alive ? lc.lastPane : undefined;
  if (activity?.state === "active" || pane) {
    return { status: "running", detail: activity?.toolName ?? pane?.foregroundName, isActive: true };
  }
  return { status: "starting", isActive: true };
}

export function projectLifecycle(lc: SubagentLifecycle, now = Date.now()): LifecycleProjection {
  return {
    ...displayState(lc, now),
    isTerminal: lc.terminalOutcome !== undefined,
    elapsedMs: lc.frozenElapsedMs ?? Math.max(0, now - lc.startedAt),
    stateDurationMs: Math.max(0, now - lc.stateSince),
  };
}
