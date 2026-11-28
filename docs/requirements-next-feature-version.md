# 下一功能版本需求基线

状态：v0.3.0-beta.1 已开始实现，需求仍以本文为验收基线

适用仓库：`dsh-openviking-skill-evolution`

当前基线：`v0.2.10`，提交 `5a79505`

建议实现版本：`v0.3.0`，最终发布号待发布计划确认

## 1. 背景与目标

插件已经具备会话事件投影、自动复盘触发、结构化审阅响应、提案治理、整包回读、附件处理、回滚和 profile 内 Curator。当前自动复盘仍以单个 session 的事件窗口为边界，尚未回答以下问题。

- 两次独立任务是否属于同一种可复用做法。
- 更换工具或调整没有依赖关系的步骤后，是否仍应计入同一工作流。
- 同一任务失败重试、同一会话追问、fork 或 replay 是否被错误计为多次成功。
- 已有 OpenViking 技能已经覆盖做法时，是否应停止新建。
- 现有技能只缺少一个经过验证的工具变体时，是否应修订已有技能。

本版本的目标是把“重复工作流识别”和“技能写前路由”做成可回放、可审计、可逐步放量的能力。系统先保存结构化影子记录，再进行语义分组和重复信号判断，最后把候选技能送入 `no_change`、`patch` 或 `create` 路由。默认行为继续保留提案、审批和回滚边界。

## 2. 设计原则

1. **证据先于推断**。只有来自已提交 DSH 事件、完整工具结果和明确验收结果的字段才可参与成功计数。模型提炼结果必须引用原始事件序号。
2. **精确序列用于召回，语义字段用于判定**。原始工具序列保留 Vanadis 风格的快速重复信号。最终分组必须比较目标、关键动作、前置条件、依赖、交付物和验收标准。
3. **不确定性单独保留**。证据不足或关键约束缺失时记录 `uncertain`，不跨序列合计，也不触发新建。
4. **一次独立尝试只计一次**。重试、追问、fork、replay 和跨回合补充共享同一个 `attemptId`，最终结果由验收证据决定。
5. **写前查重优先于新建**。候选技能必须先经 OpenViking 召回、正文读取和必要附件读取，再决定 `no_change`、`patch` 或 `create`。
6. **整个技能包作为一个单元**。`SKILL.md`、`references/`、`templates/`、`scripts/`、`assets/` 和相对链接一起参与覆盖判断、提案、回读和回滚。
7. **观察和写回分阶段**。首轮实现应支持 shadow 记录与固定回放，自动写回需要单独的稳定性门槛和明确审批。

## 3. 现状基线

### 3.1 已有能力

- `src/automatic-review.js:4-11` 已定义轮次、工具调用、时长、复盘超时、冷却和失败上限。
- `src/automatic-review.js:49-88` 已对轮次、工具调用、打断、失败、纠正词和时长进行投影，并在达到阈值后安排复盘。
- `src/automatic-review.js:121-139` 已生成有界证据包，最多选择 24 个事件和 12 KiB 内容，并优先保留纠正、用户消息、工具结果和助手消息。
- `src/automatic-review.js:23-29` 已要求审阅器返回严格 JSON，引用已提交事件，并支持 `patch`、`create` 和附件操作。
- `src/evolution.js:148-171` 已按 session 序号去重并保存运行尝试，`src/evolution.js:184-224` 已完成候选草稿、模型审阅、提案绑定和治理提交。
- `src/evolution.js:268-308` 已在工具结果处记录技能读取，在回合结束处排队自动复盘，并按 profile 运行 Curator。
- `src/curator.js:55-80` 已记录技能加载次数和最后使用时间，`src/curator.js:82-95` 已按 30 天和 90 天进行闲置状态迁移。
- `src/ov-adapter.js:90-120` 已支持整包 manifest、正文哈希、附件和目录快照，`src/ov-adapter.js:134-140` 已接入 `/api/v1/skills/find`。

### 3.2 明确缺口

- 缺少跨 session 的 `attemptId`、`workflowId` 和代表证据。
- 缺少目标、前置条件、关键动作、依赖、交付物、验收结果和约束的结构化记录。
- 缺少 `same`、`distinct`、`uncertain` 的语义判定和防止传递式误合并的代表样本比较。
- 缺少基于独立尝试的重复计数和成功率统计。
- 缺少写前使用 OpenViking 技能目录做覆盖判断的统一路由。
- 缺少固定回放数据集、shadow 指标和错误归因报告。

现有 `duplicate` 主要用于提案或 URI 的重复提交，session 序号和 `attempts` 主要用于复盘去重与失败重试，不能替代跨任务工作流语义去重。该范围判断与 v0.2.8 功能核对记录一致。

## 4. 用户与系统场景

### 4.1 同一种做法

用户分别通过 npm CLI 和插件管理器完成同一插件安装验收。两次执行工具不同，但目标、关键动作、交付物和验收标准相容。系统将两次记录归入同一 `workflowId`，成功计数为 2。

### 4.2 无依赖步骤换序

一次执行先核对版本再检查安装包元信息，另一次先检查元信息再核对版本。两步之间没有依赖，系统归入同一工作流。

### 4.3 关键依赖不同

一次执行先迁移再检查数据保留和回滚，另一次执行全新安装冒烟。两者验收目标和前置状态不同，系统分组为 `distinct`。

### 4.4 同一任务重试

同一任务第一次失败后重试，或同一任务通过 replay、fork 和多轮补充完成。系统复用同一个 `attemptId`，只按最终验收证据记录一次结果。

### 4.5 证据不足

目标相同但验收结果、关键依赖或副作用边界缺失。系统记录 `uncertain`，保留候选关系供后续复核，不增加成功重复计数。

### 4.6 已有技能覆盖

OpenViking 已有技能完整描述本次做法，即使当前 session 没有加载该技能，也返回 `no_change`，不生成同题新技能。

### 4.7 已有技能覆盖主流程但缺少变体

已有技能覆盖主流程，本次验证了新的工具替代方法或稳定变体。系统生成指向原技能包的 `patch`，把变体和证据加入已有技能。

### 4.8 独立新方法

已有候选均无法覆盖本次目标、约束和验收方式，且至少达到重复门槛。系统生成私有范围的 `create` 提案。

## 5. 功能需求

### FR-01 任务尝试边界

系统应为每个可观察任务维护以下字段。

| 字段 | 要求 |
|---|---|
| `attemptId` | 一次独立任务尝试的稳定标识，跨回合、重试、fork 和 replay 复用 |
| `workflowId` | 语义分组完成后分配的工作流标识，允许暂缺 |
| `scope` | 当前用户、项目 peer 和可见技能范围 |
| `sessionIds` | 参与该尝试的 session 标识集合 |
| `eventRefs` | DSH 原始事件序号和会话定位，不复制完整原始日志 |
| `status` | `completed`、`failed`、`unknown`、`in_progress` |
| `outcomeEvidence` | 验收结果、工具结果或用户确认的引用 |
| `representative` | 用于后续比较的代表记录和关键约束摘要 |

系统不得仅凭 session 结束、模型输出或工具序列推断成功。没有验收证据的尝试状态为 `unknown`。

### FR-02 结构化证据抽取

系统应从用户消息、助手消息、工具调用、工具结果、错误和验收事件中抽取以下字段，并记录每个字段的事件引用。

- 目标和任务类型。
- 前置条件和执行环境。
- 关键动作及动作依赖。
- 可交换工具或实现方式。
- 交付物。
- 验收标准和实际结果。
- 副作用边界、权限范围和不可替代约束。
- 原始工具序列及其版本化规范化表示。

精确工具序列只作为候选召回索引。工具参数中的凭据、隐私引用和机器专属路径必须沿用现有证据包的脱敏规则。

### FR-03 语义分组

系统应对新尝试和少量候选代表记录做成对比较，返回 `same`、`distinct` 或 `uncertain`，并保存判定理由和证据引用。

`same` 至少要求目标、交付物、关键动作和验收标准相容。没有依赖关系的动作换序、功能等价工具替换和同一目标下的等价实现可以归入 `same`。

`distinct` 至少在前置条件、关键顺序、副作用边界、验收标准或核心交付物上存在实质差异。

`uncertain` 用于关键字段缺失、证据冲突、工具序列相同但约束不完整、或候选之间只能通过传递关系间接相似的情况。新样本必须与分组代表及关键约束比较，避免 A 接近 B、B 接近 C 就自动把 A 与 C 合并。

### FR-04 重复信号

系统应保留 Vanadis 风格的精确工具序列计数作为快速候选信号，初始阈值建议为 3 次。只有完成语义分组后，同一 `workflowId` 下具有验收证据的独立尝试才增加 `successCount`。

`unknownCount` 和 `failureCount` 单独统计。失败样本可以触发复盘，但不能增加成功重复计数。首轮 shadow 同时记录阈值 2 和阈值 3 的结果，发布前依据固定回放和 shadow 数据定稿。

### FR-05 触发时机

保留现有 Hermes 风格触发来源。

- 工具调用或迭代次数达到阈值。
- 回合完成后发现新的可复用验收证据。
- 用户纠正或明确要求记录经验。
- 连续失败后找到可行路径。
- 中断、恢复或重启后出现未完成尝试。
- 同一语义工作流达到重复门槛。

工作流重复信号应安排后台 shadow 评审或提案生成，不得阻塞前台任务。相同 `attemptId`、相同证据窗口和相同设置版本不得重复调用模型。

### FR-06 写前技能查重

在生成 `create` 前，系统应按目标、交付物和关键动作从当前可见 OpenViking 技能目录召回少量候选。每个候选必须读回 `SKILL.md`，必要时读回相关附件和相对链接目标，再比较覆盖关系。

路由顺序如下。

1. 当前任务已加载的技能。
2. 已有的总括或领域技能。
3. 已有技能的支持文件和经过验证的变体。
4. 只有前三类均不覆盖时才允许 `create`。

路由结果如下。

| 结果 | 条件 | 提案行为 |
|---|---|---|
| `no_change` | 已有技能覆盖目标、步骤、约束和验收 | 不新建，记录覆盖技能 URI、证据和理由 |
| `patch` | 已有技能覆盖主流程，但缺少通用变体、约束或验收步骤 | 以已读包的哈希为基线生成正文或附件补丁 |
| `create` | 没有可覆盖的候选，且独立成功尝试达到门槛 | 生成私有技能包提案 |
| `needs_review` | 搜索、读回或语义判定失败 | 保留影子记录，不生成新建提案 |

搜索结果为空不代表没有候选。索引异常、正文不可读、附件缺失和权限不明都必须进入 `needs_review`。

### FR-07 评审输出扩展

现有审阅器 JSON 合约应扩展为能表达工作流与路由信息，同时继续拒绝未引用的证据。

```json
{
  "decision": "approve | reject | no_change",
  "reason": "short explanation",
  "evidence": [{"seq": 42, "kind": "tool/result"}],
  "workflow": {
    "classification": "same | distinct | uncertain",
    "attemptId": "...",
    "workflowId": "...",
    "confidence": 0.0,
    "successEvidence": [{"seq": 42, "kind": "tool/result"}]
  },
  "route": {
    "action": "no_change | patch | create | needs_review",
    "coveredBy": "viking://.../SKILL.md"
  },
  "proposal": null
}
```

如果继续兼容当前 `approve`、`reject`、`no_change` 合约，应在内部把缺省的 workflow 和 route 映射为旧行为，并在 shadow 日志中标记 `legacy_review`。

### FR-08 审计、回放和指标

每次分组和路由都应记录以下信息。

- 输入尝试和代表记录的 ID。
- 候选 URI、召回分数和读回状态。
- 结构化字段及其事件引用。
- `same`、`distinct`、`uncertain` 判定和理由。
- `successCount`、`unknownCount`、`failureCount` 和门槛版本。
- 模型调用次数、耗时、输入字节数和输出状态。
- 最终路由、提案 ID、审批状态和回读状态。

固定回放至少计算误合并、漏合并、`uncertain` 比例、重复建议率、每次触发的模型调用数和耗时。报告必须能从路由结果回到原始 DSH 事件，而不把完整用户内容复制进长期工作流索引。

### FR-09 配置与降级

新增配置应支持以下开关和阈值。

- `workflow.enabled`，默认 `false`，用于首轮 shadow 放量。
- `workflow.repeatedThreshold`，默认 `3`。
- `workflow.semanticCandidateLimit`，默认 `8`。
- `workflow.maxAttemptsPerReview`，默认 `8`。
- `workflow.writeRouting`，默认 `shadow`。
- `workflow.uncertainPolicy`，固定为 `hold`。

OpenViking 搜索、正文读取、附件读取或模型服务失败时，系统保留当前 `no_change` 或草稿行为，不把失败误判为 `create`。关闭新功能时，现有 automatic review、foreground `skill_manage`、Curator、审批、回滚和读后验证行为继续工作。

### FR-10 后台复盘隔离

后台复盘应在独立的异步任务上下文中运行，拥有独立的证据快照和有界的模型调用预算。前台回合优先，后台任务不得阻塞用户输入。

- 复盘任务支持 profile 停止、会话取消和超时取消。
- 同一设置版本、attemptId 和证据窗口只允许一个活动任务。
- 复盘任务读取技能前必须完成候选资格检查，写入前必须通过当前治理模式、owner、私有范围和基线哈希校验。
- 任务失败、取消或模型不可用时保留诊断和重试状态，不重复发送已确认完成的写请求。
- 复盘任务默认只生成 shadow 结果或待审提案，自动应用必须显式启用并继续经过现有治理路径。

### FR-11 技能包体验与治理

技能目录和提案界面应支持渐进式查看。列表只显示名称、描述、状态和最近使用信息，打开技能后再查看 `SKILL.md`，需要时再展开 references、templates、scripts 和 assets。

技能更新提示应说明目标 URI、路由结果、变更文件、基线摘要、证据、审批状态和下一步动作。用户拒绝、跳过、审批、回滚和读后核验的结果应在同一条记录中可追踪。

本版本应补足 Curator 的审计要求。每次归档、恢复、补丁、附件操作和路由结果都保存 before/after 文件哈希、操作者、触发 attemptId、可恢复快照和时间。dry-run 只生成报告，不改变状态或更新时间。归档必须可恢复，自动迁移不得触碰 pinned、locked 或受保护范围的技能。

## 6. 非目标与边界

本版本不把以下事项作为首个功能版本的完成条件。

- 生产环境多写者并发写回。
- 共享技能的自动写回。
- 自动删除或不可恢复合并技能包。
- 仅凭模型相似度进行无证据成功计数。
- 把支持附件展平到另一个技能的正文中。
- 以全局用户数据跨项目合并工作流。
- 取代 OpenViking 的原始事件、技能正文或审计账本。

Curator 的闲置归档、恢复、快照和回滚继续作为独立治理能力。工作流去重只提供候选和路由证据，不直接改变 Curator 的 active、stale、archived 状态。

## 7. 实现分期

### P0 影子数据层

新增 attempt/workflow 影子投影、结构化证据记录、代表样本、固定 JSONL 回放格式和指标计算。暂不改变模型触发和写入路径。

### P1 语义分组

实现候选召回、正文和附件读回、`same`、`distinct`、`uncertain` 判定及传递式误合并防护。使用固定案例回放验证结果。

### P2 写前路由

在现有 `reviewBases`、`ov-adapter`、治理和审批路径上接入 `no_change`、`patch`、`create`、`needs_review`。沿用整包哈希、条件检查、审批、读回、索引核验和回滚。

### P3 Shadow 放量与发布门禁

以同一组输入并行记录精确序列基线和语义识别结果。满足指标门槛后再开放自动提案。自动写回仍需单独确认，不因 shadow 通过而默认打开。

## 8. 验收矩阵

| 编号 | 场景 | 预期 |
|---|---|---|
| W01 | 两种安装渠道完成同一验收 | 同组，成功计数 2 |
| W02 | 版本核对和包元信息检查换序 | 同组 |
| W03 | 迁移回滚验收与全新安装冒烟 | 分组为 `distinct` |
| W04 | 工具序列相同但环境或验收目标不同 | 分组为 `distinct` |
| W05 | 同一任务失败后重试 | 一个 `attemptId`，按最终证据计一次 |
| W06 | replay、fork 和同任务多轮补充 | 一个 `attemptId`，不重复计数 |
| W07 | 目标相同但验收证据缺失 | `uncertain`，不计入成功门槛 |
| W08 | 精确工具序列重复三次但关键约束缺失 | 保留 `uncertain`，不生成 `create` |
| W09 | 已有技能覆盖且未在当前 session 加载 | `no_change` |
| W10 | 已有技能覆盖主流程但缺少工具变体 | `patch`，基线哈希正确 |
| W11 | 无覆盖候选且达到独立成功门槛 | `create`，私有 URI，完整包提案 |
| W12 | OpenViking 搜索或正文读回失败 | `needs_review`，不新建 |
| W13 | 同一证据重启后再次触发 | 不重复调用模型，不重复提案 |
| W14 | 附件与相对链接存在 | 覆盖判断、提案、回读和回滚保留整包 |
| W15 | workflow 开关关闭 | 零新后台任务，旧功能回归通过 |

## 9. 发布门槛

- `npm test`、`npm run test:release` 和既有 DSH 隔离安装回归全部通过。
- 固定回放中的误合并和漏合并样本可逐条追溯到输入证据。
- `uncertain` 不进入成功重复计数，未知搜索或读回结果不触发新建。
- 相同 `attemptId` 在重试、replay、fork 和重启后保持幂等。
- 现有提案哈希、附件快照、审批、写后回读、索引验证和回滚测试保持通过。
- shadow 指标、模型调用成本、耗时、失败阶段和路由结果可在面板或导出报告中查看。
- 发布包不包含本机路径、凭据、测试账户、历史验收目录或 OpenViking 长期用户内容。
- 说明文档明确自动写回、共享技能和多写者并发的实际支持范围。

## 10. 研究依据

Vanadis 的公开项目将重复信号与工具序列关联，并把不同序列映射到已有技能的 `FOLD_INTO` 路由。该思路适合作为快速召回和已有技能复用的起点，但本项目需要补充独立尝试身份、验收证据和不确定状态，避免只按序列计数。[Vanadis dsh-skill-evolution](https://github.com/VanadisGithub/dsh-skill-evolution)

Hermes 的 Curator 记录技能的查看、使用和修订，维护 active、stale、archived 生命周期，并把 LLM consolidation 默认关闭。其文档要求把支持文件和相对链接作为完整技能包处理，同时提供 dry-run、快照、账本和回滚。上述经验对应本项目的整包查重、影子运行和可恢复治理要求。[Hermes Curator](https://hermes-agent.nousresearch.com/docs/user-guide/features/curator)

Hermes 的后台复盘和 review signals 是本项目保留工具调用、迭代、纠正、失败和回合完成触发来源的依据。当前仓库已经在 `src/automatic-review.js` 和 `src/evolution.js` 实现了其中的会话级基础能力，新增需求集中在跨任务证据和写前路由。[review_signals.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/review_signals.py) · [background_review.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/background_review.py)

## 11. 待实现文件方向

以下是实现时的建议拆分，不构成已经完成的代码承诺。

- `src/workflow-evidence.js`，attempt 边界和结构化证据投影。
- `src/workflow-grouping.js`，候选召回、成对判定和代表样本维护。
- `src/workflow-routing.js`，`no_change`、`patch`、`create`、`needs_review` 路由。
- `src/automatic-review.js`，新增 workflow 字段、重复信号和兼容旧响应。
- `src/evolution.js`，跨 session 调度、写前查重和审计记录接入。
- `src/ov-adapter.js`，技能候选召回后的正文与附件读回复用。
- `test/workflow-evidence.test.js`、`test/workflow-grouping.test.js`、`test/workflow-routing.test.js`，固定回放和边界回归。

现阶段先写入需求和固定案例，待需求评审完成后再进入实现分支。

## Sources

- https://github.com/VanadisGithub/dsh-skill-evolution
- https://hermes-agent.nousresearch.com/docs/user-guide/features/curator
- https://github.com/NousResearch/hermes-agent/blob/main/agent/review_signals.py
- https://github.com/NousResearch/hermes-agent/blob/main/agent/background_review.py
