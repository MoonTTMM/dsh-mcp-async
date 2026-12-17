# dsh-mcp-async

把一个 MCP 服务器（streamable-http）的工具桥接进 DSH，并把白名单中的长耗时工具放进 DSH 后台任务执行：调用立刻返回一个 job id，任务在后台跑，完成后由 `dsh-tool-jobs` 在会话内送达结果（agent 忙则注入下一步、闲则唤醒）。

## 三种策略

| `async.tools` 里没列出 | `strategy: background` | `strategy: notification` |
|---|---|---|
| 同步调用，直接返回结果 | 同步 `tools/call` 放进后台 job，完成即送达 | `tools/call` 秒回受理，等服务器稍后推通知后送达 |

## 配置

```yaml
- insert:
    - id: mcp-async
      name: '@local/dsh-mcp-async'
      config:
        serverName: demo                 # 公开名 mcp__<serverName>__<tool> 的命名空间
        url: http://127.0.0.1:4399/mcp   # MCP 端点（需会话型 streamable-http，见下）
        headers: {}
        toolCallTimeoutMs: 60000         # 同步工具 / 拿 ack 的单次调用超时
        reconnect:
          enabled: true                  # 断线自动重连
          maxAttempts: 0                 # 0 = 不设上限
          baseDelayMs: 1000              # 退避基数
          maxDelayMs: 30000              # 退避上限
        async:
          outputLimitBytes: 2048         # 完成通知/结果内联字节上限
          notification:
            method: notifications/mcp-async/result   # 服务端推完成的方法名
            completionTimeoutMs: 1800000             # 等通知的最长时间
          tools:
            long_task:
              strategy: background
              callTimeoutMs: 1800000
            train:
              strategy: notification
              completionTimeoutMs: 60000
```

## 标准完成协议（strategy: notification）

**1. `tools/call` 的受理响应（ack）**，`structuredContent` 必须含 `requestId`：

```json
{
  "content": [{ "type": "text", "text": "accepted task <requestId>" }],
  "structuredContent": { "requestId": "uuid", "status": "accepted" }
}
```

**2. 服务端稍后推的完成通知**（方法名 `notifications/mcp-async/result`，可配）：

```json
{
  "requestId": "uuid",
  "status": "completed",
  "result": {
    "content": [{ "type": "text", "text": "…" }],
    "structuredContent": {}
  }
}
```

- `status: "completed"` 时带 `result`（`result.content` 是 MCP content blocks，或 `result` 直接为字符串/JSON）。
- `status: "failed"` 或 `"cancelled"` 时带 `error: { "message": "…" }`；`cancelled` 映射为 job `killed`。
- `requestId` 把「原始调用」和「完成通知」关联起来。

## 重连与断线语义

- 断线时：所有正在等通知的 job 立即 settle `failed`（detail「connection lost」）。
- 随后按退避重连；重连成功重新 `listTools` 并重新注册工具，公开名不变。
- 断开期间的新调用报「server is disconnected」。

## 当前范围（M2）

- streamable-http 传输、文本结果、会话型通知、断线 fail-pending、退避重连。
- 无 OAuth、无模板展开、无图片持久化。

## 依赖

- `@modelcontextprotocol/client@2.2.0`（运行时）。
- DSH 内置 `ctx.tools`、`ctx.jobs` 与已挂载的 `dsh-tool-jobs`。
