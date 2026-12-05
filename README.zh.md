# pi-rex-agents

[English](README.md)

## 快速开始

运行 `pi install npm:pi-rex-agents` 安装，在 Rex 中启动 Pi，然后输入：

```text
/rex-agent scout 配置在哪里加载？
```

子代理在 Rex 窗格中运行，结果会自动返回父会话。使用 `/rex-doctor` 检查 Rex 连接、Pi 程序、配置和角色模型。

## 核心概念

- **角色。** `scout` 负责调查，`planner` 负责设计，`worker` 负责编码，`reviewer` 负责审查。角色定义使用 Markdown，查找顺序为项目的 `.pi/agents`、Pi 代理目录下的 `agents`、最后是内置角色。文件头可指定工具、技能和默认值，正文为非完整上下文派生任务提供角色提示词。
- **模式。** `task` 是默认模式，在任务完成后自动报告。`interactive` 会保持打开，直到执行 `/rex-done` 或 `rex_agent_done`。内置 `planner` 默认使用交互模式。失败的窗格会保留以便排查。
- **托管 Git 工作树。** 工作树任务使用新分支、独立检出目录和专用 Rex 会话。清理前先审查结果。只能移除未在执行任务的工作树，且父会话的当前目录必须包含主检出目录。使用 `preserve: true` 或 `--preserve` 可先提交未保存的改动。移除工作树会保留分支。
- **验收检查。** 传入 `accept: { run: "npm test", timeoutMs: 120000 }` 后，子代理在完成前检查，父代理在成功完成后从子代理工作目录独立复查。`timeoutMs` 设置父代理的验收超时。

## 工具

| 父工具 | 用途 |
| --- | --- |
| `rex_agent` | 异步启动子代理，或用 `resumeSession` 恢复之前的会话。 |
| `rex_agent_list` | 查看可用角色、正在运行的子代理和托管工作树。 |
| `rex_agent_stop` | 通过 `id` 或唯一 `name` 选择子代理。`scope: "turn"` 发送 Escape 并保留窗格，`scope: "run"` 取消运行。 |
| `rex_worktree_remove` | 按 `target`（分支、路径、工作树 ID 或 Rex 会话 ID）移除托管工作树，可选 `preserve`。 |

`rex_agent` 接受 `name`、`task`、`agent`、`model`、`thinking`、`mode`、`fork`、`cwd`、`worktree`、`accept` 和 `resumeSession`。新任务需要 `task`。`fork: true` 继承父会话记录，`worktree: { branch, base? }` 创建独立工作树。恢复时会应用 `.policy.json` 中保存的限制，`task` 可作为后续提示。托管工作树应在保留的 Rex 会话内继续。

子代理可调用 `rex_agent_done({ summary?, close? })` 报告完成，或调用 `rex_agent_ping({ message })` 请求父代理指导后退出。收到进一步信息后，可用 `rex_agent({ resumeSession, task })` 恢复普通子会话。

## 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/rex-agent <role> <task>` 或 `/rex-agent list` | 启动指定角色或显示概览。 |
| `/rex-agents` | 列出子代理，可聚焦窗格、中断回合、停止运行或复制手动恢复命令。 |
| `/rex-worktree <branch> [task]` | 在新工作树中派生交互式子代理。 |
| `/rex-worktree list` 或 `/rex-worktree remove <target> [--preserve]` | 查看或清理托管工作树。 |
| `/rex-init` | 为角色选择已认证的模型并确认写入配置。 |
| `/rex-doctor` | 检查 Rex、Pi、配置和角色模型。 |

在子代理中运行 `/rex-done [summary]` 可报告完成，窗格按配置决定是否关闭。

## `config.json`

配置位于 Pi 代理目录（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）下的 `rex-agents/config.json`，默认值见 [config.json.example](config.json.example)。

| 部分 | 默认值和选项 |
| --- | --- |
| `status` | `enabled: true` 显示父会话的运行状态组件。 |
| `rex` | `allowOutsideRex: false` 要求在 Rex 中启动 Pi。设置为 `true` 可从 Rex 外连接已有会话。 |
| `panes` | `mode: "grouped"` 让子代理共享 Agents 窗口，也可用 `"tab"` 或 `"split"`。`direction: "right"` 也可设为 `"down"`。`maxPerTab: 4` 限制每个分组窗口的窗格数。 |
| `behavior` | `closeOnDone: true` 默认关闭成功完成的普通子代理窗格。 |
| `spawning` | `maxDepth: 3` 限制新任务的派生深度。 |
| `models` | 默认为 `{}`。可将角色映射到 `"provider/model-id"` 或 `{ "model": "provider/model-id", "thinking": "high" }`。 |

模型优先级依次为显式 `model`、角色文件头、`models.<role>`、父会话。思考级别依次取显式 `thinking`、配置中的角色偏好、角色文件头、父会话。缺少文件时使用默认值，配置编辑无效时当前会话保留最近一次有效配置。
