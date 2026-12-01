# pi-rex-agents

[中文](README.zh.md)

pi-rex-agents starts a child coding agent in Rex and returns the result to the Pi session that started it.

## Run it once

1. Install the package.

```bash
pi install npm:pi-rex-agents
```

2. Start Pi inside Rex.
3. Ask scout to read one place in the repo.

```text
/rex-agent scout Where is the config loaded?
```

The parent receives a completed result. <!-- behavior: literal pi is the stub that was only on the parent PATH -->

```text
✓ scout (scout) · <model> [<thinking>] · <duration>
<one line of the summary>
Ctrl+O to expand · id=<id>
```

## Concepts

### Role

A role is a Markdown file that names the child and chooses its task category.

The bundled roles are scout, worker, reviewer, and planner. Their categories are recon, coding, review, and architecture.

A project file replaces a bundled role of the same name. A global file replaces a bundled role when the project has no file of that name.

`scout` reads the tree. `reviewer` reads a diff. `worker` edits. `planner` stays open until you finish the planner.

### Task, interactive, and specialist

`task` is the default. The child exits and the parent receives the result.

`interactive` stays open. Finish it with `/rex-done`. The result returns to the parent.

`specialist` stays open across tasks.

If you set `persistent` or `interactive` and you do not set `mode`, the launch still runs and the result includes one deprecation line.

### Worktree

A worktree child gets its own Git checkout and a new Rex session.

Create the worktree from a Git checkout. Removing a dirty worktree keeps the checkout unless the removal preserves a WIP commit.

## Common tasks

### See running children

Run `/rex-agents`.

The list includes the running child's name. <!-- behavior: /rex-agents text includes a running child's name -->

### Finish an interactive child

The widget shows `Finish with /rex-done. The result returns to the parent.` only for an interactive child. <!-- behavior: shows the finish line only for an interactive child -->

Run `/rex-done` in that child.

`/rex-done` records the same completion as `rex_agent_done`, including the summary you pass. <!-- behavior: writes the same completion sidecar as rex_agent_done -->

If the accept check fails, `/rex-done` refuses to finish. <!-- behavior: refuses completion when the accept check fails -->

An interactive child sends one reminder after 5 minutes idle, and the next one waits until that child is active again. <!-- behavior: reminds once per idle stretch and waits for the child to be active again -->

### Choose models

Run `/rex-init`.

When a herdr config can be imported, `/rex-init` asks to import it before it drafts categories. <!-- behavior: asks to import a herdr file before drafting categories -->

Cancel leaves the config file and the active tool list unchanged. <!-- behavior: cancel leaves the config file and the active tool list unchanged -->

After you approve a write, the notice names the scout model and the worker model. <!-- behavior: reports scout and worker models after a write -->

Pass `--draft` to skip the herdr import. <!-- behavior: skips the herdr import when --draft is set -->

Choose **Let the model draft**.

That choice enables `rex_agent_write_models` and writes nothing. <!-- behavior: enables rex_agent_write_models only when the user lets the model draft -->

### Check the setup

Run `/rex-doctor`.

The report names a broken config field and prints the last five ledger lines. <!-- behavior: names the broken field from /rex-doctor and prints the last five ledger lines -->

A launch outside Rex fails, and the error ends with `/rex-doctor`. <!-- behavior: a failed launch ends with /rex-doctor -->

### Plan a change

Run `/rex-plan` and state the goal.

Scout, the plan launch, and `rex_agent` select the same recon model. <!-- behavior: selects one recon model for scout, the plan launch, and rex_agent -->

## Reference

### Configuration

The config file is `rex-agents/config.json` inside the Pi agent directory. `PI_CODING_AGENT_DIR` selects that directory.

A missing file is not created. When your file is missing and the package example exists, the extension reads the example. A malformed file loads the defaults, and the error names the file. An unknown key produces a warning at startup. A later write leaves unknown keys in the file.

The extension rereads the file before the next child launch. A file that no longer parses keeps the last good config.

The first file `/rex-init` writes contains only `models`. Resolution skips `models.default`. An empty category uses the parent model. `task:recon` selects the recon list.

With `panes.mode` set to `grouped`, children share an Agents window until `panes.maxPerTab` blocks, and the next child opens another Agents window.

### Defaults

<!-- config-reference -->
- `status.enabled` is `true`.
- `rex.allowOutsideRex` is `false`.
- `rex.oscStatus` is `true`.
- `rex.resumeWorktrees` is `true`.
- `rex.useEventStream` is `true`.
- `panes.mode` is `grouped`.
- `panes.direction` is `right`.
- `panes.maxPerTab` is `4`.
- `behavior.closeOnDone` is `true`.
- `behavior.separateChildSessions` is `false`.
- `models.agents` is `{}`.
- `models.tasks` is `{}`.
- `models.tasksThinking` is `{}`.
- `persistent.maxAgents` is `3`.
- `persistent.maxNotices` is `50`.
- `persistent.noticeMinIntervalMs` is `5000`.
- `spawning.maxDepth` is `3`.
- `supervision.pollIntervalMs` is `1500`.
- `supervision.hangWarningMinutes` is `15`.
- `guidelines.launchRoster` is `true`.
- `outcomeLedger` is `true`.
<!-- config-reference -->

### PI_BIN and PATH

The launch script exports the parent PATH. It then runs the command.

A non-worktree child runs `PI_BIN` when you set it. Otherwise the child runs `pi`. A worktree child runs `pi --session` and the session id.

When `pi` is not on PATH, `/rex-doctor` ends with `export PI_BIN="$(command -v pi)"`. When `PI_BIN` names a missing file, `/rex-doctor` ends with `unset PI_BIN`.

### Resume rule

Run `/rex-init --resume-rules`.

Paste the Lua into `~/.config/rex/init.lua`.

The command prints the rule. It does not write the config file, and it does not enable the write tool.

The rule trusts `pi --session` and a UUID, with no flags. The directory is the worktrees directory.

A copied worktree resume command is `pi --session` and the session UUID.

### Herdr import

The herdr file is `herdr-agents/config.json` in the Pi agent directory.

The import copies `models`. It also copies valid `panes`, `persistent.maxAgents`, `supervision.hangWarningMinutes`, and `status.enabled`. The herdr file is not modified.

### External CLIs

A role can set `cli` to `claude`, `codex`, `opencode`, or `grok`. Any other name runs the role's `command` template. The default template is `{cli} --model {model} {task}`.

The program runs on the PATH the launch script exports.

### Running children

The `/rex-agents` panel can focus a block, interrupt the turn, stop the run, or copy the resume command.

The `/rex-plan` prompt asks for scout, then a planner, then workers, then a reviewer.

### OSC, tokens, and the outcome ledger

A child unsets `OSC7577_TOKEN` unless it is a worktree child and `rex.resumeWorktrees` is true.

Child status records use an id under `rex-agents/`. The tracker does not write Pi's root record.

`outcomeLedger` appends one JSON object per line to `outcomes.jsonl` in the rex-agents directory. `/rex-doctor` prints the last five lines when the file exists. The default is on. The first config write does not store this key.
