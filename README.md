# pi-rex-agents

[简体中文](README.zh.md)

## Quick start

Install with `pi install npm:pi-rex-agents`, start Pi inside Rex, and run:

```text
/rex-agent scout Where is the config loaded?
```

The child runs in a Rex pane and the result arrives automatically in the parent. Run `/rex-doctor` to check Rex connectivity, the Pi binary, configuration, role files, and effective models.

## Core concepts

- **Roles.** `scout` investigates, `planner` designs, `worker` implements, and `reviewer` reviews. Roles are Markdown files loaded from project `.pi/agents`, then `<agent-dir>/agents`, then bundled roles. Frontmatter sets tools, skills, and defaults; the Markdown body supplies the role prompt for non-fork launches. Setting `disable-model-invocation: true` hides the role from the model and blocks both new launches and resumes via `rex_agent` (manual `/rex-agent <role> <task>` still works).
- **Modes.** `task` (the default) reports when work settles. `interactive` stays open until `/rex-done` or `rex_agent_done`. Any child that exits without recording an explicit completion report is marked `failed`, and failed panes stay open for diagnosis. The bundled `planner` defaults to interactive.
- **Managed Git worktrees.** A worktree launch creates a new branch and isolated checkout with its own Rex session, keeping Pi open after completion for direct follow-up. Review work there and exit Pi in that pane before cleanup. Removal verifies that no active subagent or live Rex block is using the worktree, that the checkout still belongs to its expected branch, and that the parent session cwd contains the principal checkout. Use `preserve: true` or `--preserve` to commit dirty changes onto that branch before removal. Cleanup keeps the branch.
- **Accept checks.** Pass `accept: { run: "npm test", timeoutMs: 120000 }` to run a trusted, repeatable check in the child (with up to 2 repair retries) and independently verify completion from the parent in the child's working directory. If verification fails or times out, the run is marked `failed` and the pane stays open.

## Tools

| Parent tool | Purpose |
| --- | --- |
| `rex_agent` | Launch an async child, or resume an ordinary prior child with `resumeSession`. |
| `rex_agent_list` | Show visible roles, active runs, and managed worktrees. |
| `rex_agent_stop` | Target an exact `id` or an unambiguous `name`. `scope: "turn"` sends an Escape interrupt request and leaves the pane open. `scope: "run"` cancels the run. |
| `rex_worktree_remove` | Remove an inactive managed worktree by exact `target` (branch, path, worktree ID, or Rex session ID). `preserve` is optional. |

New launches require `task`; `fork: true` copies a valid parent transcript (and skips the role prompt body); `worktree: { branch, base? }` creates an isolated checkout. Resuming (`resumeSession`) restores the saved `.policy.json` tool restrictions, original session `cwd`, and `mode`, requires a follow-up `task` unless `mode: "interactive"`, and rejects launch-only fields (`agent`, `model`, `thinking`, `fork`, `worktree`), changing `cwd`, hidden roles, managed worktrees, or sessions still open in another Pi pane.

Children have `rex_agent_done({ summary? })` to report completion and `rex_agent_ping({ message })` to ask for guidance. In an ordinary child, `rex_agent_ping` exits so the parent can resume with `rex_agent({ resumeSession, task })`; in a managed worktree, `rex_agent_ping` notifies the parent and pauses auto-completion until finished in that pane with `/rex-done` or `rex_agent_done`.

## Slash commands

| Command | Purpose |
| --- | --- |
| `/rex-agent <role> <task>` | Start a named role. |
| `/rex-agents` | Show roles, active runs, and managed worktrees; focus, interrupt, or stop running children. |
| `/rex-worktree <branch> [task]` | Open an interactive child in a new managed worktree (does not auto-commit unless requested). |
| `/rex-worktree list` or `/rex-worktree remove <target> [--preserve]` | Inspect or remove managed worktrees. |
| `/rex-init` | Interactively update role models while preserving existing preferences, unknown keys, and frontmatter pins. |
| `/rex-doctor` | Check Rex, Pi, configuration, role files, and effective role models. |

Inside a child pane, run `/rex-done [summary]` to report completion.

## `config.json`

Save the file as `rex-agents/config.json` under the Pi agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). Most setups only need `models` (see [config.json.example](config.json.example)):

```json
{
  "models": {
    "scout": "provider/fast-model",
    "worker": { "model": "provider/coding-model", "thinking": "high" }
  }
}
```

Model precedence is explicit `model`, role frontmatter, `models.<role>`, then the parent model. Thinking precedence is explicit `thinking`, config role preference, role frontmatter, then parent thinking (inherited thinking clamps to `off` on non-reasoning models). A missing config uses defaults; a bad edit keeps the last good config during the current session.

### Advanced options

| Section | Defaults and options |
| --- | --- |
| `status` | `enabled: true` shows the parent run widget. |
| `rex` | `allowOutsideRex: false` requires Pi to start inside Rex. `true` allows connecting from outside Rex. |
| `panes` | `mode: "grouped"` shares an Agents window (`"tab"` and `"split"` are also supported). `direction: "right"` (`"down"`). `maxPerTab: 4`. |
| `behavior` | `closeOnDone: true` closes ordinary successful panes by default. |
| `spawning` | `maxDepth: 2` caps nesting for new launches. |
