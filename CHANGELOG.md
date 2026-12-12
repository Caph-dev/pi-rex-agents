# Changelog

## 0.4.1

- Hardened subagent completion and accept verification: require explicit completion reports (never treat bare exit code 0 or truncated/aborted turns as done), defer `rex_agent_done`/`rex_agent_ping` until the active turn settles, isolate worktree pings on a separate non-terminal channel, and terminate detached accept process groups on timeout, cancel, or shutdown.
- Hardened managed Git worktree safety: serialize registry writes and per-worktree removals with file locks, inspect all Rex session blocks before closing a session, verify checkout root and branch before WIP commits or removal, retain partially created checkouts on hook failure, and avoid repo-wide `git worktree prune`.
- Improved session resume and launch reliability: enforce exclusive `.active.lock` ownership across processes, canonicalize working directories with native realpath, preserve original session `cwd`/policy on resume, and isolate result delivery across `/new` session switches.
- Improved Rex error classification, `/rex-doctor` diagnostics, `/rex-init` config preservation, and English/Chinese documentation.

## 0.4.0

- Split launching, monitoring, runtime state, and controls into focused modules. Live reload preserves runs, queued results, and Rex window placement in one runtime.
- Reduced parent tools to four. `rex_agent({ resumeSession })` restores saved tool policy, and `rex_agent_list` includes managed worktrees. Worktree tools and commands share the same registry handling.
- Simplified lifecycle labels and removed idle and stall messages from the parent conversation. Failures still retain their panes for diagnosis.
- Simplified configuration to six sections and model routing to direct role preferences. The two launch modes are `task` and `interactive`.
- Added live Rex coverage for launch, resume, environment handling, and cleanup.

## 0.3.0

0.3.0 removes the 0.2 aliases.

- `rex_agent_interrupt` is removed. Use `rex_agent_stop` with `scope` set to `turn`. `turn` interrupts the current turn and leaves the session open.
- `rex_agent_cancel` is removed. Use `rex_agent_stop` with `scope` set to `run`. `run` stops the child. A specialist shuts down through its inbox. Any other run is cancelled.
- `rex_agent_stop` requires `scope` set to `turn` or `run`. Omitting `scope` is an error.
- The launch fields `persistent` and `interactive` are removed. Set `mode` to `task`, `interactive`, or `specialist`. `task` is the default. `specialist` keeps the run open for `rex_agent_send`. `interactive` keeps the run open until `/rex-done`.
- The role fields `auto-exit` and `interactive` are removed. Set `mode` in the role file. The bundled planner sets `mode: interactive`. Scout, worker, and reviewer omit `mode` and run as `task`.

A failed child stays open when `closeOnDone` is true. A successful child still follows `closeOnDone`.

`/rex-agents` lists running children. From that list you can focus the block, interrupt the turn, stop the run, or copy the resume command.

The widget uses `waiting for you` and `waiting on child`.

A missing Git repository, a worktree remove started outside the checkout, a missing `pi`, and a failed launch each end with one command you can run.

## 0.2.0

### Move a launch to mode

`mode` is how long the child stays open. It replaces the launch fields `interactive` and `persistent`, and the role fields `auto-exit` and `interactive`.

- `task` exits when the work settles and returns the result to the parent. This is the default.
- `interactive` stays open. Finish it with `/rex-done`. The result returns to the parent. After 5 minutes idle, the parent receives one reminder. The next reminder waits until the child is active again and then idle for another 5 minutes.
- `specialist` stays open for `rex_agent_send`.

Set `mode` and leave the old fields unset. When both are present, `mode` wins.

Map an old launch or role like this:

- `persistent` set to `true` becomes `specialist`.
- Otherwise `interactive` set to `true`, or `auto-exit` set to `false`, becomes `interactive`.
- `auto-exit` set to `true` without `interactive` becomes `task`.
- No old fields means `task`.

A launch that sets `persistent` or `interactive` and omits `mode` includes one deprecation line in the result.

### Choose a model from the role task

`scout` is `recon`. `worker` is `coding`. `reviewer` is `review`. `planner` is `architecture`. `qa` and `docs` stay valid. A category with no configured models uses the parent model.

Resolution stops at the first hit:

1. This call's `model`. `task:<category>` reads `models.tasks`. Any other string is a model id.
2. The role `model`, in the same two forms.
3. `models.agents.<role>`, in the same two forms.
4. The role's `task` category.
5. The parent model.

`models.default` is not part of this order.

Thinking uses this call's `thinking`, then `models.tasksThinking` for the category selected above, then the role `thinking`, then the parent thinking level.

`/rex-plan` does not pass `model` for the scout step. Scout's category is `recon`.
