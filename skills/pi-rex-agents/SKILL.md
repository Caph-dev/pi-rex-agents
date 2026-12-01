---
name: pi-rex-agents
description: Operating guide for orchestrating asynchronous Pi and multi-CLI subagents inside Rex using rex_agent*, rex_worktree_*, and /rex-* commands.
---

# Pi Rex Agents Operating Guide

Use the `rex_agents` tool namespace (`rex_agent`, `rex_agent_list`, `rex_agent_interrupt`, `rex_agent_cancel`, `rex_agent_resume`, `rex_agent_send`, `rex_agent_stop`, `rex_worktree_list`, `rex_worktree_remove`, `rex_agent_write_models`) to delegate parallel investigation, coding, review, and isolated worktree tasks inside Rex.

## Core Rules

1. **Async delegation, never poll**: `rex_agent` returns immediately with an `id`, Rex `sessionId`, and `blockId`. Do NOT sleep or poll in a loop — completion arrives automatically as a `rex_agent_result` message.
2. **Choose models intentionally**:
   - Use `model: "task:<category>"` (`coding`, `review`, `recon`, `qa`, `architecture`, `docs`) once initialized via `/rex-init`. Bundled roles already set `task`: scout is recon, worker is coding, reviewer is review, planner is architecture. Omit `model` to use that category.
   - Or pass an explicit `provider/model-id` (or comma-separated fallback list for non-worktree runs) and `thinking` (`minimal`/`low` for recon, `medium` for coding, `high`/`xhigh` for review & architecture).
   - For independent cross-family review, select a model from a different provider/family than the author.
3. **Parallel writes require isolated worktrees**:
   - Pass `worktree: { branch: "feat/my-task", base: "HEAD" }` so each parallel writer gets an isolated Git worktree and its own Rex session.
   - Read-only scouts/reviewers run in grouped `Agents` tabs inside the current Rex session (up to 4 panes per tab).
   - Never push, merge, or force-delete branches inside workers; use `rex_worktree_list` and `rex_worktree_remove` (with `preserve: true` if WIP commit is needed) from the parent after review.
4. **Accept checks**:
   - Pass `accept: { run: "npm test" }` to make the child verify before finishing AND have the parent independently re-verify on completion.
5. **Control & recovery**:
   - `rex_agent_stop({ id | name, scope: "turn" | "run" })`: `turn` sends Escape and leaves the session open. `run` stops the child. A specialist shuts down through its inbox. Any other run is cancelled.
   - `rex_agent_interrupt`, `rex_agent_cancel`, and `rex_agent_stop` without `scope` still work. Each result includes one deprecation line.
   - `rex_agent_resume({ sessionPath, message, autoExit })`: resumes a prior Pi child session with its saved `.policy.json` tool restrictions (refuses managed worktree sessions; continue those in their retained Rex session).
   - `rex_agent_send` delivers the next task to an idle specialist. `mode: "task"` returns the result and exits. `mode: "interactive"` stays open until `/rex-done`. `persistent` and `interactive` are deprecated aliases.

## Slash Commands

- `/rex-agent <role> <task>` or `/rex-agent list`
- `/rex-agents` lists running children. Focus the block, interrupt the turn, stop the run, or copy the resume command from that list.
- `/rex-worktree <branch> [task]` | `/rex-worktree list` | `/rex-worktree remove <target> [--preserve]`
- `/rex-init` (imports `herdr-agents/config.json` when that file can be read, `--draft` to pick models, `--import-herdr`, `--resume-rules` for the Rex `init.lua` OSC 7577 snippet)
- `/rex-plan <goal>`
- `/rex-iterate <task>`
