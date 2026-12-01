# pi-rex-agents

[English](README.md)

`pi-rex-agents` 是一个 [Pi](https://github.com/earendil-works/pi) 包。它在 [Rex](https://www.superlogical.com/rex/docs/) 里启动一个 child（子代理）。结果交回启动它的 parent session（父会话）。

你继续在 parent session 里输入。child 在自己的 Rex block 里运行。`rex_agent` 在 block 出现后立刻返回一个 id。结果稍后以 `rex_agent_result` 消息到达。不要 sleep。不要轮询。

这个包注册工具命名空间 `rex_agents`。别名是 `rex` 和 `subagents`。它同时加载 `skills/pi-rex-agents/SKILL.md`。这份 skill 告诉 parent 模型如何调用这些工具。

## 这个包做什么

`agents/` 里有四个 role（角色）。`scout` 只读代码树，不改文件。`reviewer` 只读 diff，不改文件。`worker` 改代码，也可以跑测试。`planner` 会留在自己的 block 里，直到它调用 `rex_agent_done`，或你运行 `/rex-done`。项目里的同名文件，或全局 agent 目录里的同名文件，会替换包内的 role。

没有 worktree 的 child 开在当前 Rex 会话里。`panes.mode` 的默认值是 `grouped`。这些 child 共用一个标题为 **Agents** 的窗口。这个窗口最多放 `panes.maxPerTab` 个 block。默认是 4。每个 **Agents** 窗口都已经放满时，下一个 child 会再开一个 **Agents** 窗口。

一个要和其他写入者并行改文件的 child，需要自己的 Git worktree。Rex 会为这个 worktree 新开一个会话，工作目录就是该 worktree。分支必须尚不存在。记录写在 `~/.pi/agent/rex-agents/worktrees.json`。worktree 启动只用列表里的第一个模型。这次启动失败后，不会再试列表中的下一个模型。

`model` 可以是单个 `provider/model-id`，可以是 `task:` 类别，也可以是逗号分隔的回退列表。类别是 `coding`、`review`、`recon`、`qa`、`architecture`、`docs`。`rex_agent_cancel` 先记下取消，再结束 child。回退模型不会启动。

`mode` 取 `task`、`interactive` 或 `specialist`。默认是 `task`。`task` 会退出，并把结果交回 parent。`interactive` 保持打开，直到 `/rex-done`，结果交回 parent。把 `mode` 设为 `specialist`，可以让同一个 child 跨任务保持打开。`rex_agent_send` 只在它空闲时送出下一条提示。`rex_agent_stop` 关闭它。同时打开的 specialist 不超过 `persistent.maxAgents`。默认是 3。`persistent` 和 `interactive` 仍然可以启动 child，结果里会多一行弃用说明。

`accept.run` 是一条 shell 命令。child 在结束前用 bash 执行它。非零退出会送回 child。child 最多重试两次。只有结果为完成时，parent 才在 child 的目录里再执行同一条命令。默认超时是 120000 毫秒。

role 的 `cli` 可以是 `pi`、`claude`、`codex`、`opencode` 或 `grok`。其他值会运行该 role 的 `command` 模板。省略 `command` 时，模板是 `{cli} --model {model} {task}`。`rex_agent_interrupt` 发送 Escape。只有 `pi` child 接受这次中断。

`/rex-plan` 和 `/rex-iterate` 不启动 child。两条命令都只把一段固定提示发给 parent 模型。这段提示要求该模型调用 `rex_agent`。

有 child 在运行时，parent 显示一个 widget。widget 有一行标题，以及每个 child 一行。把 `status.enabled` 设为 `false` 可以隐藏它。`outcomeLedger` 为 `true` 时，记录下的结果会追加到 `~/.pi/agent/rex-agents/outcomes.jsonl`。

child 的 Pi 进程会导出 `PI_PROGRAM_STATUS=1`，Rex 的程序状态因此会更新。`rex.oscStatus` 为 `true` 时，每个 child 还发布一条 OSC 7501 记录，id 是 `rex-agents/<childId>`。根记录仍归 Pi。普通 child 会去掉 `OSC7577_TOKEN`，Rex 重启后不会恢复这些 block。`rex.resumeWorktrees` 为 `true` 时，worktree child 保留这个 token。

## 安装条件

- Pi 1.7.0 或更新版本
- Node.js 22.19.0 或更新版本
- 正在运行的 Rex 服务器，并且 `rex` 在 `PATH` 上

在 Rex 里启动 Pi，这样 `REX_BLOCK` 才有值。如果 Pi 没有挂在某个 Rex block 上，把 `rex.allowOutsideRex` 设为 `true`。启动 child 仍然需要 Rex 服务器。

启动脚本把 parent 进程的 PATH 导出到 child block，然后运行 `pi`。如果要运行的 `pi` 不是这条 PATH 上的第一个 `pi`，把 `PI_BIN` 设为绝对路径。

## 从 npm 安装

安装到以后的 Pi 会话：

```bash
pi install npm:pi-rex-agents
```

`pi list` 会列出 `pi-rex-agents`。在 Rex 里启动 Pi。运行 `/rex-agent list`。通知以 `Available Rex subagent roles:` 开头。没有同名的项目文件，也没有同名的全局文件时，列表包含 `planner`、`reviewer`、`scout`、`worker`。来自包内文件的来源是 `bundled`。

要安装某一个已发布版本，在包名后加上 `@0.1.0`。`pi install npm:pi-rex-agents@0.1.0` 安装的是 `0.1.0`。

要把包写进项目文件 `.pi/settings.json`，加上 `--local`。不加 `--local` 时，Pi 写入 `~/.pi/agent/settings.json`。

要升级这次 npm 安装，运行 `pi update --extensions`。

要移除这次 npm 安装，运行 `pi remove npm:pi-rex-agents`。

要只为这一次 Pi 进程加载 npm 包，运行 `pi -e npm:pi-rex-agents`。这条命令不修改 `~/.pi/agent/settings.json`。`/rex-agent list` 的通知与上面相同。

## 从本仓库安装

在这个包的目录里运行下面的命令。

要只为这一次 Pi 进程加载这个包目录，运行：

```bash
pi -e .
```

要为以后的会话安装这个包目录，运行：

```bash
pi install .
```

`pi install .` 之后，`pi list` 会列出这个包目录。`pi remove .` 移除这次安装。加上 `--local` 会写入 `.pi/settings.json`，而不是 `~/.pi/agent/settings.json`。

`task:` 类别可以是空的。启动点名一个空类别时，使用 parent session 的当前模型。`qa` 和 `docs` 仍是合法类别，没有内置 role。

## 写入配置文件

配置文件是 `$PI_CODING_AGENT_DIR/rex-agents/config.json`。未设置 `PI_CODING_AGENT_DIR` 时，路径是 `~/.pi/agent/rex-agents/config.json`。

如果这个文件不存在，扩展读取 [`config.json.example`](config.json.example)，并且不创建用户文件。示例里的任务列表是空的。

`/rex-init` 的写入会作用到当前会话。手改的文件要等 Pi 下次加载扩展时才读入。自己改完文件后，重新启动 Pi。

### 用 /rex-init 起草模型

至少有一个 provider 已认证后，在交互式 Pi TUI 里运行。

1. 运行 `/rex-init`。
2. 阅读预览。它列出全部六个类别，每个类别有一个或多个模型 id，以及一个 thinking 级别。
3. 选择 **Approve & Write rex-agents/config.json**。

通知是 `Saved task routing config to`，后面跟着配置文件路径。

**Cancel (keep unchanged)** 不会写文件。提示停满 60 秒也不会写文件。

`/rex-init` 后面的文字会作为备注抄进预览。它们不改变选中的模型。

起草使用的是 Pi 已经拥有的模型。id 匹配 `opus`、`astra`、`sol`、`pro`、`sonnet`、`gpt-6.2` 或 `grok-4` 的模型，优先用于 `coding`、`review` 和 `architecture`。id 匹配 `flash`、`haiku`、`luna`、`mini` 或 `fast` 的模型，优先用于 `recon`、`qa` 和 `docs`。已认证模型里如果有与 coding 主模型不同的家族，`review` 会优先用它。起草写出的 thinking 是：`recon`、`qa`、`docs` 为 `low`，`coding` 为 `medium`，`review` 和 `architecture` 为 `high`。

预览出现之前，`/rex-init` 会在当前会话启用 `rex_agent_write_models`。取消预览后，这个工具仍然启用。新会话开始时它是关闭的。该工具可以改写 `models.tasks` 和 `models.tasksThinking`，写入前会要求同一次确认。

如果注册表里没有模型，Pi 会通知你先认证 provider，或直接编辑配置文件。它不会写文件。当前会话里的 `rex_agent_write_models` 仍然会启用。

### 导入已有的 herdr-agents 配置

当 `$PI_CODING_AGENT_DIR/herdr-agents/config.json` 已经存在时用这一节。默认路径是 `~/.pi/agent/herdr-agents/config.json`。

1. 运行 `/rex-init --import-herdr`。
2. 阅读预览。它写出 herdr 文件路径和 rex-agents 文件路径。
3. 选择 **Approve & Write rex-agents/config.json**。

通知是 `Saved imported configuration to`，后面跟着配置文件路径。herdr 文件不会被修改。

导入会复制 `models`。下列字段在值合法时也会复制：`panes.mode`、`panes.direction`、`panes.maxPerTab`、`persistent.maxAgents`、`supervision.hangWarningMinutes`、`status.enabled`。herdr 里的其他键留在原文件。

herdr 文件不存在时，Pi 会说明这一点，并且不写文件。没有交互式 UI 时，命令拒绝，原文是 `Refusing config write without interactive UI approval.`

### 直接编辑 config.json

在包根目录执行：

```bash
mkdir -p ~/.pi/agent/rex-agents
cp config.json.example ~/.pi/agent/rex-agents/config.json
```

把每个 `<provider>/<model-id>` 换成 `/rex-init` 预览里的 id，或 Pi 模型列表里的 id。一个任务类别的值是这些字符串组成的 JSON 数组。顺序就是回退顺序。worktree 启动只保留第一项。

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

启动时如果设置了 `model`，以它为准。`task:<category>` 使用 `models.tasks.<category>`。其他字符串是字面模型 id。注册表返回了模型时，不在该列表中的 id 会被丢掉。一个都不剩时，这次启动失败。逗号分隔的列表是回退列表。worktree 启动会拒绝这种列表。省略 `model` 时，先用 role 的 `model` 字段，然后是 `models.agents.<role>`，然后是 role 的 `task` 类别，最后是 parent session 当前模型。role 文件和 `models.agents` 里的 `task:` 同样读取 `models.tasks`。类别没有配置模型时，用 parent 模型。`models.default` 不参与这次选择。

传了 thinking 参数时用该参数。否则使用上面选中类别的 `models.tasksThinking`，然后是 role 的 `thinking`，然后是 parent 的 thinking 级别。模型信息里 `reasoning` 为 `false` 时，级别会被改成 `off`，除非这次启动自己传了 `thinking`。

JSON 格式错误会抛出 `Malformed JSON in` 加路径。类型错误会抛出 `Invalid config in` 加路径。未知的顶层键会被忽略。

### 信任被保留的 worktree 会话

普通 child 会去掉 `OSC7577_TOKEN`。Rex 不会恢复它们。`rex.resumeWorktrees` 为 `true` 时，worktree child 保留该 token。默认值是 `true`。你信任这条命令之后，Rex 才会恢复那个 Pi 进程。

1. 运行 `/rex-init --resume-rules`。
2. 从通知里复制 Lua。
3. 粘贴到 `~/.config/rex/init.lua`。

这条命令不修改 `init.lua`。片段信任 `pi --session` 加 UUID，没有其他参数。目录是 worktrees 目录的真实路径。

## 使用 parent session

用斜杠命令驱动 parent，或者让 parent 模型去调用 `rex_agent`。parent 模型调用这些工具。shell 里没有 `rex_agent` 这条命令。

child 可以再启动 child，直到 `spawning.maxDepth`。默认是 3。超过这个深度时，启动抛出 `Maximum subagent nesting depth`。`scout`、`worker`、`reviewer` 设置了 `spawning: false`，所以它们不能再启动 child。`planner` 没有这项限制，所以它可以。

### 启动一个内置角色

列出当前目录能看见的 role：

```text
/rex-agent list
```

启动 `scout`：

```text
/rex-agent scout Map where rex-agents config is loaded, and quote the function names.
```

通知类似 `Started Rex subagent "scout" (<id>) using <model> [<thinking>] in block <blockId>.`。**Agents** 窗口里会出现一个标题为 `scout` 的 block。scout 结束后，parent 收到 `rex_agent_result`。`scout` 的 `task` 是 `recon`，`auto-exit` 是 `true`。这映射到 `mode` `task`，所以 child 会退出。`behavior.closeOnDone` 保持 `true` 时，child 会话随后关闭。

`/rex-agent` 不带任务时，通知是 `Usage: /rex-agent <role> <task>  (or /rex-agent list)`。未知 role 的通知是 `Role "<name>" not found`。

`worker` 的 `task` 是 `coding`。`reviewer` 的 `task` 是 `review`。它们都会退出。`planner` 的 `task` 是 `architecture`，`auto-exit` 是 `false`，`session-mode` 是 `lineage-only`。这映射到 `mode` `interactive`。它的 block 保持打开。新会话文件记下 parent session 路径。它不复制 parent 对话记录。你接受计划后，在那个 block 里运行 `/rex-done`，或让 planner 调用 `rex_agent_done`。

要给 worker 加一道检查，让 parent 传入 `accept`。命令在 child 的目录里执行：

```json
{
  "name": "tests",
  "agent": "worker",
  "model": "task:coding",
  "task": "Fix the failing unit test in test/unit/config-routing.test.ts.",
  "accept": { "run": "npm test" }
}
```

### 运行 /rex-plan

`/rex-plan` 会请求 scout，并且不传 `model`。scout 的类别是 `recon`。`models.tasks.recon` 有模型时用那个列表。列表为空时使用 parent 模型。

```text
/rex-plan Add a tested timeout to the config loader.
```

parent 模型收到一段含四个阶段的提示。scout 摸清代码。planner 在自己的 Rex block 里和你对齐。worker 实现计划。reviewer 阅读 diff。对于并行修改，这段提示要求 parent 给每个 worker 不同的 `worktree.branch`，并带上 `accept.run`。扩展本身不安排这些调用。parent 模型如果跳过某个阶段，那个阶段就不会运行。

### 运行 /rex-iterate

```text
/rex-iterate Fix the typo in the usage heading.
```

parent 模型被要求调用 `rex_agent`，其中 `name` 为 `iterate`，`fork` 为 `true`，`mode` 为 `interactive`。`fork` 把 parent 对话记录复制进 child 会话。模式提示和 accept 提示作为会话里的第二条用户消息补上。`interactive` 关掉 parent 的停滞通知和长时间运行通知。child 保持打开，直到 `/rex-done`。结果回到 parent。空闲 5 分钟后，parent 收到一条提醒。下一条提醒要等 child 再次活跃，然后再空闲 5 分钟。

### 打开一个 Git worktree

在一个 Git 检出里运行。分支名必须是新的。

```text
/rex-worktree feat/readme-zh Translate the usage section.
```

通知类似 `Opened worktree "feat/readme-zh" at <path> in Rex session <sessionId>.`。Rex 为这个 worktree 创建一个会话。child 是 fork 出来的，`mode` 是 `interactive`。进程参数是 `pi --session` 和会话 id。省略任务时，child 会被告知继续当前任务、运行测试、在本地提交，并且不要 push 或 merge。

```text
/rex-worktree list
```

每一行包含分支、状态、干净或脏、超前的提交数、Rex session id 和路径。

审查之后，从 parent 删除 worktree。所在会话的目录必须包含拥有该 worktree 的检出。如果还有 child 在使用它，先停止或取消那个 child。

```text
/rex-worktree remove feat/readme-zh
```

工作区有未提交改动、未跟踪文件或合并冲突时，删除会被拒绝。`--preserve` 会先做一个 WIP 提交，再删除 worktree。

```text
/rex-worktree remove feat/readme-zh --preserve
```

同样的动作也可以用工具 `rex_worktree_list` 和 `rex_worktree_remove`。工具上的 `preserve` 是布尔值。

### 添加一个角色

把一个 Markdown 文件放到下面任一目录。同名时，先匹配到的 `name` 胜出。

1. `<project>/.pi/agents/<name>.md`，来源 `project`
2. `$PI_CODING_AGENT_DIR/agents/<name>.md`，来源 `global`
3. 本包的 `agents/<name>.md`，来源 `bundled`

`/rex-agent` 和 `rex_agent_list` 每次调用都会读这些目录。添加 role 文件后不必重启 Pi。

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

child 不是 Pi 时再设置 `cli`。`command` 里的 `{model}`、`{cwd}`、`{task}` 会被替换。`{task}` 变成对提示文件执行 `cat` 的带引号命令。该程序必须在 Rex block 的 `PATH` 上。

```markdown
---
name: external-review
description: Reviews a diff with another CLI.
cli: my-agent
command: my-agent --model {model} --cwd {cwd} {task}
---

Report defects with file paths.
```

`task` 取 `coding`、`review`、`recon`、`qa`、`architecture` 或 `docs`。`thinking` 取 `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。`session-mode` 取 `standalone`、`lineage-only` 或 `fork`。启动时可以用 `fork` 的 `true` 或 `false` 覆盖它。`system-prompt-mode` 取 `append` 或 `replace`。`deny-tools` 是从 child 移除的逗号分隔列表。`disable-model-invocation: true` 会把这个 role 从 `/rex-agent list` 和 `rex_agent_list` 里隐藏。role 的 `auto-exit` 和 `interactive` 仍映射到 `mode`。`auto-exit` 为 `true` 映射到 `task`。`auto-exit` 为 `false` 或 `interactive` 为 `true` 映射到 `interactive`。启动参数 `mode` 优先。

role 的 `cli` 为 `claude` 时，`rex_agent` 的 `resumeSessionId` 会传给 `claude --resume`。

### 给 specialist 发送下一个任务

让 parent 启动 `mode` 为 `specialist` 的 child。`notify` 允许这个 child 内部使用 `rex_agent_notify`。通知以 `rex_agent_status` 到达 parent。间隔短于 `persistent.noticeMinIntervalMs` 的通知会被 parent 跳过，默认是 5000 毫秒。超过 `persistent.maxNotices` 条之后也会被跳过，默认是 50。`persistent` 为 `true` 仍映射到 `specialist`，并在启动结果里加一行弃用说明。

```json
{
  "name": "docs",
  "agent": "worker",
  "mode": "specialist",
  "notify": true,
  "task": "Keep the README usage section accurate."
}
```

等到 specialist 空闲。它还在工作时再次 `rex_agent_send`，会返回 `rejected-busy`。

```json
{
  "name": "docs",
  "message": "Add the worktree removal errors to the README."
}
```

用该 `name` 或 `id` 调用 `rex_agent_stop`。它会等到进程退出，然后释放名额。对 specialist 调用 `rex_agent_cancel` 会抛错，并要求改用 `rex_agent_stop`。

### 中断、取消或恢复

传入 `id`。如果只有一个正在运行的 child 使用该名字，也可以传入 `name`。两者都传时使用 `id`。都不传时，错误是 `Specify either id or name to select a running subagent.`

`rex_agent_interrupt` 发送 Escape，block 保持打开。非 Pi child 会返回一条点名其 `cli` 的错误。

`rex_agent_cancel` 停止一个普通 child，并阻止回退模型。随后有一条取消的 `rex_agent_result`。对 worktree 的取消会发送 Escape 和 Ctrl-C，并保留 Rex 会话。其他取消会关闭 block。如果 5 秒后进程仍在，状态是 `unconfirmed`。再调用一次 `rex_agent_cancel`。

`rex_agent_resume` 在新 block 里打开以前的 Pi child `.jsonl`，并恢复保存在该文件旁的工具策略。传入 `sessionPath`。可选的 `message` 是后续提示。`autoExit` 默认为 `true`。`name` 默认为 `Resume`。托管的 worktree 会话会被拒绝。继续那份工作应回到已经持有该 worktree 的 Rex 会话。

`rex_agent_ping` 是 child 工具。普通 child 在 ping 之后退出，parent 可以用 `rex_agent_resume` 恢复它。specialist 保持打开，并等待 `rex_agent_send`。

看起来停滞的非 interactive child 会发送 `rex_agent_status`。同一通道会在 `supervision.hangWarningMinutes` 之后发送一条长时间运行通知，默认是 15 分钟。interactive child 不发送这些通知，包括 `/rex-iterate` 和 `/rex-worktree` 启动的 child。interactive child 空闲 5 分钟后，同一通道发送一条提醒。下一条提醒要等 child 再次活跃，然后再空闲 5 分钟。

## 配置项

默认值与 `defaultRexAgentsConfig` 和 [`config.json.example`](config.json.example) 一致。

- `status.enabled` 默认为 `true`。只有它为 `true` 且有 child 在运行时才显示 widget。
- `rex.allowOutsideRex` 默认为 `false`。`true` 允许没有 `REX_BLOCK` 的 parent。
- `rex.oscStatus` 默认为 `true`。`false` 停止 child 的 OSC 7501 记录。
- `rex.resumeWorktrees` 默认为 `true`。`false` 时 worktree child 也会去掉 `OSC7577_TOKEN`。
- `rex.useEventStream` 默认为 `true`。`false` 时完成检测只靠轮询间隔。
- `panes.mode` 取 `grouped`、`tab` 或 `split`。默认是 `grouped`。`tab` 为每个 child 新开一个 Rex 窗口。`split` 从 parent block 分出一块。worktree 总是新开一个 Rex 会话。
- `panes.direction` 取 `right` 或 `down`。默认是 `right`。
- `panes.maxPerTab` 默认为 `4`。最小是 1。它限制一个 **Agents** 窗口里的 block 数。
- `behavior.closeOnDone` 默认为 `true`。单次启动可以用 `closeOnDone` 覆盖。child 还可以在 `rex_agent_done` 上用 `close` 再覆盖一次。
- `behavior.separateChildSessions` 默认为 `false`。`true` 时，child 的 `.jsonl` 放在 parent 会话目录下的 `rex-agents` 目录里。
- `models.default` 可选。启动解析不读取它。最后的回退是 parent session 的模型。
- `models.agents` 把 role 名映射到一个 `provider/model-id`。
- `models.tasks` 把每个类别映射到模型 id 数组。
- `models.tasksThinking` 把每个类别映射到一个 thinking 级别。
- `persistent.maxAgents` 默认为 `3`。最小是 1。
- `persistent.maxNotices` 默认为 `50`。最小是 0。
- `persistent.noticeMinIntervalMs` 默认为 `5000`。最小是 0。
- `spawning.maxDepth` 默认为 `3`。最小是 1。
- `supervision.pollIntervalMs` 默认为 `1500`。最小是 200。parent 按这个间隔检查 Rex block。
- `supervision.hangWarningMinutes` 默认为 `15`。最小是 1。
- `guidelines.launchRoster` 默认为 `true`。此时 `rex_agent` 的指南要求模型在一组配合启动之前，打印一张 Markdown 表，列是 name、role、model、worktree。
- `outcomeLedger` 默认为 `true`。`false` 停止向 `outcomes.jsonl` 追加。

## 运行测试

```bash
npm run typecheck
npm test
npm run test:integration
```

`npm test` 运行 `test/unit`。`npm run test:integration` 以测试并发数 1 运行 `test/integration`。`npm run check` 是类型检查加上单元测试。
