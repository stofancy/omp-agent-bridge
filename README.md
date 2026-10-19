# omp-codex-bridge

omp 扩展：把 OpenAI Codex CLI 作为可以双向沟通的后台子代理。

扩展启动 `codex app-server`（基于 stdio 的 JSON-RPC），每个 Codex 会话对应 app-server 里的一个 thread。Codex 使用它自己的工具、沙箱、`~/.codex` 配置和 skills。

## 功能

omp 侧工具：

| 工具 | 作用 |
|---|---|
| `codex_start` | 启动 Codex 会话，在后台执行任务，立即返回 `session_id` |
| `codex_send` | Codex 运行时把消息插入当前这一轮（`turn/steer`）；空闲时在同一会话开新一轮；也可续接 omp 重启前的会话（`thread/resume`） |
| `codex_stop` | 中断当前这一轮（`turn/interrupt`），会话保留 |
| `codex_status` | 查看会话状态、最后一条回复和改动文件 |

Codex 侧工具：

| 工具 | 作用 |
|---|---|
| `ask_omp` | Codex 向 omp 提问。扩展用 omp 的 `ctx.runEphemeralTurn` 让 omp 的模型带着当前对话上下文回答，回答以文本返回给 Codex |

Codex 每轮结束后，最终回复和 Codex 通过补丁（`fileChange`）改动的文件以 `aside` 消息送回 omp 对话；Codex 用 shell 命令改的文件不会出现在列表里。Codex 的提问和 omp 的回答以 `nextTurn` 消息记录进 omp 对话。

## 行为约定

- 每个 omp 会话最多一个 `codex app-server` 进程，第一次调用时启动，omp 会话结束时结束。
- 权限只由 `sandbox` 决定：`read-only`（默认）或 `workspace-write`。`approvalPolicy` 固定为 `never`；万一 Codex 仍发来审批请求，扩展一律拒绝并通知 omp。
- MCP elicitation 一律拒绝；Codex 的 `request_user_input` 转给 omp 回答。
- 只在 omp 主会话可用，omp 的子代理调用会报错。
- `ask_omp` 每次提问都会让 omp 的模型读取一次完整的主会话上下文，费用随主会话长度增长。

## 安装

```bash
ln -s ~/workspaces/omp-codex-bridge ~/.omp/agent/extensions/codex-bridge
```

新开的 omp 会话自动加载。需要本机已安装并登录 `codex` CLI。

## 依赖的实验接口

`dynamicTools`（`ask_omp` 依赖它）属于 Codex app-server 的 experimental API，扩展在 `initialize` 时设置 `capabilities.experimentalApi: true`。Codex 升级后协议可能变化。开发时验证的版本：codex-cli 0.163.0、omp 18.12.2。

## 开发

```bash
bun install
bun run typecheck
```

类型检查通过 `tsconfig.json` 的 `paths` 指向全局安装的 `@oh-my-pi/pi-coding-agent`。
