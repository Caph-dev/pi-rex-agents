# pi-rex-agents

[中文](README.zh.md)

`pi-rex-agents` is a [Pi](https://github.com/earendil-works/pi) package. It starts a child coding agent in [Rex](https://www.superlogical.com/rex/docs/) and delivers the result to the Pi session that started it.

You keep typing in that parent session. The child runs in its own Rex block. `rex_agent` returns an id as soon as the block exists. The result arrives later as a `rex_agent_result` message. Do not sleep. Do not poll for it.

The package registers the `rex_agents` tool namespace. The aliases are `rex` and `subagents`. It also loads the skill in `skills/pi-rex-agents/SKILL.md`, which tells the parent model how to call those tools.

## What the package does

`agents/` contains four roles. `scout` reads the tree and does not edit. `reviewer` reads a diff and does not edit. `worker` edits and can run tests. `planner` stays open in its block until it calls `rex_agent_done` or you run `/rex-done`. A file in the project, or in the global agent directory, replaces a bundled role of the same name.

A child without a worktree opens in the current Rex session. The default `panes.mode` is `grouped`. Those children share a window labeled **Agents**. That window holds at most `panes.maxPerTab` blocks. The default is 4. When every **Agents** window already holds that many blocks, the next child opens another **Agents** window.

A child that writes in parallel with another writer needs its own Git worktree. Rex then opens a new session whose directory is that worktree. The branch must not already exist. The record is stored in `~/.pi/agent/rex-agents/worktrees.json`. A worktree launch uses only the first model. If that launch fails, the next model in a list is not tried.

`model` accepts a single `provider/model-id`, a `task:` category, or a comma-separated fallback list. The categories are `coding`, `review`, `recon`, `qa`, `architecture`, and `docs`. `rex_agent_cancel` records the cancel before it stops the child. A fallback model does not start.

`mode` is `task`, `interactive`, or `specialist`. The default is `task`. A task child exits and returns the result to the parent. An interactive child stays open until `/rex-done`, and the result returns to the parent. Set `mode` to `specialist` to keep one child open across tasks. `rex_agent_send` sends the next prompt only while that specialist is idle. `rex_agent_stop` closes it. At most `persistent.maxAgents` specialists stay open. The default is 3. `persistent` and `interactive` still launch a child, and the result includes one deprecation line.

`accept.run` is a shell command. The child runs it in bash before it finishes. A non-zero exit is sent back to the child. The child may retry up to two times. The parent runs the same command again in the child directory only after a completed result. The default timeout is 120000 ms.

A role can set `cli` to `pi`, `claude`, `codex`, `opencode`, or `grok`. Any other value runs the role's `command` template. If `command` is omitted, the template is `{cli} --model {model} {task}`. `rex_agent_interrupt` sends Escape. Only a `pi` child accepts that interrupt.

`/rex-plan` and `/rex-iterate` do not launch children. Each command sends a fixed prompt to the parent model. The prompt tells that model to call `rex_agent`.

While a child is running, the parent shows a widget. The widget has a header and one line per child. Set `status.enabled` to `false` to hide it. Recorded outcomes are appended to `~/.pi/agent/rex-agents/outcomes.jsonl` when `outcomeLedger` is `true`.

Child Pi processes export `PI_PROGRAM_STATUS=1`, so Rex program status updates. When `rex.oscStatus` is `true`, each child also publishes an OSC 7501 record whose id is `rex-agents/<childId>`. Pi still owns the root record. Ordinary children unset `OSC7577_TOKEN`, so Rex does not restore those blocks after a restart. A worktree child keeps the token when `rex.resumeWorktrees` is `true`.

## Requirements

- Pi 1.7.0 or newer
- Node.js 22.19.0 or newer
- A running Rex server, with `rex` on `PATH`

Start Pi inside Rex so `REX_BLOCK` is set. If Pi is not attached to a Rex block, set `rex.allowOutsideRex` to `true`. Launching a child still requires the Rex server.

The launch script exports the parent process PATH into the child block, then runs `pi`. When the `pi` you want is not the first `pi` on that PATH, set `PI_BIN` to an absolute path.

## Install from npm

Install the package for later Pi sessions:

```bash
pi install npm:pi-rex-agents
```

`pi list` includes `pi-rex-agents`. Start Pi inside Rex. Run `/rex-agent list`. The notification starts with `Available Rex subagent roles:`. It includes `planner`, `reviewer`, `scout`, and `worker` when no project file and no global file uses those names. The source for a bundled file is `bundled`.

To install one published version, add `@0.1.0` after the package name. `pi install npm:pi-rex-agents@0.1.0` installs `0.1.0`.

To write the package into the project file `.pi/settings.json`, add `--local`. Without `--local`, Pi writes `~/.pi/agent/settings.json`.

To upgrade this npm install, run `pi update --extensions`.

To remove the npm install, run `pi remove npm:pi-rex-agents`.

To load the npm package for one Pi process, run `pi -e npm:pi-rex-agents`. That command does not edit `~/.pi/agent/settings.json`. The same `/rex-agent list` notification appears.

## Install from this repository

Run the commands below in this package directory.

To load this package directory for one Pi process, run:

```bash
pi -e .
```

To install this package directory for later sessions, run:

```bash
pi install .
```

After `pi install .`, `pi list` includes the package directory. `pi remove .` removes that install. Add `--local` to write `.pi/settings.json` instead of `~/.pi/agent/settings.json`.

`task:` categories can be empty. A launch that names an empty category uses the parent session's model. `qa` and `docs` are valid categories, and neither has a bundled role.

## Write the config file

The config file is `$PI_CODING_AGENT_DIR/rex-agents/config.json`. When `PI_CODING_AGENT_DIR` is unset, the path is `~/.pi/agent/rex-agents/config.json`.

If that file is missing, the extension reads [`config.json.example`](config.json.example) and does not create the user file. The example has empty task lists.

`/rex-init` applies its write to the current session. A hand edit is read the next time Pi loads the extension. Start Pi again after you edit the file yourself.

### Draft models with /rex-init

Run this in the interactive Pi TUI, after at least one provider is authenticated.

1. Run `/rex-init`.
2. Read the preview. It lists all six categories, each with one or more model ids and a thinking level.
3. Choose **Approve & Write rex-agents/config.json**.

The notification is `Saved task routing config to` followed by the config path.

**Cancel (keep unchanged)** writes nothing. The prompt also writes nothing if it sits for 60 seconds.

Words after `/rex-init` are copied into the preview as a note. They do not change the chosen models.

The draft reads the models Pi already has. A model whose id matches `opus`, `astra`, `sol`, `pro`, `sonnet`, `gpt-6.2`, or `grok-4` is preferred for `coding`, `review`, and `architecture`. A model whose id matches `flash`, `haiku`, `luna`, `mini`, or `fast` is preferred for `recon`, `qa`, and `docs`. `review` prefers a different model family from the coding primary when one is authenticated. Thinking levels in the draft are `low` for `recon`, `qa`, and `docs`, `medium` for `coding`, and `high` for `review` and `architecture`.

Before the preview, `/rex-init` enables `rex_agent_write_models` for this session only. Canceling the preview leaves that tool enabled. A new session starts with the tool inactive. The tool can rewrite `models.tasks` and `models.tasksThinking`, and it asks for the same approval before it writes.

If the registry has no models, Pi notifies you to authenticate a provider or to edit the config file. Nothing is written. `rex_agent_write_models` is still enabled for this session.

### Import an existing herdr-agents config

Use this when `$PI_CODING_AGENT_DIR/herdr-agents/config.json` already exists. The default path is `~/.pi/agent/herdr-agents/config.json`.

1. Run `/rex-init --import-herdr`.
2. Read the preview. It names the herdr file and the rex-agents file.
3. Choose **Approve & Write rex-agents/config.json**.

The notification is `Saved imported configuration to` followed by the config path. The herdr file is not modified.

The import copies `models`. It also copies `panes.mode`, `panes.direction`, `panes.maxPerTab`, `persistent.maxAgents`, `supervision.hangWarningMinutes`, and `status.enabled` when those values are valid. Other herdr keys stay behind.

If the herdr file is missing, Pi says so and writes nothing. Without an interactive UI, the command refuses with `Refusing config write without interactive UI approval.`

### Edit config.json

From the package root:

```bash
mkdir -p ~/.pi/agent/rex-agents
cp config.json.example ~/.pi/agent/rex-agents/config.json
```

Replace each `<provider>/<model-id>` with an id from the `/rex-init` preview, or from Pi's model list. A task value is a JSON array of those strings. Order is the fallback order. Worktree launches keep the first entry only.

```json
{
  "models": {
    "default": "<provider>/<model-id>",
    "agents": {
      "scout": "<provider>/<model-id>"
    },
    "tasks": {
      "coding": ["<provider>/<model-id>"],
      "review": ["<provider>/<model-id>"],
      "recon": ["<provider>/<model-id>"],
      "qa": ["<provider>/<model-id>"],
      "architecture": ["<provider>/<model-id>"],
      "docs": ["<provider>/<model-id>"]
    },
    "tasksThinking": {
      "coding": "medium",
      "review": "high",
      "recon": "low",
      "qa": "low",
      "architecture": "high",
      "docs": "low"
    }
  }
}
```

When a launch sets `model`, that value wins. `task:<category>` uses `models.tasks.<category>`. Any other model string is a model id. When the registry returns models, ids missing from that list are dropped. If none remain, the launch fails. A comma-separated list is a fallback list. A worktree launch rejects that list. When `model` is omitted, the launch checks the role's `model` field, then `models.agents.<role>`, then the role's `task` category, then the parent session's model. A `task:` value in the role file or in `models.agents` reads `models.tasks` too. An empty category uses the parent model. `models.default` is not part of this order.

Thinking uses the launch argument when you pass one. Otherwise it uses `models.tasksThinking` for the category selected above, then the role's `thinking`, then the parent's thinking level. A model entry with `reasoning` set to `false` forces `off`, unless the launch passed `thinking` itself.

Malformed JSON throws `Malformed JSON in` plus the path. A value of the wrong type throws `Invalid config in` plus the path. An unknown top-level key is ignored.

### Trust a retained worktree session

Ordinary children unset `OSC7577_TOKEN`. Rex will not resume them. A worktree child keeps the token when `rex.resumeWorktrees` is `true`. The default is `true`. Rex resumes that Pi process only after you trust the command.

1. Run `/rex-init --resume-rules`.
2. Copy the Lua from the notification.
3. Paste it into `~/.config/rex/init.lua`.

The command does not edit `init.lua`. The snippet trusts `pi --session` with a UUID and no other arguments. The directory is the real path of the worktrees directory.

## Use the parent session

You drive the parent with slash commands, or by asking the parent model to call `rex_agent`. The parent model calls the tools. The shell has no `rex_agent` command.

A child may start another child until `spawning.maxDepth`. The default is 3. Past that depth, the launch throws `Maximum subagent nesting depth`. `scout`, `worker`, and `reviewer` set `spawning: false`, so they cannot start children. `planner` does not, so it can.

### Start a bundled role

List the roles the current directory can see:

```text
/rex-agent list
```

Start `scout`:

```text
/rex-agent scout Map where rex-agents config is loaded, and quote the function names.
```

The notification looks like `Started Rex subagent "scout" (<id>) using <model> [<thinking>] in block <blockId>.` An **Agents** window gains a block labeled `scout`. When the scout finishes, the parent receives `rex_agent_result`. `scout` sets `task` to `recon` and `auto-exit` to `true`. That maps to `mode` `task`, so the child exits. With `behavior.closeOnDone` left at `true`, the child session then shuts down.

`/rex-agent` with no task notifies `Usage: /rex-agent <role> <task>  (or /rex-agent list)`. An unknown role notifies `Role "<name>" not found`.

`worker` sets `task` to `coding`. `reviewer` sets `task` to `review`. Both exit. `planner` sets `task` to `architecture`, `auto-exit` to `false`, and `session-mode` to `lineage-only`. That maps to `mode` `interactive`. Its block stays open. The new session file records the parent session path. It does not copy the parent transcript. When you accept the plan, run `/rex-done` in that block or ask the planner to call `rex_agent_done`.

To require a check on a worker, ask the parent to pass `accept`. The command runs in the child directory:

```json
{
  "name": "tests",
  "agent": "worker",
  "model": "task:coding",
  "task": "Fix the failing unit test in test/unit/config-routing.test.ts.",
  "accept": { "run": "npm test" }
}
```

### Run /rex-plan

`/rex-plan` asks for a scout and does not pass `model`. Scout's category is `recon`, so the scout uses `models.tasks.recon` when that list exists. An empty list uses the parent model.

```text
/rex-plan Add a tested timeout to the config loader.
```

The parent model receives a prompt with four phases. Scout maps the code. The planner aligns with you in its Rex block. Workers implement the plan. A reviewer reads the diff. For parallel edits, the prompt tells the parent to give each worker a distinct `worktree.branch` and an `accept.run` command. The extension does not schedule those calls. If the parent model skips a phase, that phase does not run.

### Run /rex-iterate

```text
/rex-iterate Fix the typo in the usage heading.
```

The parent model is told to call `rex_agent` with `name` `iterate`, `fork` `true`, and `mode` `interactive`. `fork` copies the parent transcript into the child session. The mode hint and the accept hint are a second user message in that session. `interactive` suppresses the parent's stall notice and the hang notice. The child stays open until `/rex-done`. The result returns to the parent. After 5 minutes idle, the parent receives one reminder. The next reminder waits until the child is active again and then idle for another 5 minutes.

### Open a Git worktree

Run this from a Git checkout. The branch name must be new.

```text
/rex-worktree feat/readme-zh Translate the usage section.
```

The notification looks like `Opened worktree "feat/readme-zh" at <path> in Rex session <sessionId>.` Rex creates a session for that worktree. The child is forked and `mode` is `interactive`. The process arguments are `pi --session` and the session id. If you omit the task, the child is told to continue the current task, run tests, commit locally, and not push or merge.

```text
/rex-worktree list
```

Each line has the branch, status, clean or dirty state, commits ahead, Rex session id, and path.

Remove the worktree from the parent, after review. Do this from a session whose directory contains the checkout that owns the worktree. Stop or cancel a child that is still using it first.

```text
/rex-worktree remove feat/readme-zh
```

A dirty tree, untracked files, or merge conflicts refuse the removal. `--preserve` creates a WIP commit, then removes the worktree.

```text
/rex-worktree remove feat/readme-zh --preserve
```

The same actions exist as `rex_worktree_list` and `rex_worktree_remove`. `preserve` on the tool is a boolean.

### Add a role

Put one Markdown file in either directory. The first matching `name` wins.

1. `<project>/.pi/agents/<name>.md`, source `project`
2. `$PI_CODING_AGENT_DIR/agents/<name>.md`, source `global`
3. `agents/<name>.md` in this package, source `bundled`

`/rex-agent` and `rex_agent_list` read these directories on each call. You do not need to restart Pi after adding a role file.

```markdown
---
name: docs
description: Edits documentation and does not change code.
thinking: low
tools: read, grep, find, ls, edit, write
spawning: false
auto-exit: true
---

Edit only the files named in the task.
```

Set `cli` when the child should not be Pi. `{model}`, `{cwd}`, and `{task}` are replaced in `command`. `{task}` becomes a quoted `cat` of the prompt file. The program must be on `PATH` in the Rex block.

```markdown
---
name: external-review
description: Reviews a diff with another CLI.
cli: my-agent
command: my-agent --model {model} --cwd {cwd} {task}
---

Report defects with file paths.
```

`task` is `coding`, `review`, `recon`, `qa`, `architecture`, or `docs`. `thinking` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. `session-mode` is `standalone`, `lineage-only`, or `fork`. A launch can override that with `fork` `true` or `false`. `system-prompt-mode` is `append` or `replace`. `deny-tools` is a comma-separated list removed from the child. `disable-model-invocation: true` hides the role from `/rex-agent list` and from `rex_agent_list`. A role's `auto-exit` and `interactive` still map to `mode`. `auto-exit` `true` maps to `task`. `auto-exit` `false` or `interactive` `true` maps to `interactive`. A launch `mode` wins.

`resumeSessionId` on `rex_agent` is passed to `claude --resume` when the role's `cli` is `claude`.

### Send the next task to a specialist

Ask the parent to start a child with `mode` set to `specialist`. `notify` allows `rex_agent_notify` inside that child. Notices arrive in the parent as `rex_agent_status`. The parent skips a notice that arrives sooner than `persistent.noticeMinIntervalMs` (the default is 5000) or after `persistent.maxNotices` notices (the default is 50). `persistent` set to `true` still maps to `specialist` and adds one deprecation line to the launch result.

```json
{
  "name": "docs",
  "agent": "worker",
  "mode": "specialist",
  "notify": true,
  "task": "Keep the README usage section accurate."
}
```

Wait until the specialist is idle. A second `rex_agent_send` while it is working returns `rejected-busy`.

```json
{
  "name": "docs",
  "message": "Add the worktree removal errors to the README."
}
```

`rex_agent_stop` with that `name` or `id` waits until the process has exited, then releases the slot. `rex_agent_cancel` on a specialist throws and tells you to use `rex_agent_stop`.

### Interrupt, cancel, or resume

Pass `id`, or pass `name` when only one running child uses that name. If both are set, `id` is used. If neither is set, the error is `Specify either id or name to select a running subagent.`

`rex_agent_interrupt` sends Escape and leaves the block open. A non-Pi child returns an error that names its `cli`.

`rex_agent_cancel` stops an ordinary child and blocks fallback models. One cancelled `rex_agent_result` follows. A worktree cancel sends Escape and Ctrl-C and keeps the Rex session. Any other cancel closes the block. If the process is still alive after 5 seconds, the status is `unconfirmed`. Call `rex_agent_cancel` again.

`rex_agent_resume` opens a previous Pi child `.jsonl` in a new block and restores the tool policy saved beside that file. Pass `sessionPath`. Optional `message` is the follow-up prompt. `autoExit` defaults to `true`. `name` defaults to `Resume`. A managed worktree session is refused. Continue that work in the Rex session that already has the worktree.

`rex_agent_ping` is a child tool. An ordinary child exits after the ping, and the parent can resume it with `rex_agent_resume`. A specialist stays open and waits for `rex_agent_send`.

A non-interactive child that looks stalled sends `rex_agent_status`. The same channel sends one hang notice after `supervision.hangWarningMinutes` (the default is 15). Interactive children, including `/rex-iterate` and `/rex-worktree`, do not send those notices. An interactive child that stays idle for 5 minutes sends one reminder on that channel. The next reminder waits until the child is active again and then idle for another 5 minutes.

## Configuration keys

Defaults match `defaultRexAgentsConfig` and [`config.json.example`](config.json.example).

- `status.enabled` defaults to `true`. The child widget is shown only while this is `true` and a child is running.
- `rex.allowOutsideRex` defaults to `false`. `true` allows a parent that has no `REX_BLOCK`.
- `rex.oscStatus` defaults to `true`. `false` stops the child OSC 7501 records.
- `rex.resumeWorktrees` defaults to `true`. `false` makes worktree children unset `OSC7577_TOKEN` too.
- `rex.useEventStream` defaults to `true`. `false` leaves completion watching on the poll interval only.
- `panes.mode` is `grouped`, `tab`, or `split`. The default is `grouped`. `tab` opens a new Rex window per child. `split` splits from the parent block. A worktree always opens a new Rex session.
- `panes.direction` is `right` or `down`. The default is `right`.
- `panes.maxPerTab` defaults to `4`. The minimum is 1. It caps blocks in one **Agents** window.
- `behavior.closeOnDone` defaults to `true`. A launch can override it with `closeOnDone`. The child can override it again with `close` on `rex_agent_done`.
- `behavior.separateChildSessions` defaults to `false`. `true` puts child `.jsonl` files in a `rex-agents` directory under the parent session directory.
- `models.default` is optional. Launch resolution does not read it. The parent session model is the last fallback.
- `models.agents` maps a role name to one `provider/model-id`.
- `models.tasks` maps each category to an array of model ids.
- `models.tasksThinking` maps each category to a thinking level.
- `persistent.maxAgents` defaults to `3`. The minimum is 1.
- `persistent.maxNotices` defaults to `50`. The minimum is 0.
- `persistent.noticeMinIntervalMs` defaults to `5000`. The minimum is 0.
- `spawning.maxDepth` defaults to `3`. The minimum is 1.
- `supervision.pollIntervalMs` defaults to `1500`. The minimum is 200. The parent inspects Rex blocks on this interval.
- `supervision.hangWarningMinutes` defaults to `15`. The minimum is 1.
- `guidelines.launchRoster` defaults to `true`. The `rex_agent` guideline then tells the model to print a Markdown table with columns name, role, model, and worktree before a coordinated group of launches.
- `outcomeLedger` defaults to `true`. `false` stops appends to `outcomes.jsonl`.

## Run the tests

```bash
npm run typecheck
npm test
npm run test:integration
```

`npm test` runs `test/unit`. `npm run test:integration` runs `test/integration` with test concurrency 1. `npm run check` is the typecheck plus the unit tests.
