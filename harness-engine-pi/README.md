# dsh-harness-engine-pi

Pi Coding Agent 的 DSH 引擎插件。每个会话拥有一个常驻 `pi --mode rpc --offline` 进程，模型目录来自 `agentDir` 下的 `settings.json`、`models.json`（允许 JSONC）和显式 `routes`，文件变化后刷新菜单。

每个助手模型的 `message_start` → `message_end` 记为一次 Harness 内部模型请求步骤；`message_end` 同时上报该请求的 usage 与整轮累计桶，供 DSH 原生输入框统计栏显示轮次、步骤、速度与缓存命中。

Pi 的 RPC 事件流没有子代理记录（见 `src/conversation.ts` 中 `PiSession` 上方的注释）：唯一的嵌套是 `parentToolCallId` 标记的工具调用嵌套，仍属于同一会话。因此 Pi 会话不上报 `subagents`，会话面板的「子智能体」分区不会显示 Pi 子代理；嵌套工具调用只显示为普通工具卡，而不是虚构的子代理行。

## 认证

- **Pi 原生登录**：不配置 `ccswitchCredential`。Pi 自己读取 `agentDir/auth.json`；DSH 不读取、不写回登录凭据。DSH 会话的 MCP 通过 Pi 临时扩展注册，不依赖用户的全局 `mcp.json`。
- **CC Switch**：Pi 的 CC Switch 接入方式是 `models.json` 自定义供应商，它不代管原生 `auth.json`。给供应商的 `apiKey` 写 `$DSH_PI_API_KEY`，再让插件在每次打开会话时从 CC Switch 数据库读取指定 Codex 供应商的 `OPENAI_API_KEY`，只注入本次 Pi 子进程：

```yaml
- id: harness-engine-pi
  name: 'dsh-harness-engine-pi'
  config:
    command: 'D:\01_DevTools\piagent\pi.cmd'
    agentDir: 'D:\10_Archive\DevData\dsh-home\profiles\desktop\pi-agent'
    ccswitchCredential:
      name: AICodeWith        # CC Switch 里 Codex 应用的供应商名，必须唯一
    routes:
      pi-aicodewith:
        provider: aicodewith   # 对应 models.json 的 providers 键
        displayName: AICodeWith
        models:
          - id: gpt-6.2-sol
            default: true
            contextWindow: 272000
            efforts: [low, medium, high, xhigh, max]
            defaultEffort: high
```

`models.json` 的供应商示例（只写接口与模型，不写密钥）：

```json
{
  "providers": {
    "aicodewith": {
      "baseUrl": "https://api.aicodewith.ai/v1",
      "apiKey": "$DSH_PI_API_KEY",
      "api": "openai-responses",
      "models": [{ "id": "gpt-6.2-sol", "reasoning": true, "contextWindow": 272000 }]
    }
  }
}
```

密钥只在宿主内存和本次子进程环境里，固定注入名为 `DSH_PI_API_KEY`，不进入模型目录、日志或 `models.json`。更换该供应商的 key 或修改 `ccswitchCredential.name` 后新建会话；仅切换 CC Switch 的当前供应商不会改变读取对象。`ccswitchCredential` 只支持 Codex 行，因为其 `auth.OPENAI_API_KEY` 已是 OpenAI 兼容凭据；读取失败报 `HARNESS_ENGINE_AUTH_REQUIRED`，不会回显数据库内容。

## 验证

`node scripts/test.mjs harness-engine-pi` 运行单元测试，默认不联网。真实用例需设置 `DSH_LIVE_PI`；原生登录用 `PI_CODING_AGENT_DIR` 指向的目录，CC Switch 自定义供应商再设 `DSH_LIVE_PI_CCSWITCH=<Codex供应商名>` 和 `DSH_LIVE_PI_AGENT_DIR=<含models.json的目录>`。
