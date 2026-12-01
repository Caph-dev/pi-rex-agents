export function buildRexPlanPrompt(goal: string): string {
  return [
    `Execute the Rex multi-phase planning & delivery workflow for this goal: ${goal}`,
    "",
    "Follow these phases using the `rex_agents` tools:",
    "1. **Recon**: Spawn one or more `scout` subagents (`rex_agent({ name, agent: 'scout', task })`) to map relevant files, patterns, and constraints. Scout's task category is recon. Wait for results automatically (do not poll).",
    "2. **Interactive Plan**: Spawn a `planner` subagent (`rex_agent({ name: 'plan', agent: 'planner', model: 'task:architecture', task })`) with the recon findings so the user can interactively align on the plan in Rex. Wait for `rex_agent_done`.",
    "3. **Implement**: After confirming the approved plan, spawn `worker` subagent(s) (`model: 'task:coding'`). For parallel independent writes, give each worker an isolated `worktree: { branch, base }` and an `accept: { run }` check.",
    "4. **Independent Review**: Spawn a `reviewer` subagent (`model: 'task:review'`, preferring a different model family than the coder when available) to inspect diffs, tests, and edge cases before reporting final verification.",
  ].join("\n");
}

export function buildRexIteratePrompt(task: string): string {
  return [
    "Delegate this quick, focused iteration to a forked interactive Rex subagent:",
    `Call \`rex_agent({ name: "iterate", fork: true, mode: "interactive", task: ${JSON.stringify(task)} })\`.`,
    "Do not poll; wait for the completion result and summarize what changed.",
  ].join("\n");
}
