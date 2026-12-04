# 真实模型复盘验收

在候选工作树根目录运行。测试用固定的合成会话触发复盘。证据投影、模型提示词、响应校验、提案编译、审批和写后读回都使用插件源码。模型请求经 DSH 的 `llm-pi-ai` 适配器发送。每个场景在独立临时目录中启动一个只监听 loopback 的 OpenViking HTTP 夹具，结束时清理。

| 场景 | 会话 | 通过条件 |
| --- | --- | --- |
| `approval` | 用户要求将验收纠正写进刚读过的技能 | 生成绑定会话证据的提案，待审批时零写入，经 dashboard `approve` 后一次写入并通过读回 |
| `auto` | 同一纠正，开启自动应用 | 产生提案并一次写入，读回确认 |
| `no-change` | 用户汇报照原手册完成任务 | `no_change`，零写入，正文哈希一致 |
| `stale` | 已读正文与提交时的线上版本不同 | `conflict`，零写入，保留夹具中的较新正文 |

两项写入还核对退出码为零才标记通过，以及版本记录和日志归档等原有行。每次运行输出一行路由信息和每个场景一行 JSON，包括复盘状态、归因、最终文本字节数、写入请求数和前后正文哈希。写入一次对应一次上传与一次替换。任一场景偏离断言时退出码为 1。模型可能在多次运行间给出不同的答案。

## 复用 DSH 路由

在已有 `DSH_HOME`、`DSH_PROFILE_DIR`、`DSH_INSTALL_DIR` 和 `DSH_NODE_EXECUTABLE` 的 Desktop 环境中运行。

```bash
SKILL_REVIEW_AUTH=dsh \
SKILL_REVIEW_PROVIDER=savorheart-deepseek \
SKILL_REVIEW_MODEL=deepseek-v4.1-flash-1017 \
SKILL_REVIEW_REASONING=low \
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/live-review.mjs
```

`dsh` 模式支持 Desktop `cordis.patch.yml` 中 `llm-pi-ai` 条目里显式配置的模型，读取该路由的 `apiKeyEnv` 在 `$DSH_HOME/.credentials.yaml` 中对应的 `refs` 值。密钥只进入对已配置服务的模型请求。模型推理配置是本次进程的请求参数。追加场景名，例如 `test/live-review.mjs stale`，可以单独重跑。

## 使用测试密钥

通过现有环境或 CI secret 注入 `SKILL_REVIEW_TEST_API_KEY`，同时指定 `llm-pi-ai` 支持的协议、API 基础地址、路由名和模型 ID。路由名使用自定义标识，模型 ID 使用供应商接受的 ID。以下是在 Desktop 内运行的示例。在 Node.js 环境中也可运行，前提是能从 `DSH_INSTALL_DIR` 或 Node 模块查找路径加载 `@deepseek-ai/dsh-llm-pi-ai`。

```bash
SKILL_REVIEW_AUTH=env \
SKILL_REVIEW_API=openai-responses \
SKILL_REVIEW_BASE_URL=https://api.example.com/v1 \
SKILL_REVIEW_PROVIDER=test-provider \
SKILL_REVIEW_MODEL=provider-model-id \
SKILL_REVIEW_REASONING=low \
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/live-review.mjs
```

## 复跑提示词和消息角色对照

默认使用插件生成的原始模型请求。可分别设置以下变量复跑。同一轮只启用一个变量，便于比较结果。

- `SKILL_REVIEW_SYSTEM_ROLE=1` 在本次测试进程设置 `compat.supportsDeveloperRole: false`。OpenAI Responses 适配器把原复盘指令放在 `system` 消息中。
- `SKILL_REVIEW_RESTATE_TASK=1` 保留原系统指令，在证据之后追加一条用户消息，重申复盘契约。
- `SKILL_REVIEW_SHOW_TEXT=1` 将合成场景的模型最终文本加入验收输出，用于区分 Markdown、JSON 栅栏和坏 JSON。

## 2026-12-04 赏心 Flash Low 实测

使用 DSH Desktop 已配置的 `savorheart-deepseek/deepseek-v4.1-flash-1017` 和 `openai-responses`，每个场景调用模型一次。

| 场景 | 原始请求（`developer`） | 仅改用 `system` | 证据后重申契约 |
| --- | --- | --- | --- |
| `approval` | `reviewer_output_not_json` | `pending` → `applied` | `pending` → `applied` |
| `auto` | `reviewer_output_not_json` | `applied` | `applied` |
| `no-change` | `reviewer_output_not_json` | `no_change` | `no_change` |
| `stale` | `reviewer_output_not_json` | `conflict` | `conflict` |

原始请求的四次生成都正常结束，均无写入。同样请求的单场景复跑捕获到一份 Markdown 技能草稿。两个对照各通过四个场景。审批提交前、无变更和冲突时均为零写入，确认后的两项写入各执行一次。只改用 `system` 时，真实提案加入了“检查 smoke 的退出码；只有退出码为 0 才能标记通过”的规则，版本记录与日志归档步骤通过保留检查。

角色对照通过测试开关完成，Desktop 路由仍沿用原配置。测试密钥路径另外使用本地 Responses 流验证了认证头、消息角色、`reasoning.effort=low` 与 `store=false`。

普通 `npm test` 运行离线测试。真实模型验收按运行场景数消耗 API 请求。当前入口从自动复盘执行函数开始，使用真实模型和本地 HTTP 夹具，适合检查模型输出与写入闸门的契约。自动调度触发、桌面宿主接线和生产 OpenViking 属于其他验收入口的覆盖范围。
