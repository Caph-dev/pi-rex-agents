export const AGENT_MODES = ["task", "interactive"] as const;

export type AgentMode = (typeof AGENT_MODES)[number];

export const INTERACTIVE_FINISH_LINE = "Finish with /rex-done. The result returns to the parent.";

export function isAgentMode(value: unknown): value is AgentMode {
  return value === "task" || value === "interactive";
}

export function modeBehavior(mode: AgentMode): { autoExit: boolean; interactive: boolean } {
  return { autoExit: mode === "task", interactive: mode === "interactive" };
}

export function resolveAgentMode(input: { mode?: string } = {}): AgentMode {
  if (input.mode === undefined) return "task";
  if (!isAgentMode(input.mode)) {
    throw new Error(`Invalid mode "${input.mode}". Expected task or interactive.`);
  }
  return input.mode;
}
