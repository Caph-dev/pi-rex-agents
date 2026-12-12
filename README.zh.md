# pi-rex-agents

[English](README.md)

## 快速开始

运行 `pi install npm:pi-rex-agents` 安装，在 Rex 中启动 Pi，然后输入：

```text
/rex-agent scout 配置在哪里加载？
```

子代理在 Rex 窗格中运行，结果会自动返回父会话。使用 `/rex-doctor` 检查 Rex 连接、Pi 程序、配置、角色文件和实际生效模型。

## 核心概念

- **角色。** `scout` 负责调查，`planner` 负责设计，`worker` 负责编码，`reviewer` 负责审查。角色定义使用 Markdown，查找顺序为项目的 `.pi/agents`、Pi 代理目录下的 `agents`、最后是内置角色。文件头可指定工具、技能和默认值，正文为非 `fork` 派生任务提供角色提示词。设置 `disable-model-invocation: true` 会对模型隐藏该角色，并阻止通过 `rex_agent` 启动或恢复（仍可通过 `/rex-agent <role> <task>` 手动启动）。
- **模式。** `task` 是默认模式，任务收敛后自动报告。`interactive` 会保持打开，直到执行 `/rex-done` 或 `rex_agent_done`。任何未写入显式完成报告就退出的子代理都会被判定为 `failed`，失败的窗格会保留以便排查。内置 `planner` 默认使用交互模式。
- **托管 Git 工作树。** 工作树任务会创建新分支、独立检出目录和专用 Rex 会话，完成后保留 Pi 进程以便直接跟进。清理前先审查改动并退出该窗格中的 Pi。移除前会校验无活跃子代理占用（含指向该目录的普通子代理）、对应 Rex 窗格进程已退出、检出目录仍在预期分支上，且父会话目录包含主检出目录。使用 `preserve: true` 或 `--preserve` 可先将未保存改动提交到该分支。移除工作树会保留分支。
- **验收检查。** 传入 `accept: { run: "npm test", timeoutMs: 120000 }` 后，子代理在完成前检查（最多自动修复重试 2 次），父代理在子代理完成后从其工作目录独立复查（使用可信、可重复执行的命令）。若验收失败或超时，任务标记为 `failed` 并保留窗格。

## 工具

| 父工具 | 用途 |
| --- | --- |
| `rex_agent` | 异步启动子代理，或用 `resumeSession` 恢复普通历史会话。 |
| `rex_agent_list` | 查看可用角色、正在运行的子代理和托管工作树。 |
| `rex_agent_stop` | 通过 `id` 或唯一 `name` 选择子代理。`scope: "turn"` 发送 Escape 中断请求并保留窗格，`scope: "run"` 取消运行。 |
| `rex_worktree_remove` | 按唯一 `target`（分支、路径、工作树 ID 或 Rex 会话 ID）移除未在使用的托管工作树，可选 `preserve`。 |

新任务需要 `task`；`fork: true` 复制有效的父会话记录（且不注入角色正文提示词）；`worktree: { branch, base? }` 创建独立工作树。使用 `resumeSession` 恢复时会应用 `.policy.json` 中保存的工具限制、原始会话 `cwd` 与 `mode`；除 `mode: "interactive"` 外需要提供后续 `task`，并拒绝传入新启动参数（`agent`、`model`、`thinking`、`fork`、`worktree`）、修改 `cwd`、恢复隐藏角色、托管工作树或仍在运行中的会话。

子代理可调用 `rex_agent_done({ summary? })` 报告完成，以及 `rex_agent_ping({ message })` 请求协助。普通子代理调用 `rex_agent_ping` 后会退出，由父代理通过 `rex_agent({ resumeSession, task })` 继续；托管工作树中的子代理调用 `rex_agent_ping` 会通知父代理并暂停自动完成，等待在该工作树窗格中协作解决后用 `/rex-done` 或 `rex_agent_done` 结束。

## 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/rex-agent <role> <task>` | 启动指定角色。 |
| `/rex-agents` | 查看角色、运行中子代理和托管工作树；可聚焦窗格、中断回合或停止运行。 |
| `/rex-worktree <branch> [task]` | 在新工作树中打开交互式子代理（除非明确要求，不会默认自动提交）。 |
| `/rex-worktree list` 或 `/rex-worktree remove <target> [--preserve]` | 查看或清理托管工作树。 |
| `/rex-init` | 交互式更新角色模型，保留已有偏好、未知字段与角色文件头固定的模型。 |
| `/rex-doctor` | 检查 Rex、Pi、配置、角色文件和实际生效模型。 |

在子代理窗格中运行 `/rex-done [summary]` 可报告完成。

## `config.json`

配置位于 Pi 代理目录（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）下的 `rex-agents/config.json`。大多数场景只需配置 `models`（示例见 [config.json.example](config.json.example)）：

```json
{
  "models": {
    "scout": "provider/fast-model",
    "worker": { "model": "provider/coding-model", "thinking": "high" }
  }
}
```

模型优先级依次为显式 `model`、角色文件头、`models.<role>`、父会话。思考级别依次取显式 `thinking`、配置中的角色偏好、角色文件头、父会话（非推理模型上的继承思考级别会自动降为 `off`）。缺少文件时使用默认值，配置编辑无效时当前会话保留最近一次有效配置。

### 高级选项

| 部分 | 默认值和选项 |
| --- | --- |
| `status` | `enabled: true` 显示父会话的运行状态组件。 |
| `rex` | `allowOutsideRex: false` 要求在 Rex 中启动 Pi；设为 `true` 可从 Rex 外连接。 |
| `panes` | `mode: "grouped"` 让子代理共享 Agents 窗口（也支持 `"tab"`、`"split"`）；`direction: "right"`（或 `"down"`）；`maxPerTab: 4`。 |
| `behavior` | `closeOnDone: true` 默认关闭成功完成的普通子代理窗格。 |
| `spawning` | `maxDepth: 2` 限制新任务的派生深度。 |
