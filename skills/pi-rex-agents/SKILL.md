---
name: pi-rex-agents
description: Delegate asynchronous Pi subagents and manage Git worktrees in Rex.
---

# Pi Rex Agents

- Delegate bounded work with `rex_agent({ agent, task })`. Continue independent parent work and wait for the automatic `rex_agent_result` instead of polling.
- Pick the role to fit the job: `scout` for investigation, `planner` for interactive design, `worker` for implementation, `reviewer` for independent review. Skip steps that add little value.
- `mode: "task"` (default) finishes automatically when work settles. `mode: "interactive"` (bundled `planner` default) waits for user collaboration in the child pane and explicit `/rex-done` or `rex_agent_done`. Exiting without reporting completion fails the run.
- `fork: true` copies the parent transcript (requiring a valid non-empty parent session file) and skips the role Markdown prompt body. Prefer non-fork runs for read-only roles like `scout` and `reviewer`. Role prompts are guidance, not a filesystem sandbox.
- Use distinct `worktree: { branch, base? }` checkouts for parallel writers. A worktree child stays open after completion; if blocked, it calls `rex_agent_ping` to notify the parent and pause auto-completion until finished in that pane with `/rex-done`. Review worktree changes and exit Pi in that pane before calling `rex_worktree_remove({ target, preserve? })`.
- Only pass `accept: { run, timeoutMs? }` for trusted, repeatable verification commands — the parent runs `accept.run` in its own shell environment. A rejected or errored accept check fails the run and keeps the pane open.
- Omit `model` to inherit role frontmatter, `models.<role>`, or the parent model; pass an exact `provider/model-id` only to override.
- When an ordinary child calls `rex_agent_ping`, continue it with `rex_agent({ resumeSession, task })`. Resume always uses the original session `cwd` and saved policy; never combine `resumeSession` with `agent`, `model`, `thinking`, `fork`, or `worktree`, and never resume managed worktrees, hidden roles, or sessions whose Pi pane is still running.
- Use `rex_agent_stop({ id, scope })` with `"turn"` to send Escape (session stays open) or `"run"` to deterministically stop the run. Use `rex_agent_list({})` to inspect visible roles, active runs, and managed worktrees.
