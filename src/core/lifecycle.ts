import type { BlockInspection } from "../rex/inspect.ts";

export type SubagentProjectedLabel =
  | "starting"
  | "active"
  | "blocked"
  | "waiting for you"
  | "waiting on child"
  | "interrupted"
  | "stalled"
  | "running"
  | "cancelling…"
  | "cancel unconfirmed"
  | "finalizing"
  | "completed"
  | "failed"
  | "cancelled";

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
  lastHealthyAt: number;
  lastActivityAt?: number;
  unhealthySince?: number;
  interruptRequestedAt?: number;
  cancelRequestedAt?: number;
  cancelUnconfirmed: boolean;
  completionDetectedAt?: number;
  delivery: "pending" | "delivered" | "suppressed";
  terminalOutcome?: "completed" | "failed" | "cancelled";
  lastPane?: BlockInspection;
  lastActivity?: ActivitySnapshot;
  stalledNotified: boolean;
  hangAdvisorySent: boolean;
}

export interface LifecycleProjection {
  label: SubagentProjectedLabel;
  detail?: string;
  isActive: boolean;
  isTerminal: boolean;
  elapsedMs: number;
  stateDurationMs: number;
}

export function createLifecycle(now = Date.now()): SubagentLifecycle {
  return {
    startedAt: now,
    stateSince: now,
    lastHealthyAt: now,
    cancelUnconfirmed: false,
    delivery: "pending",
    stalledNotified: false,
    hangAdvisorySent: false,
  };
}

export function markInterruptRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return {
    ...lc,
    interruptRequestedAt: now,
    stateSince: now,
  };
}

export function markCancelRequested(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return {
    ...lc,
    cancelRequestedAt: lc.cancelRequestedAt ?? now,
    cancelUnconfirmed: false,
    stateSince: now,
  };
}

export function markCancelUnconfirmed(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  return {
    ...lc,
    cancelUnconfirmed: true,
    stateSince: now,
  };
}

export function markCompletionDetected(lc: SubagentLifecycle, now = Date.now()): SubagentLifecycle {
  if (lc.completionDetectedAt !== undefined) return lc;
  return {
    ...lc,
    completionDetectedAt: now,
    frozenElapsedMs: now - lc.startedAt,
    stateSince: now,
  };
}

export function markTerminalOutcome(
  lc: SubagentLifecycle,
  outcome: "completed" | "failed" | "cancelled",
  now = Date.now(),
): SubagentLifecycle {
  return {
    ...lc,
    terminalOutcome: outcome,
    frozenElapsedMs: lc.frozenElapsedMs ?? now - lc.startedAt,
    stateSince: now,
  };
}

export function markDelivery(
  lc: SubagentLifecycle,
  delivery: "pending" | "delivered" | "suppressed",
): SubagentLifecycle {
  return {
    ...lc,
    delivery,
  };
}

export function observeActivity(
  lc: SubagentLifecycle,
  snapshot: ActivitySnapshot,
  now = Date.now(),
): SubagentLifecycle {
  if (lc.interruptRequestedAt !== undefined && snapshot.ts <= lc.interruptRequestedAt) {
    return lc;
  }
  const clearedInterrupt =
    snapshot.state === "active" &&
    lc.interruptRequestedAt !== undefined &&
    snapshot.ts > lc.interruptRequestedAt
      ? undefined
      : lc.interruptRequestedAt;
  const changed =
    lc.lastActivity?.state !== snapshot.state ||
    lc.lastActivity?.toolName !== snapshot.toolName;
  return {
    ...lc,
    interruptRequestedAt: clearedInterrupt,
    lastActivity: snapshot,
    lastActivityAt: snapshot.ts,
    lastHealthyAt: now,
    unhealthySince: undefined,
    stateSince: changed ? now : lc.stateSince,
  };
}

export function observeBlockInspection(
  lc: SubagentLifecycle,
  inspection: BlockInspection,
  now = Date.now(),
): { lifecycle: SubagentLifecycle; stallTransition: "entered" | "recovered" | null } {
  const prevLabel = projectLifecycle(lc, now).label;
  let next: SubagentLifecycle = { ...lc, lastPane: inspection };

  if (inspection.kind === "present" && !inspection.ended) {
    next.lastHealthyAt = now;
    next.unhealthySince = undefined;
    if (
      next.interruptRequestedAt !== undefined &&
      inspection.agentStatus === "working" &&
      inspection.observedAt > next.interruptRequestedAt + 1_000
    ) {
      next.interruptRequestedAt = undefined;
    }
  } else if (inspection.kind === "unavailable" || inspection.kind === "missing") {
    if (next.unhealthySince === undefined) {
      next.unhealthySince = now;
    }
  }

  const nextLabel = projectLifecycle(next, now).label;
  if (nextLabel !== prevLabel) {
    next.stateSince = now;
  }

  let stallTransition: "entered" | "recovered" | null = null;
  if (nextLabel === "stalled" && !next.stalledNotified) {
    next.stalledNotified = true;
    stallTransition = "entered";
  } else if (nextLabel !== "stalled" && next.stalledNotified) {
    next.stalledNotified = false;
    stallTransition = "recovered";
  }

  return { lifecycle: next, stallTransition };
}

const STALL_GRACE_MS = 10_000;

export function projectLifecycle(lc: SubagentLifecycle, now = Date.now()): LifecycleProjection {
  const elapsedMs = lc.frozenElapsedMs ?? Math.max(0, now - lc.startedAt);
  const stateDurationMs = Math.max(0, now - lc.stateSince);

  if (lc.terminalOutcome) {
    return {
      label: lc.terminalOutcome,
      isActive: false,
      isTerminal: true,
      elapsedMs,
      stateDurationMs,
    };
  }

  if (lc.completionDetectedAt !== undefined) {
    return {
      label: "finalizing",
      isActive: false,
      isTerminal: false,
      elapsedMs,
      stateDurationMs,
    };
  }

  if (lc.cancelRequestedAt !== undefined) {
    return {
      label: lc.cancelUnconfirmed ? "cancel unconfirmed" : "cancelling…",
      isActive: false,
      isTerminal: false,
      elapsedMs,
      stateDurationMs,
    };
  }

  if (lc.unhealthySince !== undefined && now - lc.unhealthySince >= STALL_GRACE_MS) {
    return {
      label: "stalled",
      isActive: false,
      isTerminal: false,
      elapsedMs,
      stateDurationMs: now - lc.unhealthySince,
    };
  }

  if (lc.interruptRequestedAt !== undefined) {
    return {
      label: "interrupted",
      isActive: false,
      isTerminal: false,
      elapsedMs,
      stateDurationMs: now - lc.interruptRequestedAt,
    };
  }

  if (lc.lastPane?.kind === "present" && lc.lastPane.agentStatus === "blocked") {
    return {
      label: "blocked",
      detail: lc.lastPane.statusMessage,
      isActive: true,
      isTerminal: false,
      elapsedMs,
      stateDurationMs,
    };
  }

  if (lc.lastActivity) {
    if (lc.lastActivity.state === "active") {
      return {
        label: "active",
        detail: lc.lastActivity.toolName,
        isActive: true,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
    if (lc.lastActivity.state === "waiting-child") {
      return {
        label: "waiting on child",
        isActive: true,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
    if (lc.lastActivity.state === "waiting-user") {
      return {
        label: "waiting for you",
        isActive: false,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
    if (lc.lastActivity.state === "interrupted") {
      return {
        label: "interrupted",
        isActive: false,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
  }

  if (lc.lastPane?.kind === "present") {
    if (lc.lastPane.agentStatus === "working") {
      return {
        label: "active",
        isActive: true,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
    if (lc.lastPane.agentStatus === "idle") {
      return {
        label: "waiting for you",
        isActive: false,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
    if (lc.lastPane.alive) {
      return {
        label: "running",
        detail: lc.lastPane.foregroundName,
        isActive: true,
        isTerminal: false,
        elapsedMs,
        stateDurationMs,
      };
    }
  }

  return {
    label: "starting",
    isActive: true,
    isTerminal: false,
    elapsedMs,
    stateDurationMs,
  };
}
