# dsh-mcp-async

[English](README.md) | 中文

把一套带会话的 [Model Context Protocol](https://modelcontextprotocol.io)（MCP）服务器桥接进 DeepSeek Harness（DSH）：选定的长耗时工具不会阻塞 agent 回合，结果以 DSH 后台任务的形式在会话内送达。

## 安装

在 DSH 插件市场搜索 **异步 MCP 桥接** 并安装。

或者在终端执行：

```sh
dsh plugin --profile web add dsh-mcp-async
# 仅从 GitHub 安装：
dsh plugin --profile web add github:MoonTTMM/dsh-mcp-async
```

把 `web` 换成实际运行 DSH 的 profile。这个 bundle 会插入一行插件，id 是 `mcp-async`。

## 配置

bundle 默认配置指向[仓库自带的测试服务器](#用自带测试服务器试用)。要连接自己的 MCP 服务器，请在 profile 的 `cordis.patch.yml`（`dsh web` 对应 `~/.dsh/profiles/web/cordis.patch.yml`）里覆盖 `mcp-async` 这一行。行覆盖会整体替换 `config`，所以要把需要的字段全部写出来：

```yaml
- id: mcp-async
  config:
    serverName: demo                 # 公开工具命名空间：mcp__<serverName>__<tool>
    url: http://127.0.0.1:4399/mcp   # 你的 Streamable-HTTP MCP 端点
    headers: {}                      # 例如 { Authorization: "Bearer ..." }
    toolCallTimeoutMs: 60000         # 同步调用与受理调用的超时
    reconnect:
      enabled: true                  # 断线后自动重连
      maxAttempts: 0                 # 0 = 不设上限
      baseDelayMs: 1000
      maxDelayMs: 30000
    async:
      outputLimitBytes: 2048         # 完成消息里内联保留的任务输出字节数
      notification:
        method: notifications/mcp-async/result
        completionTimeoutMs: 1800000
      tools:
        long_task:
          strategy: background
          callTimeoutMs: 1800000
        train:
          strategy: notification
          completionTimeoutMs: 60000
```

改完 patch 后重启 DSH，或重新加载该插件行。请求头会保存在 profile 配置里；如果值来自密钥，建议用 Loader 的 `!!js` 表达式从环境变量读取，不要把密钥直接粘进配置，例如 `Authorization: !!js "'Bearer ' + process.env.MCP_TOKEN"`。

## 每个工具的三种策略

| `async.tools` 里的条目 | 服务端 `_meta.async` | 行为 |
| --- | --- | --- |
| 未列出 | 无 | 同步 `tools/call`，agent 等结果返回。 |
| `strategy: background` | 任意 | 调用工具，启动 DSH 后台任务，立即返回任务 id。 |
| `strategy: notification` | 任意 | 发送 `tools/call`，服务端受理后返回任务 id；服务端推送完成通知时结算任务。 |

`async.tools` 里的条目优先于服务端的 `_meta.async`。因此服务端可以自己声明某个工具的异步行为：

```json
{
  "name": "train",
  "description": "Starts a training task.",
  "inputSchema": { "type": "object", "properties": {} },
  "_meta": { "async": { "strategy": "notification", "completionTimeoutMs": 600000 } }
}
```

工具对外暴露为 `mcp__<serverName>__<rawName>`。`[A-Za-z0-9_-]` 之外的字符会变成 `_`；超过 64 个字符，或名称被改写过的工具，会附加一段稳定的短哈希后缀。

使用后两种后台策略时，模型会立刻拿到任务 id，可以随时用 `job_output` 提前读取结果；任务成功或失败也会由 DSH 送进会话。结果内容会投影成文本：保留 `text` 和 `resource_link` 块，图片、音频和嵌入式资源显示为文本占位符。

## `strategy: notification` 的完成协议

服务端必须使用带会话的 Streamable-HTTP 传输，这样它才能在同一会话里推送通知。

**1. `tools/call` 返回的受理响应**：`structuredContent` 必须包含 `requestId`：

```json
{
  "content": [{ "type": "text", "text": "accepted task <requestId>" }],
  "structuredContent": { "requestId": "uuid", "status": "accepted" }
}
```

**2. 服务端稍后推送的完成通知**，方法名取配置里的 `method`：

```json
{
  "requestId": "uuid",
  "status": "completed",
  "result": {
    "content": [{ "type": "text", "text": "..." }],
    "structuredContent": {}
  }
}
```

- `status: "completed"` 时必须带 `result`：可以是 MCP content blocks、字符串，或其他 JSON 值。
- `status: "failed"` 或 `"cancelled"` 时必须带 `error: { "message": "..." }`；`cancelled` 会映射为被终止的任务。
- `requestId` 用来把原始调用和完成通知对应起来。

## 连接与重连行为

- 首次连接失败时，插件激活不会失败，只记录一条警告，然后按配置的退避策略在后台重试。连接成功之前不会注册工具。
- 连接断开时，所有正在等通知的任务会立刻以失败结算（detail 为 `connection lost`）。插件关闭传输，按退避重试；重连成功后重新 `listTools` 并重新注册工具，公开工具名保持不变。
- 服务端断开期间发起的新调用会报 `mcp-async(<serverName>): server is disconnected`。

## 用自带测试服务器试用

仓库里有一个小的带会话 MCP 服务器，提供 `echo`（同步）、`long_task`（后台）和 `train`（通知）三个工具。插件默认配置已经指向它在 4399 端口的地址：

```sh
cd examples/mock-server
npm install
npm start
```

安装并运行插件后，启动这个测试服务器（或启动后重启 DSH），再试 `mcp__demo__echo`、`mcp__demo__long_task` 和 `mcp__demo__train`。它自带的协议检查用 `npm test` 运行。

## 当前范围与限制

- 每行插件连接一套带会话的 Streamable-HTTP MCP 服务器。
- 支持文本结果和上面的通知完成协议。
- 不支持 stdio 传输、OAuth 流程，也不支持 MCP prompts 和 resources。
- 请求头和 URL 不支持模板展开。
- 需要宿主提供 `tools`、`jobs` 与 `dsh-tool-jobs` 能力；声明的 DSH 版本范围是 0.2.3-alpha.4 到 0.2.x。

## 开发

```sh
node --check index.js
cd examples/mock-server && npm install && npm test
```

插件本身的端到端检查可以对着测试服务器完成：注册一个 `background` 工具并确认任务完成，再注册一个 `notification` 工具并确认它在收到推送通知后完成。

## 许可证

MIT
