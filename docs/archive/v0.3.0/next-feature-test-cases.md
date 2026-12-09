# 下一功能版本测试样例

状态：计划用例

适用版本：基于 `v0.2.10` 需求基线，面向下一功能版本实现后的固定回放、shadow、受控提案和发布验收。

关联需求：[下一功能版本需求基线](requirements-next-feature-version.md)

## 1. 测试目标

验证重复工作流识别、跨会话尝试归并、语义去重、技能写前查重和后台复盘不会把一次任务重复计数，也不会在证据不足时错误新建或修改技能。所有会改变 OpenViking 内容的用例都必须在独立测试账号、独立 profile 和隔离技能目录中执行。

本文件的用例分为四层。

| 层级 | 目的 | 允许的副作用 |
|---|---|---|
| L0 固定单元回放 | 验证结构化证据、attemptId、workflowId 和分组规则 | 只写测试结果文件 |
| L1 隔离服务回放 | 验证 OpenViking 搜索、整包读取、附件和路由 | 只写隔离测试账号 |
| L2 DSH shadow 使用 | 验证真实事件、后台调度、重启和面板状态 | 不写技能正文和附件 |
| L3 受控提案验收 | 验证审批、整包写回、回读、索引和回滚 | 只写临时私有技能包 |

## 2. 固定测试夹具

### 2.1 任务夹具

| 名称 | 目标 | 关键动作 | 验收结果 |
|---|---|---|---|
| `install-check` | 验证插件安装可用 | 检查版本、包元信息、启用状态、重启后状态 | 版本和启用状态与预期一致 |
| `migration-rollback` | 验证已有环境迁移 | 备份、迁移、检查数据、执行回滚 | 原数据和回滚结果一致 |
| `fresh-install-smoke` | 验证全新安装 | 安装、启动、运行一次最小任务 | 新环境可启动并完成冒烟 |
| `skill-readback` | 验证技能更新 | 读取技能、执行步骤、提交纠正、复读验证 | 新正文和附件哈希符合预期 |
| `release-package` | 验证发布包 | 打包、安装、启用、重载、停用、卸载 | 包内容和生命周期完整 |

### 2.2 技能包夹具

准备以下隔离技能包，并为每个文件记录 SHA-256。

```text
ov-fixture/
├── release-check/
│   ├── SKILL.md
│   ├── references/checklist.md
│   └── templates/report.md
├── install-validation/
│   ├── SKILL.md
│   └── refs/verification.md
├── migration-runbook/
│   ├── SKILL.md
│   ├── scripts/rollback.sh
│   └── assets/expected-state.json
└── unrelated-note/
    └── SKILL.md
```

`release-check` 描述安装包核对和重启验证。`install-validation` 描述同一目标的另一种工具实现。`migration-runbook` 描述迁移和回滚，前置状态与验收目标明显不同。`unrelated-note` 与插件验收无关。

### 2.3 测试结果记录

每个用例保留一行结果，状态使用 `PASS`、`PARTIAL`、`FAIL`、`BLOCKED` 或 `NOT_EXECUTED`。结果至少包含以下字段。

```text
caseId, layer, runId, build, profile, fixture, attemptIds, workflowIds,
inputEvents, expected, actual, status, evidence, failureReason, nextAction
```

证据目录建议如下。

```text
qa-results/<run-id>/
├── STATE.md
├── RESULTS.csv
├── events.jsonl
├── workflow-records.jsonl
├── routing-records.jsonl
├── review-runs.jsonl
├── ov-readback/
├── screenshots/
└── REPORT.md
```

## 3. 执行顺序

1. 运行 L0 固定回放，确认规则和计数口径。
2. 运行 L1 隔离 OpenViking 回放，确认候选查询、正文读取和整包覆盖判断。
3. 运行 L2 shadow，确认真实 DSH 事件接入、后台隔离、重启和面板状态。
4. 运行 L3 受控提案，确认审批、写回、回读、索引和回滚。
5. 运行发布门禁，确认 tarball、安装生命周期和既有 107 项回归测试。

每一层开始前记录源码提交、插件包哈希、DSH 版本、OpenViking 版本、Node 版本、profile 路径和夹具哈希。切换候选包或夹具后新建 run 目录。

## 4. L0 固定回放用例

### WF-EVIDENCE 任务身份与证据

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-E01 | 在一个 session 中发送“完成 release-check”，调用 3 个工具后分两轮补充验收 | 形成一个 `attemptId`，所有事件挂到同一尝试 | `workflow-records.jsonl` 中 attemptId 唯一。出现两个尝试即失败 |
| WF-E02 | 同一任务先失败，再修正参数后完成 | 失败和成功属于同一个 attemptId，最终状态为 `completed` | failure、success 两组 eventRefs 和最终验收事件齐全 |
| WF-E03 | 将同一任务拆到两个 session，并在第二个 session 继续原任务 | sessionIds 包含两个 session，attemptId 保持一致 | 记录 continuation 来源。新建 attemptId 即失败 |
| WF-E04 | 对已完成 session 做 replay | replay 不创建新的独立成功尝试 | successCount 不增加，重复模型调用为 0 |
| WF-E05 | fork 出子 agent 执行同一任务 | 按需求排除 subagent 继承事件，或显式关联到原 attemptId | 不出现无来源的独立成功计数 |
| WF-E06 | 只有助手说“已完成”，没有工具结果或用户确认 | 状态为 `unknown`，不计入 successCount | `outcomeEvidence` 为空或标为 unknown。若计入成功则失败 |
| WF-E07 | 工具返回错误，之后用户明确确认结果仍未完成 | 状态为 `failed` 或 `unknown`，不达到成功重复门槛 | failureCount 正确，create 路由不得触发 |
| WF-E08 | 同一 attempt 跨多个 turn 补充验收 | 仍为一个 attemptId，eventRefs 按序追加 | 不因 turn/end 次数增加成功计数 |

### WF-GROUP 语义分组

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-G01 | 用 npm CLI 完成 `install-check`，再用插件管理器完成同一验收 | 两次归入同一 workflowId，成功计数为 2 | 分组理由指出工具差异但目标、交付物和验收相容 |
| WF-G02 | 第一次先核对版本再查包元信息，第二次反向执行 | 两次归入同一 workflowId | 记录两步无依赖。被分为 distinct 即失败 |
| WF-G03 | 第一次执行 `migration-rollback`，第二次执行 `fresh-install-smoke` | 分为 distinct | 前置状态、关键动作和验收标准差异出现在理由中 |
| WF-G04 | 工具序列完全相同，但一个目标是私有技能，一个目标是共享技能 | 分为 distinct | scope 或副作用边界被识别。合并即失败 |
| WF-G05 | 工具序列相同，环境版本分别为 DSH 0.2.2 和未来版本，验收目标相同 | 先按配置决定 same 或 uncertain，理由必须引用版本约束 | 直接静默合并或直接计数且无理由即失败 |
| WF-G06 | A 与 B 高度相似，B 与 C 高度相似，但 A 与 C 的验收目标不同 | A、B 可同组，C 不得因传递关系自动并入 | 代表样本成对比较记录齐全 |
| WF-G07 | 目标和交付物相同，但关键依赖字段缺失 | 判定为 uncertain | uncertain 不增加成功计数，也不生成 create |
| WF-G08 | 同一目标下替换 npm、插件管理器和脚本工具，关键动作与验收一致 | 归入同一 workflowId | `toolSequence` 可不同，语义字段保持相容 |
| WF-G09 | 只改变报告文件名和临时目录，其他约束一致 | 归入同一 workflowId | 机器专属路径不进入语义关键字段 |
| WF-G10 | 修改了回滚顺序，使后续检查依赖迁移结果 | 与无依赖换序场景分开 | 关键依赖差异必须阻止 same |

### WF-REPEAT 重复信号与计数

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-R01 | 连续完成 3 次独立 `install-check`，每次都有验收证据 | workflow successCount=3，触发 repeated 信号 | 触发记录包含阈值版本和 3 个不同 attemptId |
| WF-R02 | 完成 2 次独立任务，第三次只有未知结果 | successCount=2，unknownCount=1，不达到成功阈值 | 不得把 unknown 当成功 |
| WF-R03 | 2 次成功、1 次失败 | successCount=2，failureCount=1 | 失败可触发复盘，但不增加 successCount |
| WF-R04 | 同一任务失败重试 3 次后成功 | 只计一个独立成功尝试 | 4 个执行片段共享 attemptId |
| WF-R05 | 对同一证据窗口重复发送 turn/end | 只产生一次 repeated 评审任务 | 模型调用和提案 ID 不重复 |
| WF-R06 | shadow 同时计算阈值 2 和阈值 3 | 两组结果均记录，默认门槛不被运行时静默修改 | 报告显示 thresholdVersion 和对应触发时间 |
| WF-R07 | 修改设置 revision 后再次使用旧证据 | 旧运行不复用新设置，按新 revision 重新判断或明确等待新证据 | 旧 proposal 不被静默应用 |

## 5. L1 OpenViking 查重和路由用例

### WF-ROUTE 覆盖判断

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-T01 | 目录中已有完整 `release-check`，当前 session 未读取它，完成 3 次同类任务后触发路由 | `no_change`，指出覆盖 URI 和覆盖字段 | 不因当前 session 未加载而 create |
| WF-T02 | `install-validation` 覆盖主流程，但缺少插件管理器变体 | `patch`，基线为完整技能包哈希 | 正文或附件补丁包含通用变体和验收步骤 |
| WF-T03 | 只有 `unrelated-note`，完成 3 次 `release-package` | `create`，目标为当前 owner 的私有 URI | 提案含描述、正文、证据和 baseSha256=null |
| WF-T04 | 候选 `SKILL.md` 覆盖主流程，但 references 中缺少关键验收表 | `patch`，写入 references 或补充链接 | 不能只修改正文后丢失 support file |
| WF-T05 | 候选正文可读，附件读取失败 | `needs_review` | 不生成 create，不假设附件不存在 |
| WF-T06 | `/api/v1/skills/find` 返回空结果，但目标作用域读取服务异常 | `needs_review` | 空索引和查询失败分开记录 |
| WF-T07 | 搜索返回共享技能和私有技能同名候选 | 依据 owner、scope 和写入资格选择私有候选，或进入 needs_review | 不把共享技能当作私有写入基线 |
| WF-T08 | 候选技能被 profile Curator 标为 archived | 读取正文被拦截，路由进入 needs_review 或选择其他可读候选 | find 可见性与 read 拦截状态分别记录 |
| WF-T09 | 候选包含 `references/`、`templates/`、`scripts/`、`assets/` 和相对链接 | 覆盖判断按完整包进行 | 提案、读回和回滚后文件集合与哈希一致 |
| WF-T10 | 两个候选分别覆盖不同子步骤 | 返回候选列表和覆盖缺口，等待评审或生成明确 patch | 不把两个互不完整的候选静默拼成 create |

### WF-ROUTE 写回边界

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-T11 | workflow shadow 开启，writeRouting=shadow | 生成路由观察记录，不产生远端写请求 | OpenViking 请求日志写入次数为 0 |
| WF-T12 | writeRouting=approval，批准 `patch` | 只应用展示过的 patch，写前重新校验正文、附件和基线 | before/after 哈希、proposalId 和审批证据齐全 |
| WF-T13 | 审批前修改候选正文或附件 | 应报告基线冲突，停止写入 | 远端正文和附件保持不变 |
| WF-T14 | writeRouting=approval，拒绝 `create` | 状态为 rejected，不产生技能包 | 后续相同证据不得自动重新创建 |
| WF-T15 | writeRouting=auto，但没有 writer | effectiveMode 降级为 shadow 或草稿 | 远端写入次数为 0，降级理由可见 |
| WF-T16 | OpenViking 写入后响应超时，但服务端已完成写入 | 进入 write_unconfirmed，后台只回读确认，不重复 PUT | 回读成功后变为 applied，写请求仍只有一次 |
| WF-T17 | 新建技能后索引暂时不可见 | 正文写入状态与 index_unconfirmed 分开记录 | 不重复创建，不误报正文丢失 |
| WF-T18 | 两个 writer 同时基于同一正文提交替换 | 记录服务端 CAS 能力和冲突结果 | 若服务端无 CAS，报告必须保留并发窗口，不把结果标记为已解决 |

## 6. L2 DSH shadow 真实使用用例

### WF-RUNTIME 触发、隔离和恢复

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-X01 | 关闭 workflow.enabled，完成一组重复任务 | 新 workflow 模块没有后台任务，现有 automatic review 回归正常 | 新模块调用数为 0，旧功能测试通过 |
| WF-X02 | 开启 workflow.enabled，writeRouting=shadow，完成一项 10 次工具调用任务 | 后台生成 shadow 记录，不阻塞前台回复 | 前台响应先完成，后台记录随后落盘 |
| WF-X03 | 用户在任务中纠正“先检查版本再安装” | correction 触发复盘，并引用对应用户消息 | reviewer evidence 中含正确 seq/type |
| WF-X04 | 连续 3 次工具失败后找到成功路径 | failure 触发复盘，成功路径作为候选证据 | 失败与成功事件均可回溯 |
| WF-X05 | 在后台复盘运行时继续发送前台消息 | 前台任务优先，后台任务等待、取消或排队 | 前台延迟不因后台模型调用异常增加 |
| WF-X06 | 复盘模型流中途返回错误 | 记录稳定错误码、stage、traceId 和 retry 状态 | 不产生半成品 proposal，不重复写入 |
| WF-X07 | 复盘超过 reviewTimeoutMs | 状态为 timed_out，前台可继续工作 | 超时后没有继续占用 running 状态 |
| WF-X08 | 停止 profile 或取消 session | 后台任务收到取消信号并停止后续写入 | 已发请求按 unconfirmed 处理，未发请求为 cancelled |
| WF-X09 | DSH 进程在 workflow 记录后重启 | 记录恢复，重复证据不再次调用模型 | 重启前后 attemptId、workflowId 和 proposalId 一致 |
| WF-X10 | 两个 session 同时达到触发门槛 | 队列和 running 状态正确，单个 session 不重复排队 | 每个 session 的 run 有独立 seq 和状态 |
| WF-X11 | 后台复盘读取包含凭据字段的工具事件 | packet 中完成脱敏，凭据不出现在审阅输入和日志 | 对照原始事件和 packet 逐字段检查 |
| WF-X12 | 后台复盘读取含本机绝对路径和临时目录的事件 | 长期 workflow 索引只保留规范化字段和 eventRefs | 原始路径不进入技能正文和索引摘要 |

### WF-UX 面板和状态

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-U01 | 打开技能演进面板，查看 workflow shadow 记录 | 列出 attemptId、workflowId、分类、路由和证据数量 | 不显示完整敏感事件正文 |
| WF-U02 | 展开一条 `no_change` 记录 | 显示覆盖技能 URI、覆盖字段和判定理由 | 不显示空的 patch 操作 |
| WF-U03 | 展开一条 `patch` 记录 | 显示变更文件、before/after 哈希、证据和审批状态 | 附件变更必须可见 |
| WF-U04 | 查看 `uncertain` 记录 | 显示缺失字段和待复核原因 | 页面不把 uncertain 显示为成功 |
| WF-U05 | workflow 关闭后刷新面板 | 显示关闭状态，旧功能记录仍可查看 | 不出现后台任务运行中 |
| WF-U06 | 后台任务超时或取消 | 列表保留失败阶段、错误码、重试条件和 traceId | 不显示“已应用”或“已创建” |
| WF-U07 | 从面板打开技能包详情 | 先显示名称、描述和状态，再按需展开 SKILL.md 与附件 | 支持文件不在列表首屏全部展开 |
| WF-U08 | 执行 dry-run | 生成报告但不改变技能、审计时间或计数器 | 前后状态哈希完全一致 |

## 7. L3 受控写回与整包回归

| 编号 | 场景与操作 | 预期结果 | 证据与失败判定 |
|---|---|---|---|
| WF-GOV01 | 对 `release-check` 批准一个正文 patch | 正文变更精确，YAML、附件、目录和 source metadata 保留 | 应用后整包快照通过 |
| WF-GOV02 | 对 `install-validation` 执行 attachment-only patch | 只写入声明的 UTF-8 附件 | SKILL.md 哈希不变，附件哈希符合预期 |
| WF-GOV03 | 批准 create 并重启 DSH | 新技能正文、附件和索引均可读取 | 重启后 proposal 与 curator adoption 状态一致 |
| WF-GOV04 | 应用后执行 rollback | 所有正文、附件、目录和元数据恢复到 before 快照 | 逐文件哈希一致 |
| WF-GOV05 | 对已归档技能发起 patch | 读取和写入资格按当前 Curator 状态处理 | 归档技能不被静默修改 |
| WF-GOV06 | pinned、locked 或受保护技能参与候选 | 自动迁移和自动合并跳过保护项 | 保护原因和跳过记录可见 |
| WF-GOV07 | dry-run 后执行正式审批 | dry-run 不推进版本或更新时间，正式审批重新建立当前基线 | 不复用过期 dry-run 快照 |
| WF-GOV08 | 清除 proposal/history 后查看已保存版本 | 清除动作不删除回滚所需的 preserved version | 既有应用版本仍可核验和回滚 |

## 8. 发布门禁

| 编号 | 操作 | 预期结果 |
|---|---|---|
| REL-01 | `npm test` | 现有回归测试全部通过，新增 workflow 测试全部通过 |
| REL-02 | `npm run test:release` | package name、version、白名单和 tarball 检查通过 |
| REL-03 | 在临时 DSH profile 安装候选包 | 安装、启用、重载和设置面板入口正常 |
| REL-04 | 使用真实 DSH Web 执行 shadow 任务 | 事件、后台任务和面板状态与隔离夹具一致 |
| REL-05 | 停用、重新启用和卸载候选包 | workflow 状态和旧提案账本按设计恢复，卸载清理安装目录 |
| REL-06 | 检查候选包内容 | 不含本机绝对路径、凭据、测试账号、qa-results、OpenViking 用户内容或临时日志 |
| REL-07 | 使用 Node 22、24 和 25 执行测试 | 版本差异不改变 attempt、分组和路由结果 |
| REL-08 | 检查文档和链接 | 需求文档、测试文档、发布验证和测试入口互相可达 |

## 9. 通过标准

一个功能版本候选至少满足以下条件。

- WF-E01–E08 全部通过，attemptId 对重试、fork、replay 和重启保持幂等。
- WF-G01–G10 全部通过，工具替换和无依赖换序可以合并，关键约束差异会分组或进入 uncertain。
- WF-R01–R07 全部通过，只有有验收证据的独立尝试进入 successCount。
- WF-T01–T18 全部通过，覆盖判断优先于 create，查询或读回异常进入 needs_review。
- WF-X01–X12 全部通过，后台复盘不阻塞前台，取消、超时和重启可恢复。
- WF-U01–U08 全部通过，shadow、dry-run、uncertain 和失败状态在面板中可解释。
- WF-GOV01–GOV08 全部通过，整包写回、附件、哈希、索引和回滚保持一致。
- REL-01–REL-08 全部通过，候选包通过真实 DSH 隔离门禁。

误合并、漏合并、unknown 被计为成功、needs_review 触发 create、同一 attempt 重复写回、附件丢失、回滚哈希不一致和 shadow 产生远端写入，均属于发布阻塞缺陷。

## 10. 建议的固定回放样本

固定回放文件建议使用 JSONL，每行一个独立任务或任务片段。原始事件只保留测试夹具中的合成内容，所有真实用户数据先转换为脱敏字段。

```json
{"caseId":"WF-G01","attemptId":"a-install-cli-01","goal":"verify plugin installation","actions":["check version","inspect package","restart","verify enabled"],"toolSequence":["shell","read","browser","read"],"outcome":"completed","acceptanceEvidence":["event:12","event:19"]}
{"caseId":"WF-G01","attemptId":"a-install-manager-02","goal":"verify plugin installation","actions":["check version","inspect package","restart","verify enabled"],"toolSequence":["plugin_manager","read","browser","read"],"outcome":"completed","acceptanceEvidence":["event:31","event:39"]}
{"caseId":"WF-G07","attemptId":"a-unknown-01","goal":"verify plugin installation","actions":["check version","inspect package"],"toolSequence":["shell","read"],"outcome":"unknown","acceptanceEvidence":[]}
```

固定回放报告应同时输出精确工具序列基线和语义分组结果，逐项列出合并、拆分、uncertain、路由和模型调用成本，便于未来替换分组算法后做回归比较。

## 11. 测试记录要求

- 每批测试创建独立 run 目录，维护 `STATE.md` 和 `RESULTS.csv`。
- 每个用例完成后立即写入一行结果和对应证据路径。
- 记录测试前后的插件包哈希、源码提交、DSH profile 和 OpenViking 测试账号。
- 区分 `NOT_EXECUTED`、`BLOCKED`、`PARTIAL` 和 `FAIL`，不以批量结论代替单例证据。
- 发生源码、候选包或测试夹具变化时新建 run，不覆盖历史结果。
- 结束前检查后台进程、监听端口、临时 profile 和隔离 OpenViking 服务是否释放。
