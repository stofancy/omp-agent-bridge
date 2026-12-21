# omp-agent-bridge

[omp（oh-my-pi）](https://github.com/can1357/oh-my-pi) 扩展：把外部编码代理 CLI 作为 omp 的后台子代理，并让双方在运行中互相沟通。

当前支持 [OpenAI Codex CLI](https://github.com/openai/codex)。

## 为什么需要它

omp 自带的子代理（`task`）运行的都是 omp 自己的代理循环，只能换模型和提示词，不能换成另一个 CLI。想让 Codex CLI 本身（它自己的工具、沙箱、`~/.codex` 配置和 skills）替 omp 干活，就需要一个桥接层。

`codex exec` 只能一来一回：交任务、等结果。本扩展改用 `codex app-server`（JSON-RPC over stdio），所以：

- Codex 在后台运行，omp 不用等它，可以继续做别的事；
- omp 可以在 Codex 运行中插话、中断、追加任务；
- Codex 可以在运行中向 omp 提问，omp 带着它和用户的完整对话上下文回答；
- Codex 每做完一轮，结果自动送回 omp 的对话。

## 工作方式

```mermaid
sequenceDiagram
  participant U as 用户
  participant O as omp
  participant B as omp-agent-bridge
  participant C as codex app-server
  U->>O: 让 Codex 修复 X
  O->>B: codex_start(prompt, sandbox)
  B->>C: thread/start + turn/start
  B-->>O: 立即返回 session_id
  C->>B: ask_omp("用户要的是 A 还是 B？")
  B->>O: 附加问答（带当前对话上下文，不写入历史）
  O-->>B: 回答
  B-->>C: 回答文本
  O->>B: codex_send("另外也处理 Y")
  B->>C: turn/steer
  C->>B: turn/completed
  B->>O: 本轮结果（aside 消息）
```

## 安装

前提：

- omp 已安装；
- `codex` CLI 已安装并登录（`codex login`）。

```bash
git clone https://github.com/stofancy/omp-agent-bridge.git ~/workspaces/omp-agent-bridge
ln -s ~/workspaces/omp-agent-bridge ~/.omp/agent/extensions/agent-bridge
```

新开的 omp 会话会自动加载。运行时不需要 `bun install`，那只用于开发时的类型检查。

## 用法

直接用自然语言告诉 omp 即可，omp 会调用对应的工具。

只读分析（默认沙箱 `read-only`，Codex 不能改文件）：

```
用 codex_start 让 Codex 分析 backend/ 的订单状态流转，列出所有状态和触发条件。
```

让 Codex 改代码（必须明确允许写）：

```
用 codex_start，sandbox 用 workspace-write，cwd 设为 ~/workspaces/web-admin：
修复 token 过期后登录页不跳转的问题，改完运行 npm test，最后列出改了哪些文件。
```

运行中补充要求：

```
给刚才那个 Codex 会话发消息：顺便把相关单元测试补上。
```

中断与续接：

```
中断那个 Codex 会话。
用 codex_send 续接 session_id 01a1…，sandbox 用 workspace-write，继续完成剩下的部分。
```

## 工具

omp 侧：

| 工具 | 作用 |
|---|---|
| `codex_start` | 启动 Codex 会话，在后台执行任务，立即返回 `session_id`。参数：`prompt`、`cwd`、`sandbox`、`model`、`effort` |
| `codex_send` | Codex 运行中时把消息插入当前这一轮（`turn/steer`）；空闲时在同一会话开新一轮；也能续接 omp 重启前的会话（`thread/resume`），这时用 `sandbox` 指定权限 |
| `codex_stop` | 中断当前这一轮（`turn/interrupt`），会话保留 |
| `codex_status` | 查看会话状态、最后一条回复和补丁改动的文件 |

Codex 侧（通过 app-server 的 `dynamicTools` 注册）：

| 工具 | 作用 |
|---|---|
| `ask_omp` | 向 omp 提问。扩展用 omp 的 `ctx.runEphemeralTurn` 让 omp 的模型带着当前对话上下文回答，回答以文本返回给 Codex |

送回 omp 对话的消息：

- 每轮结束：最终回复，以及 Codex 用补丁（`fileChange`）改的文件；用 shell 命令改的文件不在列表里。以 `aside` 方式送达，不打断 omp 手上的工作。
- Codex 的提问和 omp 的回答：以 `nextTurn` 方式记入对话。
- 审批请求被拒、app-server 进程意外退出。

## 行为约定

- 每个 omp 会话最多一个 `codex app-server` 进程，第一次调用时启动，omp 会话结束时结束。
- 权限只由 `sandbox` 决定：`read-only`（默认）或 `workspace-write`。`approvalPolicy` 固定为 `never`；万一 Codex 仍发来审批请求，扩展一律拒绝并通知 omp。
- Codex 的 `request_user_input` 转给 omp 回答；MCP elicitation 一律拒绝。
- 工具只在 omp 主会话可用，omp 的子代理调用会报错。

## 注意事项

- `ask_omp` 每次提问都会让 omp 的模型读取一次完整的主会话上下文，费用随主会话长度增长；能否命中 prompt cache 取决于 provider。
- 附加问答不能调用工具。问题需要先查文件才能回答时，omp 只能根据已有对话作答。
- `dynamicTools` 属于 Codex app-server 的 experimental API，扩展在 `initialize` 时设置 `capabilities.experimentalApi: true`。Codex 升级后协议可能变化。

已验证版本：codex-cli 0.163.0、omp 18.12.2。

## 开发

```bash
bun install
bun run typecheck
```

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)
