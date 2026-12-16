# OpenViking 1.0.5 适配验证

日期：2026-12-16。任务分支：`fix/openviking-1-0-5-adapter`。基线：`3428f44`，开始时工作区干净。修改保留为未提交状态；未安装到日常 Desktop。

## 变更结果

- 新增 `src/memory-runtime.js`，通过 DSH `configEditor.entries()` 读取唯一已启用且 ACTIVE 的记忆插件激活，使用 `fiber.effectiveConfig` 和其模块解析锚点加载随包发布的 `config.mjs`。复用 `resolveConfig`，保留环境、凭证文件、主机输入、工作区配置的原生优先级。
- 技能写入继续使用服务端 `/api/v1/system/status` 核验的实际用户，支持异步配置桥接；凭证变化、插件禁用/移除或激活替换会使旧连接失效。旧 `openvikingMemory` 服务路径继续兼容。
- 仪表板区分已配置、身份已核验和会话记忆上下文已观测。新版缺少公开会话状态，OpenViking 会话 ID、待写入标记保持未知，远端写入状态保持未核验。
- 工作流按已核验账号与有效项目 peer 聚合，避免新版无旧服务时退化为每会话独立分组。
- 更新中英文文案、连接说明、`Unreleased` 及打包文件白名单。

## 验证证据

1. 修改前 `npm test`：155/155 通过。
2. 新增状态回归先得到 `configured` 与 `verified` 不匹配；新增跨会话用例先得到 `session:first` 与 `session:second` 不匹配，修复后通过。配置桥接缺失时用例首先报模块缺失，随后补实现并覆盖停用、模糊激活、错误加载和配置切换。
3. 最终 `npm test`：159/159 通过，0 失败、0 跳过。
4. `node test/memory-runtime-installed.mjs /Users/qbfanzs/.dsh/profiles/desktop/node_modules/@openviking/dsh-memory-plugin`：加载实际安装的 1.0.5 配置模块；使用独立临时凭证/项目目录及回环 HTTP 服务。服务端实际 owner 覆盖过时本地 user；自动应用返回 `applied`，回读一致；回滚返回 `rolled_back`，原文恢复。两个相同项目会话 scope 一致；仪表板返回 `verified`/`observed`，有效模式为 approval，未暴露测试凭证；禁用后旧连接失效。
5. `npm run test:release`：安装包白名单、逐文件一致性、解包导入、包内公开复盘/批准/回读、清理历史、归档/恢复流程通过。默认 npm 缓存目录写入失败后，使用任务专用工作区缓存运行成功；缓存已清理。
6. `git diff --check`：通过。

## 验证边界

- 未修改记忆插件、DSH 宿主或日常 Desktop profile；未向真实 OpenViking 技能库写入测试技能。隔离服务验证协议和完整业务路径，未覆盖生产服务器的异步记忆提取/捕获投递。
- 未进行安装后的真实 Desktop GUI 验收；当前日常窗口继续运行之前安装版本。
- DSH 入口结构和 ACTIVE 数值依据当前安装的 Cordis 源码核对。`config.mjs` 是记忆插件随包发布的模块，尚非稳定公开服务；未来插件或 Cordis 改动时应重跑安装模块夹具。不支持的配置模块、激活状态或连接端点保持草稿行为。
- 当前验证使用原版本号 0.3.3，变更记录位于 `Unreleased`；发布版本、提交、合并及推送留待后续任务。

本轮复用了本地 DSH/OpenViking 技能，以及 OpenViking 中的 `test-driven-development` 技能；此前连接诊断作为修复背景。
