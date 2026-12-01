export const AGENT_MODES = ["task", "interactive", "specialist"] as const;

export type AgentMode = (typeof AGENT_MODES)[number];

export const INTERACTIVE_IDLE_REMINDER_MS = 5 * 60 * 1000;

export const INTERACTIVE_FINISH_LINE = "Finish with /rex-done. The result returns to the parent.";

export type IdleReminderState =
  | { phase: "watching" }
  | { phase: "idle"; since: number }
  | { phase: "latched" };

export const INITIAL_IDLE_REMINDER: IdleReminderState = { phase: "watching" };

export function isAgentMode(value: unknown): value is AgentMode {
  return value === "task" || value === "interactive" || value === "specialist";
}

export function modeBehavior(mode: AgentMode): {
  autoExit: boolean;
  interactive: boolean;
  persistent: boolean;
} {
  switch (mode) {
    case "task":
      return { autoExit: true, interactive: false, persistent: false };
    case "interactive":
      return { autoExit: false, interactive: true, persistent: false };
    case "specialist":
      return { autoExit: false, interactive: false, persistent: true };
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

export function modeDeprecationLine(used: {
  persistent?: boolean;
  interactive?: boolean;
}): string | undefined {
  const names: string[] = [];
  if (used.persistent !== undefined) names.push("persistent");
  if (used.interactive !== undefined) names.push("interactive");
  if (names.length === 0) return undefined;
  const verb = names.length === 1 ? "is" : "are";
  return `${names.join(" and ")} ${verb} deprecated. Set mode to "task", "interactive", or "specialist".`;
}

export function resolveAgentMode(input: {
  mode?: string;
  persistent?: boolean;
  interactive?: boolean;
  roleAutoExit?: boolean;
  roleInteractive?: boolean;
}): { mode: AgentMode; deprecation?: string } {
  if (input.mode !== undefined) {
    if (!isAgentMode(input.mode)) {
      throw new Error(`Invalid mode "${input.mode}". Expected task, interactive, or specialist.`);
    }
    return { mode: input.mode };
  }

  const persistent = input.persistent === true;
  const interactive = input.interactive !== undefined ? input.interactive : input.roleInteractive;
  const autoExit = input.roleAutoExit;
  let mode: AgentMode = "task";
  if (persistent) mode = "specialist";
  else if (interactive === true || autoExit === false) mode = "interactive";

  const deprecation = modeDeprecationLine({
    persistent: input.persistent,
    interactive: input.interactive,
  });
  return deprecation ? { mode, deprecation } : { mode };
}

export function stepIdleReminder(
  state: IdleReminderState,
  active: boolean,
  now: number,
  idleMs = INTERACTIVE_IDLE_REMINDER_MS,
): { state: IdleReminderState; remind: boolean } {
  if (active) return { state: { phase: "watching" }, remind: false };
  if (state.phase === "latched") return { state, remind: false };
  if (state.phase === "watching") return { state: { phase: "idle", since: now }, remind: false };
  if (now - state.since >= idleMs) return { state: { phase: "latched" }, remind: true };
  return { state, remind: false };
}

export function interactiveIdleReminder(name: string, id: string): string {
  const minutes = INTERACTIVE_IDLE_REMINDER_MS / 60_000;
  return `Interactive subagent "${name}" (${id}) has been idle for ${minutes} minutes. Finish with /rex-done. The result returns to the parent.`;
}
