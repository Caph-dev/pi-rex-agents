---
name: pi-rex-agents
description: Delegate asynchronous Pi subagents and manage Git worktrees in Rex.
---

# Pi Rex Agents

- `rex_agent({ name, task, agent })` starts a child and returns its run ID, Rex block, and session path. Continue parent work while the child runs. Wait for the automatic `rex_agent_result` instead of polling.
- `rex_agent_list({})` shows visible roles, active runs, and managed worktrees.
- `rex_agent_stop({ id, scope })` uses `"turn"` to send Escape and leave the session open or `"run"` to cancel. An unambiguous `name` also works.
- `rex_worktree_remove({ target, preserve? })` removes an inactive managed worktree and closes its Rex session. Use `preserve: true` to make a local WIP commit before removing a dirty worktree.

Use `scout` to gather evidence, `planner` to design the change, `worker` to implement it, and `reviewer` to check the result. Skip steps that add little value for a small task. Use distinct `worktree: { branch, base? }` checkouts for parallel writers. Review changes before removing the worktrees. `fork: true` gives a child the parent transcript.

Omit `model` to use the role's frontmatter model, then its `models.<role>` preference, then the parent model. To override it, pass one exact `provider/model-id`. Thinking resolves from explicit `thinking`, config role preference, role frontmatter, then the parent. Role files own their tools, skills, and prompt.

`mode: "task"` finishes automatically when the work settles. `mode: "interactive"` waits for `/rex-done` or `rex_agent_done({ summary?, close? })`. The bundled planner defaults to interactive. Set `accept: { run: "npm test" }` when the result should pass a command both in the child and during independent parent verification.

A blocked child can ask for guidance with `rex_agent_ping({ message })`. Continue an ordinary child with `rex_agent({ resumeSession, task })`, passing the earlier `.jsonl` path and a follow-up prompt. Resume requires the saved launch policy. Continue a managed worktree child inside its retained Rex session.

## Commands

- `/rex-agent <role> <task>` starts a role. `/rex-agent list` shows the overview.
- `/rex-agents` lists running children and offers focus, interrupt, stop, and copy resume command actions.
- `/rex-worktree <branch> [task]` opens a forked interactive worktree. Use `/rex-worktree list` and `/rex-worktree remove <target> [--preserve]` for cleanup.
- `/rex-init` sets role models with approval.
- `/rex-doctor` checks the setup.

In a child, `/rex-done [summary]` returns the result to the parent.
