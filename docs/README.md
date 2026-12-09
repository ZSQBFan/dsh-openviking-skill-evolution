# 文档导航

日常开发从[测试脚本目录](../test/README.md)找命令，准备发版时按[发布验证](release-verification.md)核对候选包。

## 发布与维护

| 文档 | 用途 |
|---|---|
| [发布验证](release-verification.md) | Node.js、打包检查和隔离 DSH Web 门禁 |
| [真实模型复盘验收](live-review-acceptance.md) | 实际模型与 OpenViking 夹具的补充验证 |
| [更新日志](../CHANGELOG.md) | 按版本查找已发布变更 |
| [OpenViking 记忆联动](memory-link.md) | 记忆联动投影、审计边界和隔离验证 |

## 兼容性参考

- [M2 OpenViking 技能接口实测](m2-api-probe.md)记录 OpenViking 0.5.5 的整包读写、附件、索引和条件更新行为。
- [OpenViking 原生记忆服务探针](memory-server-probe.md)提供固定版本临时实例的探针说明和复现命令。
- 随包提供的兼容性文档沿用发布路径。探针命令在源码工作区运行。

## 历史资料和本地产物

- [归档索引](archive/README.md)收录早期开发笔记、Hermes 对照和各版验收计划。
- `qa-results/` 保存按运行分组的验收证据、候选包和回退包，各组沿用报告记录的路径。
- `dist/` 存放本地打包产物，历史安装包集中在 `dist/archive/`。
- `.archify/` 保存本地架构图及其交付记录。

新增发布说明、运行说明和兼容性参考放在 `docs/`。已结束的开发和验收计划放在 `docs/archive/<主题或版本>/`，并登记到归档索引。
