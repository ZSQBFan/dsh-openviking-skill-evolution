# Changelog

## Unreleased

## 0.3.5 — 2026-12-23

- Declare the tested DSH compatibility ranges so plugin markets can evaluate host compatibility.

## 0.3.4 — 2026-12-17

- Import projection schemas explicitly from `zod/v4` so activation does not depend on the host's cached bare `zod` namespace.
- Support OpenViking memory plugin 1.0.5 without its removed `openvikingMemory` service. Reuse the active plugin's configuration resolver, verify the server identity for skill writes, invalidate old connections after configuration changes, and report committed memory context separately from unverified capture delivery. Keep legacy runtime compatibility.
- Restore startup on DSH 0.3.0-rc.1 by declaring Zod schemas for the skill, memory-link and automatic review projections. Keep existing checkpoint formats and versions.
- Give the reviewer up to three correction attempts after an invalid response, independently of transport retries. Each correction identifies the affected fields, their actual and expected values, and how to fix them.
- Accept targeted field patches and complete corrected decisions that preserve fields outside the allowed repair scope. Record each attempt’s outcome in review diagnostics.
- Accept a single standalone Markdown JSON fence, matching the SA1 decoder used for Claude responses.
- Organize developer documentation and test entry points, archive superseded plans, and remove the old v0.2.5 installation package from the checkout.
- Rewrite the README around saving verified workflows as OpenViking skills and reusing them in later DSH sessions. Explain the required OpenViking connection and what happens to proposals when it is unavailable.

## 0.3.3

- Match DSH settings styling and put the OpenViking connection and current session at the top. Show review mode above manual review, with advanced settings below.
- Give pending proposals, review history, processed proposals, saved versions and governance history their own expandable lists. Keep the full history supplied by the dashboard accessible.
- Show settings save errors beside the save button and retain unsaved changes. Show when a rollback succeeded but search indexing is still unconfirmed.
- Mark managed private skills as stale after 15 days without use and automatically archive them after 30 days, down from 30 and 90 days respectively.

## 0.3.2

- Record review checkpoints, stream summaries and precise validation diagnostics, including missing proposal fields and replacement match counts. Retain logs for seven days, with limits of 256 files and 16 MiB per profile.
- Add opt-in local capture of the model input and final output for failed reviews. Default diagnostics contain metadata only.
- Read skill Markdown from verified package bytes and keep skills with privacy references out of automatic writes.
- Accept short no-change or reject decisions and numeric references to evidence supplied in the current review.

## 0.3.1

- Keep queued automatic reviews through cooldown and retry transient preparation or streaming failures with a bounded backoff.
- Allow review to reuse evidence after a pre-write conflict. Post-write verification continues to check the existing write separately.
- Accept reviewer JSON in a single Markdown code fence and instruct models to cite evidence from the current review packet.
- Migrate the draft-only setting to approval mode and keep existing local drafts accessible.
- Sort skill usage by load count and show readable archive and restore history.

## 0.3.0

- Begin cross-task workflow evidence, semantic grouping, repeated-signal and write-before-create routing implementation.
- Keep the new workflow path enabled by default with deterministic fallback to existing review governance.
- In automatic mode, recheck outstanding write results every five minutes after the fast retries. Resume older unconfirmed writes without repeating the write.

## 0.2.10

- Automatically retry post-write verification up to four times when OpenViking readback is inconclusive. Resume queued verification after restarting DSH and verify timed-out writes without sending the write again.
- Verify newly created skills against the content returned by OpenViking, including normalized descriptions and attachments. Recheck older unconfirmed creates on startup.
- Add one-click verification for outstanding writes, including saved versions whose proposals have been cleared.
- Collapse the managed skill list by default. Show archive and restore confirmation, progress, and results beside each skill, and keep feedback visible when the list is closed. Preserve keyboard focus through the operation.

## 0.2.9

- Verify the effective OpenViking account before writing private skills. Show why a proposal was saved locally and let users approve eligible drafts directly.
- Add one-click approval for all eligible proposals, including older entries. Fold each proposal when approval starts, show results as they arrive, and keep unconfirmed writes available for verification.
- Record OpenViking HTTP status and request operation in diagnostics. Limit repeated failures across new events from the same conversation and use a 15-minute default automatic review interval.

## 0.2.8

- Use the reviewed session's model unless both reviewer provider and model IDs are configured.
- Clarify automatic review triggers and show each skill’s load count and last-use time.
- Show OpenViking connection and active conversation linkage separately. Keep the correct conversation status after a plugin reload.
- Add confirmed actions to clear the proposal list and run history. Saved skill versions remain accessible for rollback.

## 0.2.7

- Make review timeout configurable with a 300-second default, expose the duration trigger, and require an explicit model route for model-backed reviews.
- Show the latest three proposals and runs by default, with older entries expandable and timestamps displayed in the local time zone.
- Persist stage, error code, and trace ID for new runs. Recover older attributions when an exact trace exists and distinguish timeouts from cancellations.
- Apply failure-aware retry limits to manual and automatic runs, and bound the evidence sent to the reviewer.
- Validate the structured reviewer response and verify candidate packages through the public approve, submit, and readback path.

## 0.2.6

- Fix rollback verification when persisted metadata has the same values in a different key order.
- Let newly created skills converge to applied or rolled-back after exact package readback, while clearly reporting unconfirmed search indexing.
- Improve dashboard session selection, manual refresh feedback, keyboard activation and retry states.
- Verified the final candidate with 13 P0 user-acceptance cases on DSH 0.2.2-rc.5 and OpenViking 0.5.5.

## 0.2.5

- Keep automatic-review response diagnostics in a bounded, seven-day local log.
- Exclude reasoning chunks from reviewer JSON while retaining stream metadata.
- Record stable validation and upstream error codes for troubleshooting.

## 0.2.4 · 简化设置

- 把更新方式和 OpenViking 连接提示放在面板顶部，复盘阈值与模型选项默认收起，复盘间隔改用分钟显示。
- 默认自动更新，沿用 OpenViking 记忆插件的连接。连接配置不可用时显示只保存草稿，升级保留用户已保存的选择。

## 0.2.3 · 前台学习与技能附件

- DSH Agent 可以在任务中用 `skill_manage` 查看现有技能版本并提交学习结果。前台与后台复盘使用相同的治理模式和账本。
- 正文和 UTF-8 附件变更可以放在同一提案中预览、写回和回滚。替换或删除附件须匹配该文件的版本摘要。

## 0.2.2 · 默认自治理与存量技能

- 新安装默认自动复盘，复用原生 OpenViking Memory 的连接，有可用写入端时自动应用合格的私有技能提案。
- 安装前已有的私有技能在会话中完整读取后可参与复盘和本地巡检，保留附件、YAML 元数据和回滚快照。
- 没有可用写入端时按影子模式执行，保留本地提案。升级保留显式保存过的模式。

## 0.2.1 · 多段修订

- 审阅模型可以提交多段统一差异。写回按原文、行号和上下文校验每段变更，并保留技能的 YAML 元数据。

## 0.2.0 · 技能自治理

- 增加会话驱动的自动复盘、零工具模型提炼、冷却与去重，保留 `/skill-review` 即时入口和 `/skill-refine` 精确修订。
- 增加 DSH Web 技能演进面板，支持模式与模型配置、提案预览、审批、拒绝、回滚和运行记录。
- 受管私有技能支持新建、补丁与撤回。写回适用于通过验收的隔离 OpenViking 单写者实例。
- 增加本 profile 的读取统计、闲置巡检、归档和恢复，以及 OpenViking 记忆与 Experience 状态。

## 0.1.0 · 发布候选

- 新增 `/skill-refine`，按完整 URI 列出本会话观察到的 OpenViking 技能、作用域、读取状态和版本摘要。
- 纠正消息可直接指定技能 URI。插件以纠正前最近一次读取为准，该次读取必须完整且成功。提案展示单行 diff、证据位置和提案 ID，旧的事件编号格式仍可用。
- 默认配置仅生成草稿。重复提案、后续读取到不同版本、读取失败或证据不足时返回相应状态。
- 保留隔离单写者的实验性审批与整包回滚入口。自动复盘、共享写入和多写者写入留待后续验证。
