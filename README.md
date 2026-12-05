# pi-rex-agents

[简体中文](README.zh.md)

## Quick start

Install with `pi install npm:pi-rex-agents`, start Pi inside Rex, and run:

```text
/rex-agent scout Where is the config loaded?
```

The child runs in a Rex pane and the result arrives automatically in the parent. Run `/rex-doctor` to check Rex connectivity, the Pi binary, configuration, and role models.

## Core concepts

- **Roles.** `scout` investigates, `planner` designs, `worker` implements, and `reviewer` reviews. Roles are Markdown files. Pi Rex Agents looks in project `.pi/agents`, then `<agent-dir>/agents`, then the bundled roles. Role frontmatter sets tools, skills, and defaults. The Markdown body supplies the role prompt for launches without a full-context fork.
- **Modes.** `task` (the default) reports when work settles. `interactive` stays open until `/rex-done` or `rex_agent_done`. The bundled `planner` defaults to interactive. Failed runs keep their panes open for diagnosis.
- **Managed Git worktrees.** A worktree launch creates a new branch and isolated checkout with its own Rex session. Review work there before cleanup. Removal requires an inactive worktree and a parent session in a directory containing the principal checkout. Use `preserve: true` or `--preserve` to commit dirty changes before removal. Cleanup keeps the branch.
- **Accept checks.** Pass `accept: { run: "npm test", timeoutMs: 120000 }` to check the work in the child and independently verify successful completion from the parent, in the child's working directory. `timeoutMs` sets the parent check timeout.

## Tools

| Parent tool | Purpose |
| --- | --- |
| `rex_agent` | Launch an async child, or resume a prior child using `resumeSession`. |
| `rex_agent_list` | Show visible roles, active runs, and managed worktrees. |
| `rex_agent_stop` | Target an exact `id` or an unambiguous `name`. `scope: "turn"` sends Escape and leaves the pane open. `scope: "run"` cancels the run. |
| `rex_worktree_remove` | Remove a managed worktree by `target` (branch, path, worktree ID, or Rex session ID). `preserve` is optional. |

`rex_agent` accepts `name`, `task`, `agent`, `model`, `thinking`, `mode`, `fork`, `cwd`, `worktree`, `accept`, and `resumeSession`. New runs require `task`. Use `fork: true` to inherit the parent transcript, or `worktree: { branch, base? }` for a new checkout. A resume restores the saved `.policy.json` restrictions and accepts `task` as a follow-up prompt. Continue managed worktree sessions in their retained Rex session.

Children have `rex_agent_done({ summary?, close? })` to report completion and `rex_agent_ping({ message })` to ask the parent for help and exit. Resume ordinary children with `rex_agent({ resumeSession, task })` when you have guidance.

## Slash commands

| Command | Purpose |
| --- | --- |
| `/rex-agent <role> <task>` or `/rex-agent list` | Start a role or show the Rex overview. |
| `/rex-agents` | List running children and choose to focus, interrupt, stop, or copy a manual resume command. |
| `/rex-worktree <branch> [task]` | Start a forked interactive child in a new managed worktree. |
| `/rex-worktree list` or `/rex-worktree remove <target> [--preserve]` | Inspect or remove managed worktrees. |
| `/rex-init` | Choose authenticated models per role and approve writing the config. |
| `/rex-doctor` | Check Rex, Pi, configuration, and role models. |

Inside a child, `/rex-done [summary]` reports completion using the configured pane policy.

## `config.json`

Save the file as `rex-agents/config.json` under the Pi agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). The defaults match [config.json.example](config.json.example).

| Section | Defaults and options |
| --- | --- |
| `status` | `enabled: true` shows the parent run widget. |
| `rex` | `allowOutsideRex: false` requires Pi to start inside Rex. `true` allows connection to an existing session from outside Rex. |
| `panes` | `mode: "grouped"` shares an Agents window. Alternatives are `"tab"` and `"split"`. `direction: "right"` also accepts `"down"`. `maxPerTab: 4` caps panes in each grouped window. |
| `behavior` | `closeOnDone: true` closes ordinary successful panes by default. |
| `spawning` | `maxDepth: 3` caps nesting for new launches. |
| `models` | `{}` by default. Map a role to `"provider/model-id"` or `{ "model": "provider/model-id", "thinking": "high" }`. |

Model precedence is explicit `model`, role frontmatter, `models.<role>`, then the parent model. Thinking precedence is explicit `thinking`, config role preference, role frontmatter, then parent thinking. A missing config uses defaults. A bad edit keeps the last good config during the current session.
