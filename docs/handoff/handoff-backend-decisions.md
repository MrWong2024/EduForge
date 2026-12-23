# 关键决策记录（Decisions）

## Owner / Maintenance

本文维护长期工程决策、理由、影响及历史生命周期；当前具体配置事实由 [Config Matrix](./handoff-backend-config-matrix.md) 维护，实现事实以当前代码为准。

- Decision 中出现的测试文件、用例或验证方式仅作为形成该决策时的历史 evidence；当前测试资产、runner、执行方式与证据状态由 [Backend Testing Playbook](./handoff-backend-testing-playbook.md) 维护。
- Decision 默认记录创建时的历史决策；当前仍有效且未被替代的决策可视为 `CURRENT`，既有决策无需逐条补 `Status: CURRENT`。
- 后续替代决策时保留原背景、理由与历史语义，显式标记 `Status: SUPERSEDED`，并用 `Superseded by: Decision N / 当前 Owner 文档` 指向承接来源；历史内容不再作为 current contract。
- 新增长期决策使用当前最大编号的连续下一编号，不重排历史编号，也不复制 Config Matrix 的配置表或环境组合。

## 1) 引入 `classroomTaskId` 做数据隔离（Submission/Job/聚合口径）

**Decision**  
在课堂场景下，`Submission` 与 `AiFeedbackJob` 均携带 `classroomTaskId`，教师/学生 dashboard 聚合以该字段为主键。  

**Rationale**  
同一 `taskId` 可被多个班级复用；若仅按 `taskId` 统计会跨班串数。  
该决策形成时，`classroom-dashboard-isolation.e2e-spec.ts` 用于回归验证跨班隔离。

**Consequences**  
提交、队列、看板三层口径一致，可稳定支持“同任务跨班复用”。  
后续新增报表时默认应优先保留 `classroomTaskId` 维度。  

## 2) 护栏在 Processor 层生效（覆盖 worker + process-once）

**Decision**  
并发控制与本地限流统一放在 `AiFeedbackProcessor` 调用链中，由 `AiFeedbackGuardsService` 执行。  

**Rationale**  
worker 与 debug 的 `process-once` 都走同一 processor，护栏只放一处即可避免策略分叉。  
该决策形成时，`learning-tasks.ai-feedback.ops.e2e-spec.ts`、`learning-tasks.ai-feedback.ops.debug-off.e2e-spec.ts` 与 `learning-tasks.ai-feedback.guards.e2e-spec.ts` 用于回归验证 worker 与 process-once 共用的 processor/guard 链路。

**Consequences**  
无论后台定时消费还是手工触发，都会遵守同一并发与速率上限。  
调优只需改 env，不需要改两套路由。  

## 3) tags 词表必须单一来源（`getFeedbackTags/normalizer`）

**Decision**  
tags 词表只在 `feedback-normalizer.ts` 维护，协议层通过 `getFeedbackTags()` 引用，不建立第二份词表。  

**Rationale**  
若 prompt/protocol/provider 各有一份 tags，会造成模型输出与落库规则漂移。  
当前协议常量直接绑定 `getFeedbackTags()`，已形成单一 SoT。  

**Consequences**  
新增/调整 tags 只改一处，协议和归一化自动同步。  
百炼正式响应的非法标签在协议校验阶段触发 `BAD_RESPONSE`，INFO 也不例外。归一化时，AI INFO 去除标签并保留正文，WARN、ERROR 沿用标签归一化规则。教师反馈与 AI 反馈分别通过独立的写入链路归一化，均遵守 INFO 无问题标签的合同。具体机制见 [Service Card 08](./handoff-backend-service-map.md#service-card-08) 和 [Provider Card B](./handoff-backend-service-map.md#provider-card-b)。

## 4) 严格 JSON 协议 + prompt 资产化 + 解析收敛（可回归）

**Decision**  
Bailian provider 只接受严格 JSON 对象，字段白名单、值域白名单与解析流程固定在 protocol/prompt/provider 三件套。

**Rationale**  
外部模型输出天然不稳定，必须通过协议收敛为可验证结构。  
当前实现对 root/item key、枚举值、meta 结构都做了硬校验。  

**Consequences**  
协议可回归测试，解析失败可定位到明确错误码（如 `BAD_RESPONSE`）。  
模型升级时只要遵守协议，不影响下游存储与报表结构。  

## 5) debug/运维接口必须环境门禁（`AI_FEEDBACK_DEBUG_ENABLED` 默认关闭）

**Decision**  
`/learning-tasks/ai-feedback/jobs*` 接口由 `AiFeedbackDebugEnabledGuard` 门禁；默认 `false`。  

**Rationale**  
该类接口用于队列可观测与手工触发，不应在默认环境暴露。  
当前 guard 在关闭时直接返回 `404`，减少接口暴露面。  

**Consequences**  
线上默认不可见，需显式开启才可调试。  
该决策形成时，相关 E2E 通过显式启用 `AI_FEEDBACK_DEBUG_ENABLED=true` 验证受门禁接口。

## 6) 会话模型采用服务端 Session + HttpOnly Cookie，并限制会话上限

**Decision**  
认证采用服务端 Session（`sessions` 集合）与 HttpOnly Cookie `ef_session`。同一用户在同一凭据版本下最多保留 5 个未过期会话。
登录创建会话和改密后迁入当前会话时，`SessionService` 在各自事务内写入或迁入候选会话并裁剪超额会话。登录事务确认提交后才下发 Cookie，详见 [Service Card 01A](./handoff-backend-service-map.md#service-card-01a)。

**Rationale**  
`docs/auth-baseline.md` 明确要求可控失效、TTL 回收与会话上限治理。  
并发登录与改密迁入也须遵守同一会话上限。

**Consequences**  
支持多端登录但避免会话无限增长。  
认证失效控制在服务端，不依赖客户端 token 自行管理。  

## 7) RBAC 已启用并默认 enforce（兼容期开关可回滚）

Status: SUPERSEDED

Superseded by: [Decision 19](#19-角色授权始终执行)

**Decision**  
`RolesGuard` 已启用并真正执行角色校验：`@Public()` 直通；未命中 `@Roles(...)` 元数据的受保护路由默认 `403`；兼容期可用 `AUTHZ_ENFORCE_ROLES=false` 暂时关闭 enforce。  

**Rationale**  
认证与授权职责已分层：`SessionAuthGuard` 负责登录态，`RolesGuard` 负责角色授权，service 继续保留资源级兜底校验防绕过。  
默认 deny 可避免遗漏注解导致的“隐式放行”风险。  

**Consequences**  
controller 的 `@UseGuards(RolesGuard) + @Roles(...)` 成为授权主门禁，service 校验作为第二道防线。  
出现兼容性风险时可通过 `AUTHZ_ENFORCE_ROLES=false` 快速回滚，再逐步补齐注解与用例。  

## 8) 数据库环境必须 fail-fast（运行期与运维脚本双重校验）

Status: SUPERSEDED

Superseded by: [Decision 17](#17-数据库连接的环境与用途约束)

**Decision**  
`DatabaseModule` 与 `scripts/sync-indexes.ts` 都要求 DB 名与 `NODE_ENV` 命名约定匹配，不匹配立即报错退出。  

**Rationale**  
防止误连 dev/prod 库执行测试或索引同步。  
该规则与 `docs/database-conventions.md`、`docs/e2e-testing.md` 的隔离要求一致。  

**Consequences**  
跨环境误操作风险显著降低。  
配置错误会在启动早期暴露，避免“运行后才发现污染数据”。  

## 9) AI 运行指标报表必须以 `classroomTaskId` 为统计主键

**Decision**  
新增 AI 运行指标报表（ai-metrics）时，所有统计必须以 `classroomTaskId` 作为聚合主键，不允许按 `taskId` 跨班汇总。  

**Rationale**  
同一 `taskId` 可被多个班级复用；若按 `taskId` 统计将破坏课堂隔离语义，导致跨班串数。  

**Consequences**  
所有与 AI 运行相关的报表、成功率、错误分布、反馈产出统计默认继承 `classroomTaskId` 维度。  
后续新增统计能力时，应优先保留该隔离维度，不得回退为 `taskId` 聚合。  

## 10) AI 反馈统一由师生手动申请

**Status**：原 attempt-based 首提自动触发决策已被本决策取代。

**Decision**  
取消 DISABLED、TEACHER_ONLY、MANUAL、FIRST_SUBMISSION_AUTO 四种课堂实例策略。所有提交均不自动入队；学生本人和所属班级有权教师通过正式 API 主动申请，不保存、传输或展示策略字段，也不补写固定 MANUAL。

**Rationale**  
将作品保存与评阅受理分开，统一师生申请入口，同时保留授权、版本固定、幂等与既有执行成本护栏。

**Consequences**  
旧字段缺失或残留均不控制行为，读取不回填、不清理；既有冻结、Job、反馈和用量事实保留。现行接口、数据及配置合同分别由 [API](./handoff-backend-api-map.md#learning-tasks)、[DTO](./handoff-backend-dto-cheatsheet.md#classroomtask-dto--response-family) 与 [Config Matrix](./handoff-backend-config-matrix.md#5-ai-请求与退役配置) 维护。

## 11) 手工触发 AI 入队属于产品能力，与 debug/运维能力分层

**Decision**  
手工触发 AI 入队被定义为产品级能力，而非 debug/运维能力；两类能力必须在权限与门禁层面分离。  

**Rationale**  
debug/运维接口默认受环境门禁控制；产品能力需在权限校验下长期开放，不应依赖 debug 开关。  

**Consequences**  
手工触发接口必须受认证与资源归属校验保护。  
debug 门禁仍保持默认关闭，不因产品能力而放宽。  
AI 触发与 AI 执行保持分层设计，避免职责混淆。  

## 12) `aiFeedbackStatus` 语义统一：无 Job 即 `NOT_REQUESTED`

**Decision**  
AI 状态推导统一口径：存在 Job 映射为执行态；不存在 Job 视为 `NOT_REQUESTED`，而非隐式 `PENDING`。  

**Rationale**  
统一手动申请后，“未入队”具有明确业务语义，必须稳定可观测，并与 dashboard/报表统计一致。

**Consequences**  
状态推导逻辑必须以“是否存在 Job”为第一判断。  
后续新增报表或接口不得将“无 Job”误判为执行中。  
AI 行为从“隐式默认入队”转变为“显式请求驱动”。  

## 13) Submission detail 必须使用稳定读源，且 detail/list 的 `codeText` 边界分离

**Decision**  
师生作品详情主体以服务端的稳定授权读取为准，URL query 用于导航上下文。
detail 接口允许返回 `content.codeText`；课堂任务提交列表接口 `GET /api/classrooms/:classroomId/tasks/:classroomTaskId/submissions` 继续不返回 `content.codeText`。  

**Rationale**  
query 透传只适合承载导航上下文，不适合作为 submission 主体数据的长期来源。  
detail 主视图需要稳定读取 `taskTitle/studentName/language/submittedAt/attemptNo/isLate/lateBySeconds/aiFeedbackStatus/codeText` 等字段。  
列表与详情的数据暴露目标不同，必须分离边界：列表保持轻量并避免代码文本外泄，详情在有权访问前提下可返回代码内容。  

**Consequences**  
早期师生作品详情页以 `GET /api/learning-tasks/submissions/:id` 作为主体读源。现行两页使用 `GET /api/learning-tasks/submissions/:id/with-feedback`，学生编辑后的独立回读仍使用 `GET /api/learning-tasks/submissions/:id`。调用分工见 [Frontend API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈)。
列表接口继续保持“轻量、分页、无 `content.codeText`”约束。  
读取提交详情须有有效的课堂任务关联。学生可读取本人的提交，教师可读取自己负责班级的提交。关联校验及错误语义见 [Backend API Map](./handoff-backend-api-map.md#learning-tasks)。

## 14) AI 默认联调/验收模式采用 `Stub + worker`，`process-once` 仅作 debug/ops

Status: SUPERSEDED

Superseded by: [Decision 18](#18-ai-执行职责分离)

**Decision**  
默认联调/验收模式采用 `Stub + worker`。  
推荐配置为 `AI_FEEDBACK_PROVIDER=stub` 且 `AI_FEEDBACK_WORKER_ENABLED=true`。  
`process-once` 仅用于 debug/ops 辅助，不作为默认交付运行模式。  

**Rationale**  
需要一条可重复验证的真实执行链路：request 只负责创建/确保 `PENDING` job，worker 负责持续消费到 `SUCCEEDED`。  
`process-once` 适合排障与局部验证，但不代表真实运行状态。  
`Stub + worker` 不依赖真实外部 AI，同时覆盖完整 job 生命周期，最适合作为本地开发、前后端联调与人工验收默认模式。  

**Consequences**  
AI 闭环验收默认应在 `Stub + worker` 下进行。  
产品级 request 接口与 debug/process-once 的职责边界保持清晰。  
`Mock Bailian + worker` 可作为更贴近 provider 行为的备选模式，但不是默认前提。

## 15) 真实 AI feedback 主控前移到 Prompt / 协议层，compactor 保持轻量兜底

**Decision**  
百炼 Prompt 默认要求 1 条主反馈，仅当问题类别明显独立且合并会损失可读性时才允许第 2 条。同类问题禁止按行号或位置拆条。
Provider 对全部条目完成协议校验和归一化后，按配置上限与固定上限 2 的较小值保留前若干条。合法反馈超过 2 条不会导致整包拒绝，保留范围外的条目也须通过校验。`AiFeedbackProcessor` 的 compactor 继续在落库前做轻量收敛。
条数控制不等于省略任务或 rubric 的实质评价维度；允许在一条综合反馈中分段交代结论、依据和判断边界。有依据的肯定无需附带修改建议，compactor 不凭空补写问题或通用建议。

**Rationale**  
仅靠落库前收敛会让控制责任过度后置，且难以保证模型原始输出质量。  
把约束前移到 prompt/协议层，可在上游就抑制“多条碎片反馈”和“表扬噪音外溢”。  

**Consequences**  
`Feedback` schema 与 API 路径保持不变，兼容现有前端读取。  
主策略由“模型自由输出 + compactor善后”调整为“prompt/协议先约束 + compactor轻量兜底”。  
`AI_FEEDBACK_MAX_ITEMS` 实际限制保留条数。默认值与取值范围见 [Config Matrix](./handoff-backend-config-matrix.md#4-核心-env-列表与默认值)，处理顺序见 [Provider Card B](./handoff-backend-service-map.md#provider-card-b) 和 [Service Card 13](./handoff-backend-service-map.md#service-card-13)。

## 16) EduForge 项目专属事实从旧宪法文档迁移到 handoff

**Decision**  
2026-06-24 起，旧 7 个宪法文档中的 EduForge 项目专属事实已迁移/补充到 `docs/handoff/**`；`docs/` 下 7 个通用宪法文档只承载通用工程规则。

**Rationale**  
认证、角色、路由、接口、DTO、配置、数据库、测试、AI Feedback 与过程性评价属于 EduForge 项目事实，不应依赖通用宪法文档长期承载。

**Consequences**  
替换 7 个通用宪法文档后，Codex/GPT 续接 EduForge 应优先阅读 `docs/handoff/**`。  
若 handoff 与当前代码冲突，以当前工作区代码为准，并同步修订对应 handoff。  
本决策不改变任何业务接口、DTO、权限逻辑、返回结构或测试代码。

## 17) 数据库连接的环境与用途约束

Status: CURRENT

**Decision**

database connection fail-fast 由运行环境（environment）、database purpose 与 Config Matrix 的正式映射共同约束，不能简化为单一 `NODE_ENV -> databaseName`。
连接前声明的目标必须符合允许映射；连接后仍须验证 actual databaseName，不匹配立即拒绝，不回退到其他数据库。

**Rationale**

同一运行环境可以承载不同数据库用途；仅校验环境命名无法保证用途隔离，目标声明与实际连接必须分别验证。

**Consequences**

具体 databaseName、URI 变量、账号与默认 purpose 统一由 [Config Matrix](./handoff-backend-config-matrix.md) 维护，不在 Decision Log 复制；后续连接入口须遵守环境与用途共同约束的 fail-fast 边界。

## 18) AI 执行职责分离

Status: CURRENT

**Decision**

AI Provider selection、后台 Worker 自动消费与 debug/manual 执行入口属于不同职责，不互相充当 AI 总开关：

- Provider 决定实际 AI 实现，当前支持 `stub` / `bailian`。
- Worker 只控制后台自动消费；关闭 Worker 不禁用 Provider，也不禁止已通过诊断门禁的显式处理。
- `process-once` 是受 debug 门禁与权限控制的手工诊断执行入口，与 Worker 共用 processor；产品 request 只负责确保 job，与诊断执行保持分离。

**Rationale**

将实现选择、自动调度与诊断执行分开，可避免把某次联调组合误当作长期架构合同，同时保持自动与手工处理的执行约束一致。

**Consequences**

各环境 provider / worker / model / mail 组合统一由 [Config Matrix](./handoff-backend-config-matrix.md) 维护，Decision Log 不固定 development/test/browser/production 组合。

## 19) 角色授权始终执行

Status: CURRENT

**Decision**

取消配置绕过，使用 `RolesGuard` 的非 `@Public()` 入口始终执行既有角色授权规则。

**Rationale**

角色授权属于固定安全约束，不应由环境配置关闭。

**Consequences**

既有角色校验规则保持不变；配置退役及残留值行为由 [Config Matrix](./handoff-backend-config-matrix.md#4-核心-env-列表与默认值) 维护。
