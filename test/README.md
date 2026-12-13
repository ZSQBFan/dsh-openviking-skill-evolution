# 测试与探针脚本

## 常用命令

- 首次运行前执行 `npm ci --ignore-scripts` 安装锁定的 Zod 依赖。
- `npm test` 运行 `test/*.test.js` 中的单元与契约测试。
- `npm run test:release` 检查打包白名单、导出和候选包加载。
- `npm run test:release:dsh` 在隔离 DSH Web 中验证同一候选包的安装、启用、重启和卸载。宿主路径与参数见[发布验证](../docs/release-verification.md)。

## 单元与契约测试

- [approval-diagnostic.test.js](approval-diagnostic.test.js) — 审批诊断与错误归因。
- [approval-verification.test.js](approval-verification.test.js) — 写后回读、后台核验和重试。
- [approval.test.js](approval.test.js) — 审批、版本冲突、写入幂等和回滚。
- [attachments.test.js](attachments.test.js) — 提案中的附件变更及恢复。
- [automatic-review.test.js](automatic-review.test.js) — 复盘触发、证据与响应解析。
- [curator.test.js](curator.test.js) — 技能使用统计及巡检。
- [dashboard.test.js](dashboard.test.js) — 面板请求、会话解析及手动复盘。
- [governance.test.js](governance.test.js) — 设置、提案和运行记录。
- [memory-link.test.js](memory-link.test.js) — OpenViking 记忆联动投影和状态。
- [native-identity.test.js](native-identity.test.js) — OpenViking 原生连接身份。
- [projection-state.test.js](projection-state.test.js) — 三个会话投影的检查点恢复和损坏数据校验。
- [review-contract.test.js](review-contract.test.js) — reviewer 响应契约和证据约束。
- [review-error-registry.test.js](review-error-registry.test.js) — 复盘错误码和阶段映射。
- [review-history-attribution.test.js](review-history-attribution.test.js) — 历史复盘错误归因。
- [review-retry.test.js](review-retry.test.js) — 失败重试与证据消费。
- [review-stream-log.test.js](review-stream-log.test.js) — 模型流日志、自动复盘及技能路由。
- [shadow.test.js](shadow.test.js) — 影子复盘、补丁与事件证据。
- [skill-archive.test.js](skill-archive.test.js) — 技能归档、恢复及读取拦截。
- [workflow-evidence.test.js](workflow-evidence.test.js) — 工作流证据、重复识别与技能路由。

## 发布门禁

- [release-pack.mjs](release-pack.mjs) — 打包、解包、导出与候选包行为检查。
- [release-smoke.py](release-smoke.py) — 两代隔离 DSH Web 宿主的发布门禁入口。
- [release-probe.mjs](release-probe.mjs) — 宿主内安装及复盘验证。
- [release-gate.mjs](release-gate.mjs) — 共用包完整性与复盘断言。
- [release-ov-fixture.mjs](release-ov-fixture.mjs) — 发布门禁的 OpenViking 夹具。

## 额外的宿主与浏览器验证

- [host-smoke.py](host-smoke.py) — 启动隔离 DSH 宿主冒烟。
- [host-probe.mjs](host-probe.mjs) — 宿主内核验命令注册、事件提交和卸载。
- [integration-host.py](integration-host.py) — 启动隔离 Web 集成环境。
- [integration-model.mjs](integration-model.mjs) — 集成测试的模型适配器。
- [integration-observer.mjs](integration-observer.mjs) — 采集集成测试的会话和工具事件。
- [dsh-v02-web-integration.mjs](dsh-v02-web-integration.mjs) — 基于 0.2 系列验收的 Web 会话和跨进程回归。
- [dashboard-smoke.mjs](dashboard-smoke.mjs) — 浏览器面板操作和跨来源边界检查。

## 真实模型验证

- [live-review.mjs](live-review.mjs) — 使用真实模型和本地 OpenViking 夹具核对复盘结果及写回闸门。
- [live-review-model.mjs](live-review-model.mjs) — 为真实模型验收准备 DSH 模型路由。

运行条件和覆盖见[真实模型复盘验收](../docs/live-review-acceptance.md)。

## OpenViking 原生兼容性探针

涉及技能写入时使用独立实例或专用测试身份。版本与前置条件见[文档导航](../docs/README.md)。

- [ov-m2-probe.py](ov-m2-probe.py) — 整包读写、附件、索引和回滚。
- [memory-server-probe.py](memory-server-probe.py) — 服务端会话提交、Experience 生成和召回。
- [approval-real.mjs](approval-real.mjs) — 原生 HTTP 审批和回滚。
- [attachments-real.mjs](attachments-real.mjs) — 原生 HTTP 附件操作和恢复。
- [create-real.mjs](create-real.mjs) — 原生 HTTP 新建和撤回。
- [memory-link-native.mjs](memory-link-native.mjs) — 隔离宿主内的原生记忆插件联动读取。

## 结果校验与夹具

- [verify-integration.py](verify-integration.py) — 校验隔离集成运行的事件和提案证据。
- [verify-m3.py](verify-m3.py) — 校验 M3 写回、回滚和版本回读。
- [verify-p0.py](verify-p0.py) — 校验 P0 只读流程、哈希、跨进程去重和零写入。
- [ov-fixture.mjs](ov-fixture.mjs) — 集成测试的 OpenViking 夹具。
- [reviewer-gpt-6.1-terra-approve.json](fixtures/reviewer-gpt-6.1-terra-approve.json) — 固定 reviewer 响应样本。
