# pi-rex-agents

[English](README.md)

pi-rex-agents 在 Rex 里启动一个子编码代理，并把结果交回启动它的 Pi 会话。

## 先跑一次

1. 安装这个包。

```bash
pi install npm:pi-rex-agents
```

2. 在 Rex 里启动 Pi。
3. 让 scout 查看仓库里的一个位置。

```text
/rex-agent scout Where is the config loaded?
```

父会话收到一条已完成的结果。 <!-- behavior: literal pi is the stub that was only on the parent PATH -->

```text
✓ scout (scout) · <model> [<thinking>] · <duration>
<一行摘要>
Ctrl+O to expand · id=<id>
```

## 概念

### 角色

角色是一个 Markdown 文件。它给子代理命名，并选定任务类别。

内置角色是 scout、worker、reviewer 和 planner。它们的类别依次是 recon、coding、review 和 architecture。

项目里的同名文件会替换包内角色。项目里没有同名文件时，全局文件会替换包内角色。

scout 阅读代码树。reviewer 阅读 diff。worker 修改代码。planner 保持打开，直到你结束这个 planner。

### task、interactive 和 specialist

`task` 是默认值。子代理退出，父会话收到结果。

`interactive` 保持打开。在那个子代理里运行 `/rex-done`。结果回到父会话。

`specialist` 跨任务保持打开。

如果你设置了 `persistent` 或 `interactive`，又没有设置 `mode`，这次启动仍会运行，结果里会多一行弃用说明。

### worktree

worktree 子代理有自己的 Git 检出，并打开一个新的 Rex 会话。

在一个 Git 检出里创建 worktree。删除脏的 worktree 时，如果这次删除没有保留 WIP 提交，检出会被留下。

## 常用任务

### 查看正在运行的子代理

运行 `/rex-agents`。

列表里包含正在运行的子代理名称。 <!-- behavior: /rex-agents text includes a running child's name -->

### 结束 interactive 子代理

widget 只对 interactive 子代理显示 `Finish with /rex-done. The result returns to the parent.`。 <!-- behavior: shows the finish line only for an interactive child -->

在那个子代理里运行 `/rex-done`。

`/rex-done` 记下的完成记录与 `rex_agent_done` 相同，包含你传入的摘要。 <!-- behavior: writes the same completion sidecar as rex_agent_done -->

accept 检查失败时，`/rex-done` 拒绝结束。 <!-- behavior: refuses completion when the accept check fails -->

interactive 子代理空闲 5 分钟后发送一条提醒。下一条提醒要等它再次活跃。 <!-- behavior: reminds once per idle stretch and waits for the child to be active again -->

### 选择模型

运行 `/rex-init`。

herdr 配置可以导入时，`/rex-init` 会先询问是否导入，然后才逐个类别起草。 <!-- behavior: asks to import a herdr file before drafting categories -->

取消后，配置文件和当前启用的工具都不变。 <!-- behavior: cancel leaves the config file and the active tool list unchanged -->

你批准写入之后，通知会写出 scout 和 worker 的模型。 <!-- behavior: reports scout and worker models after a write -->

加上 `--draft` 会跳过 herdr 导入。 <!-- behavior: skips the herdr import when --draft is set -->

选择 **Let the model draft**。

这个选择会启用 `rex_agent_write_models`，并且不写文件。 <!-- behavior: enables rex_agent_write_models only when the user lets the model draft -->

### 检查这项安装

运行 `/rex-doctor`。

报告会指出损坏的配置字段，并打印账本的最后五行。 <!-- behavior: names the broken field from /rex-doctor and prints the last five ledger lines -->

在 Rex 之外启动会失败，错误的最后一行是 `/rex-doctor`。 <!-- behavior: a failed launch ends with /rex-doctor -->

### 规划一次改动

运行 `/rex-plan`，并写上目标。

scout、这次 plan 启动和 `rex_agent` 会选中同一个 recon 模型。 <!-- behavior: selects one recon model for scout, the plan launch, and rex_agent -->

## 参考

### 配置文件

配置文件是 Pi agent 目录里的 `rex-agents/config.json`。`PI_CODING_AGENT_DIR` 用来选定这个目录。

缺少的文件不会被创建。你的文件不存在，并且包内示例存在时，扩展会读取示例。格式错误的文件会加载默认值，错误信息会写出文件路径。未知键会在启动时产生警告。之后的写入会把未知键留在文件里。

扩展会在下一次启动子代理之前重新读取文件。重新读取后无法解析的文件会保留上一份有效配置。

`/rex-init` 第一次写入的文件只包含 `models`。解析会跳过 `models.default`。类别没有配置模型时，使用父会话的模型。`task:recon` 会选用 recon 列表。

`panes.mode` 为 `grouped` 时，子代理共用一个 Agents 窗口，直到达到 `panes.maxPerTab` 个 block。下一个子代理会再打开一个 Agents 窗口。

### 默认值

<!-- config-reference -->
- `status.enabled` 是 `true`。
- `rex.allowOutsideRex` 是 `false`。
- `rex.oscStatus` 是 `true`。
- `rex.resumeWorktrees` 是 `true`。
- `rex.useEventStream` 是 `true`。
- `panes.mode` 是 `grouped`。
- `panes.direction` 是 `right`。
- `panes.maxPerTab` 是 `4`。
- `behavior.closeOnDone` 是 `true`。
- `behavior.separateChildSessions` 是 `false`。
- `models.agents` 是 `{}`。
- `models.tasks` 是 `{}`。
- `models.tasksThinking` 是 `{}`。
- `persistent.maxAgents` 是 `3`。
- `persistent.maxNotices` 是 `50`。
- `persistent.noticeMinIntervalMs` 是 `5000`。
- `spawning.maxDepth` 是 `3`。
- `supervision.pollIntervalMs` 是 `1500`。
- `supervision.hangWarningMinutes` 是 `15`。
- `guidelines.launchRoster` 是 `true`。
- `outcomeLedger` 是 `true`。
<!-- config-reference -->

### PI_BIN 和 PATH

启动脚本会导出父进程的 PATH。然后它运行命令。

非 worktree 子代理在你设置了 `PI_BIN` 时运行它。否则运行 `pi`。worktree 子代理运行 `pi --session` 和会话 id。

PATH 上找不到 `pi` 时，`/rex-doctor` 的最后一行是 `export PI_BIN="$(command -v pi)"`。`PI_BIN` 指向不存在的文件时，`/rex-doctor` 的最后一行是 `unset PI_BIN`。

### 恢复规则

运行 `/rex-init --resume-rules`。

把 Lua 粘贴到 `~/.config/rex/init.lua`。

这条命令会打印规则。它不写配置文件，也不启用写入工具。

规则信任 `pi --session` 和一个 UUID，没有 flags。目录是 worktrees 目录。

复制出来的 worktree 恢复命令是 `pi --session` 和会话 UUID。

### 导入 herdr

herdr 文件是 Pi agent 目录里的 `herdr-agents/config.json`。

导入会复制 `models`。值合法时，它还会复制 `panes`、`persistent.maxAgents`、`supervision.hangWarningMinutes` 和 `status.enabled`。herdr 文件不会被修改。

### 外部 CLI

角色可以把 `cli` 设为 `claude`、`codex`、`opencode` 或 `grok`。其他名称会运行该角色的 `command` 模板。省略 `command` 时，模板是 `{cli} --model {model} {task}`。

这个程序在启动脚本导出的 PATH 上运行。

### 正在运行的子代理

`/rex-agents` 面板可以聚焦 block、中断当前回合、停止这次运行，或复制恢复命令。

`/rex-plan` 的提示会依次要求 scout、planner、worker 和 reviewer。

### OSC、token 和结果账本

子代理会去掉 `OSC7577_TOKEN`，除非它是 worktree 子代理，并且 `rex.resumeWorktrees` 为 true。

子代理状态记录的 id 位于 `rex-agents/` 之下。跟踪器不写 Pi 的根记录。

`outcomeLedger` 把每个结果追加为 `outcomes.jsonl` 里的一行 JSON。文件存在时，`/rex-doctor` 打印最后五行。默认是开启的。第一次写入配置时不会保存这个键。
