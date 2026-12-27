# 服务职责地图（Service Cards）

## Scope / Owner

本文是后端内部 Service / Provider / Workflow 职责与边界的 Owner，回答“内部谁负责、状态与一致性如何保证”。用于改动前定位影响范围，具体实现以当前 `backend/` 源码或用户指定 commit 为准。

- 维护 Service / Provider / workflow location、domain responsibility、上下游依赖、Service 真正承担的授权/资源边界、state / consistency / idempotency、data isolation、transaction / compensation / recovery、重要 side effects、具有实际意义的性能架构、SoT 与非职责边界。
- 不作为 endpoint inventory、HTTP Method/Path、Controller-level Auth 矩阵、完整 DTO 字段、完整 public response shape、普通 HTTP error inventory、frontend behavior 或 testing evidence 的 Owner。
- “endpoint 对外做什么”由 [Backend API Map](./handoff-backend-api-map.md) 维护；“公开数据长什么样”由 [DTO / Public Data Contract Cheatsheet](./handoff-backend-dto-cheatsheet.md) 维护；本文只描述内部如何承担职责与不变量，跨层采用 `reference, don't restate`。
- 前端消费与展示从 [Frontend API Map](./handoff-frontend-api-map.md) 及对应前端 Owner 获取；测试证据见 [Backend Testing Playbook](./handoff-backend-testing-playbook.md) 与 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md)；配置事实见 [Config Matrix](./handoff-backend-config-matrix.md)。

定位范围：`backend/src/modules/**` 的 Service 与 Provider；本文件不是完整方法签名目录。

全局口径（SoT）：

- 成员关系：`Enrollment(role=STUDENT,status=ACTIVE)` 是唯一权威来源（Enrollment-only）。
- 隔离键：课堂分析/报表/复盘/导出统一按 `classroomTaskId` 隔离，禁止用 `taskId` 做跨班兜底聚合。
- `User`、`Course`、`Classroom` 和 `ClassroomTask` 的 `coordinationSeq` 是可缺省的内部事务计数。首次协调时由 `$inc` 创建并置为 1，此后每次递增 1。计数与同一事务中的关联写入共同提交或回滚。纯协调不改变父记录的 `updatedAt` 和 `__v`。`__v` 留作整条记录的业务版本，接入范围以各模块实际实现为准。

Global SoT 只保留理解跨 Service workflow 必需的稳定不变量，不追加 endpoint、DTO、前端或测试明细；已有专项 Owner 时优先引用。

## Service Card 模板

- Service / Provider: `源码位置`
- Domain / Responsibility: `领域与承担的职责`
- Upstream: `调用方与入口职责`
- Downstream / Dependencies: `下游协作与依赖`
- Consistency / State / Idempotency: `状态、不变量与重复调用约束`
- Isolation: `数据隔离与 Service 实际负责的资源边界`
- Side Effects: `重要读写或外部副作用`
- Important Performance / Recovery: `仅在适用时记录性能架构、事务、补偿与恢复`
- SoT: `源码或权威合同引用`
- Boundary / Non-responsibility: `不承担什么、交给哪个 Owner`

确有助于理解 workflow 时可补少量关键方法名；不要求完整 TypeScript 签名、逐字段 I/O Shape、HTTP error matrix 或 endpoint inventory。

## Maintenance

- 现有 Service / Provider 卡片已按当前 Owner 模板治理；后续新增或修改继续按职责、协作、内部不变量、隔离、副作用、恢复与非职责边界组织，不再使用旧式 I/O、完整签名或 HTTP error matrix。
- 每次更新先区分本层重要事实、其他 Owner 的重复合同与可直接定位的机械源码信息；只压缩后两类，保留内部状态、幂等、并发、补偿、恢复及 SoT。
- 跨层事实引用顶部对应 Owner；卡片编号与锚点作为稳定定位保留。未展开的数据合同以对应源码定位，不在本文件补建 DTO / response inventory。

## Service Card 01

- Service: `backend/src/modules/auth/services/auth.service.ts`
- Domain / Responsibility: Auth 与 Session 协作，校验登录凭据、注销会话并为认证 Guard 解析会话。
- Upstream: 认证入口；`SessionAuthGuard` 的登录态校验。
- Downstream / Dependencies: `UserModel`、`SessionModel`、`SessionService` 与共享密码 helper。
- Consistency / State / Idempotency: 在事务外核对账号状态和密码。`SessionService` 使用首查的 `credentialVersion` 做最终准入，登录回执使用准入事务取得的角色，事务提交确认后才返回登录 Cookie。主节点的一条快照聚合按合法 token 的 hash 关联 Session 和 active User，先核对到期及凭据版本，再校验当前角色。坏角色走通用持久化异常，合法角色变更对同一有效会话生效。成功后向 Guard 提供内部 `sessionId/credentialVersion`。
- Isolation: 会话与用户身份按 `userId` 关联，不使用课堂任务隔离键。
- Side Effects: 登录/注销通过 SessionService 写入或删除会话；验证过程可删除过期会话。
- 师生顶栏注销复用 `SessionAuthGuard` 的页面账号检查。真实会话匹配后才进入注销处理。账号冲突在 Guard 返回，注销服务和清 Cookie 均未执行。退出成功仍以注销回执为准。
- SoT: `backend/src/modules/auth/services/auth.service.ts`；`backend/src/modules/auth/schemas/session.schema.ts`；`backend/src/modules/auth/auth.constants.ts`。
- Boundary / Non-responsibility: 不承担角色授权；会话创建、淘汰及批量失效由 [Card 01A](#service-card-01a) 负责，公开认证合同见 [API Map](./handoff-backend-api-map.md#auth)。

## Service Card 01A

- Service: `backend/src/modules/auth/services/session.service.ts`
- Domain / Responsibility: Session 创建、单个注销与按用户批量失效。
- Upstream: `AuthService` 登录/注销，`UsersService` 改密，`PasswordResetService` 重置密码。
- Downstream / Dependencies: 默认连接的 `UserModel`、`SessionModel`、共用 Mongo 事务执行器、`randomBytes` 与 SHA-256。
- Consistency / State / Idempotency: 登录与改密迁入在事务内按用户 ID、active 状态和目标凭据版本递增 `User.coordinationSeq`。同一 Mongo 客户端及 session 内完成候选写入与裁剪。事务提交生效时会话正式计入额度，同账号同版本最多保留 5 个未过期会话。准入条件不满足时不创建或裁剪，其他事务也看不到未提交候选。改密先提交同时匹配业务版本与凭据代次的密码更新，当前会话按既有过渡窗口随后迁入。注销先校验 token 格式，再按 hash 删除。
- 登录在协调写返回的 User 中校验本次回执所需的角色，再插入和裁剪 Session。发现角色损坏时回滚事务。
- Isolation: 按 `userId + credentialVersion` 隔离淘汰与清理。改密仅将指定当前 Session 从精确旧版本晋升到新版本，条件含 `_id/userId/旧版本/未过期`，不 upsert、不重建、不续期；其它旧凭据清理只处理 `< 新版本`。
- Side Effects: 创建或晋升会话时在同一事务内协调 User。单独注销或清理旧会话不触发协调写。Service 初始化不主动执行索引 DDL，索引生命周期见 [Config Matrix](./handoff-backend-config-matrix.md#1-数据库连接串与索引治理)。
- 配额裁剪在主节点事务快照中一次读取同用户、同目标凭据版本且未过期的全部候选。仅在超额时读取并核对用于排序的 `createdAt` 和 `updatedAt`，按 `updatedAt` 降序保留前 5 条。同毫秒时 `updatedAt > createdAt` 的候选优先，仍并列时按 `_id` 降序。两日期相等是合法状态。
- 迁入通过精确条件原子更新源会话，根据匹配结果判断源记录是否命中。模型在迁入时更新 Session 的 `updatedAt`。若已完成 User 协调写但源会话未命中，事务正常提交并返回 `false`，保留该次协调计数。超额裁剪所用的排序时间损坏时走通用持久化异常。登录事务回滚候选写入、额度协调和裁剪。改密迁入事务回滚迁入、额度协调和裁剪，先行提交的密码、业务版本和凭据代次仍有效，旧 Cookie 随凭据版本失效。
- Important Performance / Recovery: 后续登录仍可按正常额度淘汰迁入会话。登录 token 由 32 个随机字节生成，数据库保存不可逆 `tokenHash`。事务重试沿用候选 `_id` 和 hash。提交结果不明时只确认原事务。
- SoT: `backend/src/modules/auth/services/session.service.ts`；`backend/src/modules/auth/schemas/session.schema.ts`。
- Boundary / Non-responsibility: 不校验业务角色或课堂权限；会话有效期与 Cookie 配置见 [Config Matrix](./handoff-backend-config-matrix.md)。

## Service Card 01B

- Service: `backend/src/modules/mail/mail.service.ts`
- Domain / Responsibility: 统一邮件发送与密码重置邮件组装。
- Upstream: `PasswordResetService`。
- Downstream / Dependencies: `ConfigService`、`Logger`、smtp 分支的 `nodemailer`。
- Consistency / State / Idempotency: log 分支仅记录 provider、收件人与主题，不记录正文、重置链接、token 或 SMTP 凭据；smtp 分支使用配置发件人。
- Side Effects: log 分支仅日志；smtp 分支发送外部邮件。
- Important Performance / Recovery: 启动配置校验负责 SMTP 模式必需的发件地址、主机、用户名和密码。MailService 消费配置工厂投影的 provider、发件人名称及 secure，保留对投影端口的数值校验，仅在 SMTP 模式创建 transporter。发送失败向调用方抛出，由调用方承担业务补偿。
- SoT: `backend/src/modules/mail/mail.service.ts`；`backend/src/config/env.validation.ts`；`backend/src/config/configuration.ts`。
- Boundary / Non-responsibility: 不管理 reset token 或 Session；配置条件、值及环境组合见 [Config Matrix](./handoff-backend-config-matrix.md#4-核心-env-列表与默认值)。

## Service Card 01C

- Service: `backend/src/modules/auth/services/password-reset.service.ts`
- Domain / Responsibility: 协调用户、一次性 reset token、邮件及 Session 的密码重置流程。
- Upstream: 忘记密码与重置密码入口。
- Downstream / Dependencies: `UserModel`、`PasswordResetTokenModel`、`MailService`、`SessionService`、`ConfigService` 与共享密码 helper。
- Consistency / State / Idempotency:
  - 新用户的 `passwordResetRequestedAt` 默认保存为显式 BSON `null`。申请重置时，User 单文档按 active、读取的 `credentialVersion` 及字段自身的 BSON 类型原子占位。只接受显式 BSON `null`，或不晚于 `now−60 秒` 的标量 BSON `Date`，命中时保存本次 `now`，不推进 `__v` 或 `credentialVersion`。占位未命中沿用匿名 HTTP `200` 和统一文案，不创建 token、不发送邮件、不作废已有 token，也不补写缺失字段。
  - 数据库只存 `tokenHash`；token 显式保存占位时的凭据代次和从 User 复制的 `requestedAt`，不从 `createdAt` 推断代次。签发后只使更早 `requestedAt` 的凭据失效；最新 User 时间立即取代旧请求。
  - 新密码合法性校验后，先只读确认 token 未使用、未过期，再核对 active User 的凭据版本与重置请求时间。预检与最终 User CAS 均要求 `passwordResetRequestedAt` 本身为标量 BSON `Date` 且精确等于 `token.requestedAt`。以本次预检读取的 `User.__v` 为起点，确认合法且可递增后执行 bcrypt，哈希成功后重新取得当前时间，原子消费仍未使用且未过期的同一 token，再按 User 的 `_id`、active、token 凭据代次、上述时间条件与预检业务版本写新 hash，同次将 `credentialVersion` 和 `__v` 各加 1。预检或最终 CAS 未命中都返回 HTTP `400` / `RESET_TOKEN_INVALID`。预检未命中时 token 尚未消费。最终 CAS 未命中时 token 维持已消费，本次请求不改密码或版本，也不执行成功后的旧凭据清理。
  - 密码更新后的 Session/token 清理只处理 `< 本次新凭据代次`，不误删之后签发的凭据；旧版本失效由认证版本条件保证。
- Isolation: 按 `userId` 及占位时间/凭据版本隔离冷却、请求替代和清理。
- Side Effects: 原子写 User 占位、写 token、发邮件、CAS 更新密码及版本、清理旧凭据；Service 初始化不主动执行索引 DDL。
- Important Performance / Recovery: TTL 不替代有效性检查。发信失败只失效本次 token，不回退或清空 User 占位时间。改密、重置及导入也不清空该时间。最终 User CAS 未命中后须重新申请链接。User 已更新后的后续故障可能部分生效，不自动回滚或重放。
- SoT: `backend/src/modules/auth/services/password-reset.service.ts`；`backend/src/modules/auth/schemas/password-reset-token.schema.ts`。
- Boundary / Non-responsibility: 防邮箱枚举的公开响应见 [API Map](./handoff-backend-api-map.md#auth)；输入校验定位该 Service 使用的密码 helper 与 Auth DTO，不在本卡复制消息和字段矩阵。

## Service Card 02

- Service: `backend/src/modules/users/services/users.service.ts`
- Domain / Responsibility: 当前用户资料读写、改密及其 Session 失效协调。
- Upstream: 用户资料与改密入口。
- Downstream / Dependencies: `UserModel`、`PasswordResetTokenModel`、`SessionService` 与共享密码 helper。
- Consistency / State / Idempotency: `User.__v` 是整条用户记录的业务版本。`credentialVersion` 用于校验凭据代次。登录与改密后的会话迁入只推进 `coordinationSeq`，不改变前两者。
- 资料 GET 和 PATCH 校验实际角色和业务版本。PATCH 在主节点核对当前用户、active 和 Guard 的凭据代次，再校验 `expectedVersion`。按提交字段比较规范化后的净变化，无变化直接返回。实际写入同时匹配 `_id`、active、原凭据代次和原业务版本，只更新有变化的资料字段、刷新 `updatedAt` 并将 `__v` 加 1。回执直接取自本次写入返回的文档。
- 自助改密以读取密码时的 `__v` 为操作起点。校验原文当前密码和新密码后，按 `_id`、active、Guard 的凭据代次及起点业务版本原子写入新 hash，`credentialVersion` 和 `__v` 各加 1。仅将 Guard 指定的当前 Session 从精确旧代次晋升，不续期或重建。其余 Session/reset token 仅清理 `< 新凭据代次`。
- 资料和改密条件写入未命中时复核主节点事实，优先处理账号资格及凭据失效，仅在确认业务版本变化时返回版本冲突，不重放写入。改密先行提交后，迁入失败不回滚密码和两个版本。
- Isolation: 所有操作绑定当前会话用户；公开资料读取采用 `lean + select` 最小投影。
- Side Effects: 写资料、CAS 更新密码及版本、由 [Card 01A](#service-card-01a) 在会话额度事务内晋升当前 Session、清理旧凭据。
- SoT: `backend/src/modules/users/services/users.service.ts`；`backend/src/modules/users/schemas/user.schema.ts`；`backend/src/modules/auth/schemas/session.schema.ts`。
- Boundary / Non-responsibility: 公开可写字段、密码 validation 与安全暴露见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#users)；公开行为见 [API Map](./handoff-backend-api-map.md#users)。

### 教学资源持久化时间与迟交设置

- Course、Classroom、ClassroomTask、Task、Submission、Feedback 的 `createdAt` 和 `updatedAt` 由 Mongoose timestamps 维护。日期按[数据库规范 §6](../database-conventions.md#当前数据契约与存量对齐)在各入口用于原有窗口、排序、计算和响应。纪元、纪元以前和相同时间均可读取。首次提交事实仍取 `submittedAt`。
- 分页总数沿用同一查询范围，包括实际参与过滤的关联模板状态。教师看板需要班龄时使用班级自己的 `createdAt`。无提交时最近提交时间为 null。
- 入班在同一事务内校验班级回执，失败时回滚协调写和成员变更。课堂任务设置及状态更新在写入前校验本次操作及回执实际依赖的既有字段，设置更新保留字段级写入。
- 迟交判定在确实过期并需要判定时消费严格的 `allowLate`。合法省略意味着允许迟交。完整响应、写入回执和教学导出的公共投影保留 `settings` 的缺省与对象形状，对合法对象只取 `allowLate`，在实际消费时校验该值。设置 PATCH 保留库中未提交的内部 Mixed 键。
- 课堂实例发布时写入 `publishedAt`，已提供的 `dueAt` 转为日期。正式写入以省略表示无截止。纪元、纪元前日期和截止早于或等于发布均有效。设置 PATCH 清空使用 `$unset`。
- 作品的迟交事实继续取受理时刻，下一次编辑资格使用回执判定时刻和当时读取到的设置，回执读取共用原事务截止。学生看板对无截止任务依发布时间分组与排序。周报保留 `createdAt` 窗口并读取到期所需的 `dueAt`，AI 学习分析沿用 `publishedAt` 窗口与排序。过程性评价的任务范围见 [Card 08G](#service-card-08g)。

## Service Card 03

- Service: `backend/src/modules/courses/services/courses.service.ts`
- Domain / Responsibility: 课程持久化、状态动作及空课程删除。
- Upstream: 课程管理入口。
- 完整课程、总览及包含课程分类的班级摘要直接投影 `courseLabel`，保留省略和“未分类”枚举。课程更新在原条件写中保护回执所需的未修改分类，允许显式覆盖或 `$unset` 清空。依赖摘要的班级写入在原事务内校验，失败时回滚。
- Downstream / Dependencies: `CourseModel`、`ClassroomModel`、`UserModel`，删除复用既有课堂事务连接。
- Consistency / State / Idempotency: `unique(createdBy,code)` 防重复课程。PATCH 和专用归档共用更新逻辑。在 `primary` 按归属读取，先检查状态及归档禁改条件，再匹配 `expectedVersion`，最后判断净变化。无变化保留版本及 `updatedAt`。有变化时按 ID、`createdBy`、合法状态和原始预期版本更新变化字段，`__v` 同次加 1，以写后文档构造回执。省略分类时用 `$and` 同时保留标量版本和分类合法性表达式。
- 条件未命中时从 `primary` 按原归属复读一次。缺失返回 404，归档禁改返回 400，确认业务版本变化返回 409。不得按目标值补判成功或自动重放。
- 删课在命名连接事务内按归属读取并核验版本，再按归属和原始预期版本删除课程。删除命中后在同一 session 检查全部班级引用，有引用即回滚。成功返回被删课程 ID 和原版本。事务重试仍使用调用方原始版本。删除与 [Card 04](#service-card-04) 的建班操作竞争同一 Course，后者写入 `Course.coordinationSeq`，遵循 [Card 07](#service-card-07) 的事务期限与重试规则。
- Isolation: Service 内 `ensureTeacher` 校验及 `createdBy` 归属过滤；课程分类只是分类坐标，不是额外实体绑定。
- Side Effects: 写入、更新或删除课程记录。
- Important Performance / Recovery: 分页查询与计数并行；重复键转为受控业务拒绝，不绕过唯一约束。
- SoT: `backend/src/modules/courses/services/courses.service.ts`；`backend/src/modules/courses/schemas/course.schema.ts`。
- Boundary / Non-responsibility: 生命周期与删除拒绝见 [API Map](./handoff-backend-api-map.md#courses)，字段归一化/白名单及分页合同见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#courses)。

## Service Card 04

- Service: `backend/src/modules/classrooms/services/classrooms.service.ts`
- Domain / Responsibility: 班级管理、加入/移除成员，以及看板、周报、过程性评价、导出与 AI 分析的委托入口。
- Upstream: 班级与班级统计入口。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`EnrollmentModel`、`CourseModel`、`UserModel`、`EnrollmentService`，以及教师/学生看板、周报、过程性评价、导出、AI Learning Analytics 专用 Service。建班、删班与入班复用既有课堂事务连接。
- Consistency / State / Idempotency:
  - 建班在同一事务内按课程 ID 和作者递增 `Course.coordinationSeq`，不改变课程业务版本或 `updatedAt`。已归档课程仍可建班。校验取回的课程摘要后才写入 Classroom，状态损坏时回滚事务。与 [Card 03](#service-card-03) 的课程删除竞争同一文档，遵循 [Card 07](#service-card-07) 的事务规则。
  - joinCode 分配最多尝试 8 次。仅本轮 Classroom 插入明确命中 joinCode 唯一键且事务已结束时才换码开启新事务。提交结果不明时只按共用规则确认原事务。
  - PATCH 和专用归档共用更新逻辑。在 `primary` 按归属读取，先检查状态及归档禁改条件，再匹配 `expectedVersion`，最后判断净变化。无变化保留版本及 `updatedAt`。按 ID、`teacherId`、合法状态和原始预期版本一次写入变化字段并将 `__v` 加 1，回执采用实际写后班级和原入口读取的课程摘要。条件未命中时从 `primary` 按原归属复读一次。缺失返回 404，归档禁改返回 400，确认业务版本变化返回 409。不得按目标值补判成功或自动重放。
  - 单项班级详情在命名连接的同一只读快照内串行读取班级、请求人角色、学生的 ACTIVE Enrollment 和返回的课程摘要。成员判定委托 EnrollmentService 并沿用该 session。教师 owner 仍可直接查看，沿用既有 403/404。
  - 删班在命名连接事务内按 ID 和归属读取并核验版本。删除条件同时匹配归属和原始预期版本，重试不更换版本。确认删除后用同一 session 顺序检查 Enrollment 和 ClassroomTask 引用。任一关联都会回滚删除，包括 REMOVED 历史和任意任务状态。旧成员数组不参与判断。成功回执使用被删班级 ID 和原版本。
  - 入班先用加入码及确认时指定的班级 ID 绑定目标。事务每次尝试均按同一 ID、加入码和 ACTIVE 状态递增 `Classroom.coordinationSeq`，在同一 session 核对课程摘要和班级回执后委托 [Card 08A](#service-card-08a) 处理本人关系。需要重新确认或其他拒绝时，回滚本次协调。
  - 移出在同一快照事务内核对教师归属、构造班级回执并按原始成员版本操作，不要求班级为 ACTIVE。入班及移出将本次事务确认的成员结果附在班级回执中，提交后不另查。班级或课程回执依赖损坏时不改变关系。移出不改变班级协调计数、版本或时间戳。
  - 入班与 [Card 07](#service-card-07) 的发布共用 `Classroom.coordinationSeq`，与删班、归档竞争同一 Classroom。协调不改变班级 `__v` 和 `updatedAt`。入班与移出均在成员写入前校验完整回执所需的班级版本，不维护或回填旧成员数组。
- Isolation: Service 负责管理/加入角色及 `teacherId` 归属边界；成员判定委托 EnrollmentService。向统计 Service 委托前保留角色校验，下游按课堂任务隔离。
- Side Effects: 班级管理写 Classroom，建班事务同时协调 Course。入班协调 Classroom，首次入班和重新激活写 Enrollment，移出只写 Enrollment。统计委托本身不写业务数据。
- Important Performance / Recovery: 班级列表按页批量查 Course，关联课程缺失不阻断班级读取。正式成员分页列表由 `EnrollmentService.listStudentsByClassroomPage` 按 `joinedAt` 降序、同一时间按 Enrollment 的 `_id` 降序分页，再按页批量查 User，避免 N+1。 仅正式名册将每项关系的 `__v` 映射为 `enrollmentVersion`，用户缺失时仍跳过该项。
- SoT: `backend/src/modules/classrooms/services/classrooms.service.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`；`backend/src/modules/classrooms/enrollments/schemas/enrollment.schema.ts`。
- Boundary / Non-responsibility: 不在入口 Service 重算专用报表；公开生命周期与成员读取行为见 [API Map](./handoff-backend-api-map.md#classrooms)，公开数据见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#classrooms)。

## Service Card 05

- Service: `backend/src/modules/classrooms/services/teacher-classroom-dashboard.service.ts`
- Domain / Responsibility: 聚合课堂任务进展、提交、AI 状态、tags 与归档建议。
- Upstream: `ClassroomsService.getDashboard`。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`FeedbackModel`、`AiFeedbackJobModel`、`UserModel`、`EnrollmentService`。
- Consistency / State / Idempotency:
  - 一次批量读取班级 ClassroomTask 与关联模板，展示列表、已发布任务数和归档建议均从这批数据派生。展示只纳入状态符合筛选且有模板的实例，模板当前状态不参与展示筛选。同一次作品聚合派生归档建议的最近提交时间与可见任务行的提交、迟交统计。最近时间覆盖本班全部实例，包括不可见、缺模板和学生已不在班的历史作品。
  - 逐任务行的当前 ACTIVE Enrollment、作品聚合、Job 状态和 AI 来源 tags 在命名连接的同一只读快照内串行读取。可见任务行的提交数、AI 分类和 tags 共用该作品聚合纳入的作品 ID。tags 保留 top 5，未请求数为 `max(0, submissionsCount-requestedCount)`，缺失聚合补零。
  - 归档建议只针对 ACTIVE 班级，要求无当前活跃任务、最近 30 天无学生提交且通过 30 天新班级保护；建议专用的活跃任务判定要求实例 ACTIVE、模板 PUBLISHED，且截止未超 30 天缓冲，或无截止但发布在 90 天内。该判定不受是否包含关闭任务影响。
- Isolation: 先校验班级 `teacherId`。最近提交限定本班全部实例，行统计、AI 和 tags 限定最终可见 `classroomTaskIds`。
- Side Effects: 只读聚合；归档建议不执行归档或其他写操作。
- Important Performance / Recovery: 聚合结果用 Map 合并。模板发布者按 `Task.createdBy` 批量查 User。无任务返回空聚合。
- SoT: `backend/src/modules/classrooms/services/teacher-classroom-dashboard.service.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`。
- Boundary / Non-responsibility: 公开任务可见性与响应投影见 [API Map](./handoff-backend-api-map.md#classrooms)；不把归档建议判定混成普通看板过滤或自动生命周期动作。

## Service Card 06

- Service: `backend/src/modules/classrooms/services/student-learning-dashboard.service.ts`
- Domain / Responsibility: 按学生有效成员关系组织当前学习任务，关联最新提交、AI 状态与完成态。
- Upstream: `ClassroomsService`，由其执行学生角色校验。
- Downstream / Dependencies: `ClassroomModel`、`CourseModel`、`ClassroomTaskModel`、`SubmissionModel`、`FeedbackModel`、`UserModel`、`AiFeedbackJobService`、`EnrollmentService`。
- Consistency / State / Idempotency: ACTIVE Enrollment、ACTIVE 班级与实例、最新尝试及对应 Job 和反馈均在同一命名连接的只读快照内串行读取。模板当前状态不参与运行态过滤。先按截止时间或无截止任务的发布时间确定可见性，再分页班级分组。无可见任务的班级不形成空分组，total 从最终分组计算。最新尝试按 `attemptNo`、`createdAt` 依次降序选取。
- Isolation: 提交查询限定当前学生及最终返回的已授权课堂实例 ID 集合（`classroomTaskIds`），不查询无关联提交，也不以同模板唯一实例推测归属。完成态只读取 `myLatestSubmission.submissionId` 的反馈，不按 taskId、classroomTaskId 或 studentId 粗聚合历史反馈。
- Side Effects: 只读。
- Important Performance / Recovery: 批量读取当前页班级的课程和教师。MongoDB 按任务实例返回实际提交条数和最近一次提交的轻量字段，按尝试号、创建时间依次判定最近记录。用这些最近提交 ID 按 [Card 07](#service-card-07) 的只读快照约定读取 Job 与完成态反馈。无提交保留空最新提交状态，无 Job 使用 NOT_REQUESTED。完成态来源与严重度优先级见 [Card 08D](#service-card-08dfeature-my-task-detail-z3)。
- SoT: `backend/src/modules/classrooms/services/student-learning-dashboard.service.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`。
- Boundary / Non-responsibility: 公开历史窗口、状态展示及关联摘要的空值合同见 [API Map](./handoff-backend-api-map.md#classrooms)；不把模板资产状态当成学生运行态。

## Service Card 07

- Service: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts`
- Domain / Responsibility: 发布与管理课堂任务实例，查询可发布模板，组织实例提交与 Z3/Z4 聚合。
- Upstream: 课堂任务管理、实例提交及实例聚合入口。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`TaskModel`、`SubmissionModel`、`AiFeedbackJobModel`、`FeedbackModel`、`UserModel`、`EnrollmentService`、`AiFeedbackJobService`、`LearningTasksService`、`AiContextReaderService`。
- Consistency / State / Idempotency:
  - 课堂发布在同一只读快照内核对班级 owner 和 ACTIVE 状态、模板归属或共享资格及 PUBLISHED 状态，再比较持久化 `Task.__v` 与原始 `expectedTaskVersion`。此处确定模板版本。版本匹配后才从该行生成并校验 `taskSnapshot`，在写事务外通过 `AiContextReaderService` 一次校验 ZIP 引用。此后模板变化不重新选版，写事务及重试均复用冻结内容、量规及资料引用，不写 Task。
  - 写事务按班级 ID 和教师归属递增 `Classroom.coordinationSeq`，不改变班级 `__v` 或 `updatedAt`。核实返回的班级仍为 ACTIVE 后才用同一 session 插入 ACTIVE、版本 0 的 ClassroomTask。与 [Card 04](#service-card-04) 的删班和入班竞争同一 Classroom。实例插入明确命中 `unique(classroomId,taskId)` 时按重复发布拒绝，父班级协调写随事务回滚。
  - 新课堂发布从符合 [Task 写入值域](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family) 的来源模板读取难度构造快照。持久化快照的难度保留原字符串，包括合法空串。
  - 设置和状态共用 `patchClassroomTask`。按班级和实例从主节点读回源状态，先核对转换或可编辑资格、冻结快照及回执依赖，再核对 `ClassroomTask.__v` 与原始 `expectedVersion`。设置仅写净变化。截止值按毫秒比较，清空用 `$unset`，`settings.allowLate` 用点路径更新，缺省与显式 `true` 不等价。无变化时在模板元数据查询后复读并复核，返回当前完整实例，不改版本或时间戳。
  - 实际写入前确认版本可递增。用班级、实例、精确标量源状态和 `recordVersionFilter(expectedVersion)` 原子限定更新，同次 `$inc: { __v: 1 }`，不改 `coordinationSeq`。回执复用已校验的教学投影，版本、状态、设置及时间取同一次写后文档。未命中按原范围从主节点复查一次，区分实例缺失、业务状态拒绝和已确认的版本冲突，仍无法解释则返回通用 `500`。状态转换不要求无作品，保留的 RECALLED 实例仍占用同班模板唯一键。公开转换与竞争结果见 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)。
  - 教师删除核实班级归属后，在事务内按班级和实例读取 `_id` 及 `__v`，核验原始 `expectedVersion`，按同一范围和版本条件执行 `deleteOne`。须确认恰好删除一条，再在同一 session 顺序检查 `Submission` 和 `AiFeedbackJob` 的直接引用。任一引用存在即回滚。成功返回实际 ID 和删除前版本，物理删除不递增版本。事务重试保留原预期版本。删除、设置及状态写入均与 [Card 08](#service-card-08) 的提交协调写竞争同一 ClassroomTask。
  - 复用课堂事务执行器的写入路径共用本节规则。每次事务调用从单调时钟计算 10 秒截止，事务体、明确可重试的尝试、提交和确认共用剩余量。到期不发起业务写入、新尝试或提交确认。在途提交明确成功时按成功处理。事务专池关闭驱动自适应重试，首次提交可能只带 `RetryableWriteError` 标签。应用按公开错误类型、标签和明确排除项判断，结果未知时只允许在预算内确认一次同一 session 的同一事务，不重跑事务体。
  - 事务使用同一数据库内的专用连接池。驱动公开会话 API 的收尾使用该池的有限连接、排队及 socket 阶段，并等待已发操作、必要的 abort 和 session 释放。10 秒约束应用发起操作的时间，完成收尾和 HTTP 返回可能晚于该截止。
  - 发布在原模板查询中还原量规的字面值，将对象随同教学内容冻结到实例。发布回执、课堂列表与详情、学生任务详情和 Worker 评阅消费实例的冻结量规。量规读投影见 [Card 08](#service-card-08)。师生看板、作品详情和 AI 分析只校验实际用于响应的教学投影。公开教学内容由 publicTaskContent 投影，省略内部资料引用。发布回执的模板元数据取选定时的 Task，后续实例查询读取当前模板资产元数据。
  - 发布候选查询取本人模板与明确共享模板的并集，再应用发布状态及已发布 taskId 排除。候选 `version` 由同一聚合行的 `Task.__v` 校验后映射。`taskSnapshot` 不含模板或实例版本，嵌套教学内容不公开模板版本。共享分支只匹配持久化标量 `SHARED`。直接发布在选定快照时核对同一可见性边界。难度按保存值精确匹配，与既有课程分类、知识模块和 onlyMine 条件取交集，同一最终 filter 用于分页前查询和总数统计。仅在省略模板分类筛选时读取班级课程分类用于优先排序。参数校验见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#发布候选模板)。
  - 提交入口检查学生身份、Enrollment ACTIVE、课堂归属及班级/实例 ACTIVE，再通过 `createSubmissionForClassroomTask` 将实例主键和调用方原始 `expectedClassroomTaskVersion` 传入 [Card 08](#service-card-08) 的提交事务。教师设置先写入时依当前资格及原实例版本分流，学生提交先成功则教师仍可用原实例版本修改设置或状态。
  - 课堂任务列表、单项课堂任务详情与学生任务详情在各自的只读快照内核对有效成员、课堂和任务范围，读取实例及发布时的题目快照。完整实例的 `version` 和学生任务详情的 `classroomTask.version` 均从对应实例的 `__v` 校验后映射。单项详情的角色与成员查询使用同一命名连接 session，沿用教师 owner 和既有 403/404。学生任务详情、学生看板和教师学习轨迹在各自的外层快照内串行读取相关尝试、Job 和反馈。
  - 教师课堂作品列表在命名连接的同一只读快照内串行读取班级和实例归属、ACTIVE Enrollment、作品分页与 total、学生公开资料、Job 和全来源反馈数。作品按 `submittedAt` 降序、同一时间按 `_id` 降序分页。关联读取限定当前页作品 ID，空页直接返回。并发更新后，在途响应可以交付自洽的旧视图，后续请求重新读取。
- Isolation: 查询与统计按 `classroomTaskId`，成员全集来自 Enrollment ACTIVE；不得按底层 taskId 跨班兜底。模板状态不决定既有实例学生运行态。
- Side Effects: 写 ClassroomTask，发布事务同时协调 Classroom，插入失败时一并回滚。学生提交委托 LearningTasksService 写 Submission，不创建 AI Job 或自动固定评阅版本。
- Important Performance / Recovery: 列表用 aggregate 构造页数据与计数；模板发布者批量查 User。提交列表按页批量关联公开用户信息、job 状态及全来源 feedbackCount，缺失计数补零，避免 N+1。
- SoT: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts`；`backend/src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`。
- Boundary / Non-responsibility: 完整状态转换/拒绝与 participationStatus 的公开合同见 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)，输入与返回数据见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#classroom-tasksclassrooms-子资源)。公开 settings 仅白名单投影 allowLate，不展开 Mongo Mixed 残留；participation 投影不计算截止、迟交或冷却；动作写入口仍是最终校验。

## Service Card 08

- Service: `backend/src/modules/learning-tasks/services/learning-tasks.service.ts`
- Domain / Responsibility: 管理任务模板，创建 Submission，读取提交详情，写教师反馈，协调手工 AI 申请与任务统计。
- Upstream: 任务/提交/反馈入口；`ClassroomTasksService` 的实例提交流程。
- Downstream / Dependencies: `ConfigService`、`TaskModel`、`SubmissionModel`、`FeedbackModel`、`ClassroomTaskModel`、`ClassroomModel`、`UserModel`、`EnrollmentModel`、`AiFeedbackJobService`、`AiContextReaderService`。
- Consistency / State / Idempotency:
  - 模板列表、详情和写入回执从同一份模板记录读取教学内容与 `Task.__v`，校验后公开 `version`。编辑、发布和归档从主节点读取，按入口核实归属、状态和必要持久化字段，再匹配 `expectedVersion`。
  - PATCH 仅写入显式提交且按持久化语义有净变化的字段。标题、知识模块、可见性和分类先规范化，说明保留原文。分类清空用 `$unset`，缺省与 `未分类` 分开处理。难度缺省与空串、资料引用缺省与空数组分别区分。字段格式见 [DTO Task template](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family)。
  - PATCH 由 AiContextReaderService 校验替换后的资料或省略时的现有资料。按路径及条目顺序比较引用数据值。无净变化时校验后从主节点复读，重新确认权限、状态和版本后返回，保留 `updatedAt`。首次发布也校验引用。资料校验期间的模板变化由同一业务版本保护。
  - 量规仍作为 BSON 对象保存。消费量规的查询及写后投影在 Mongo 用 `$toString` 编码对象，应用还原 JSON 字面值后用于响应及净变化比较。缺省、null 和空对象各自保留。对象属性排列顺序不影响比较，数组顺序参与比较。
  - 实际编辑、首次发布和归档先确认版本可安全递增，在同一单文档更新中匹配模板 ID、作者、源状态和操作起点版本，约束可见性和分类的合法值，更新业务字段并将 `__v` 加 1。首次发布时间与 DRAFT → PUBLISHED 同次写入，回执取实际写后文档。条件未命中时按原范围从主节点复读一次，优先处理权限、状态和持久化异常。仅确认版本变化时返回版本冲突，无法解释的未命中返回通用 500，不重放写入。
  - 模板承担资产管理，ClassroomTask 承担教学运行态。内容编辑不隐式改变状态，同状态输入忽略后继续编辑。PUBLISHED 同版重复发布直接返回当前记录，不重读 ZIP。归档不要求 ZIP 文件可用，不检查或级联 ClassroomTask 引用。归档是模板终态，作品写入经课堂实例进入；路由见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。
  - 模板读取按当前教师及确切的共享标记构造范围，权限合同见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。分类为治理坐标，不作为 Course 外键或发布一致性约束。分类筛选与发布候选共用正式枚举和未分类的缺省匹配规则。
  - listTasks 按已认证教师与正式 scope 构造作者和可见性范围，并与 status、knowledgeModule、courseLabel、difficulty 取交集。列表与总数共用同一完整筛选，列表保留原排序与分页。显式难度按保存值精确匹配，省略难度时沿用其他条件确定的范围。查询值域见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family)。
  - Submission 的 classroomTaskId 在 Schema 与内部创建入口必填；attemptNo 分配、冷却及创建时的既有提交查询始终按 classroomTaskId + studentId。旧模板级提交写入口已退役。实例提交要求有发布快照，逐次保存源码与说明，模板当前状态不参与准入。提交事务用同一快照核对有效学生成员、班级和实例 ACTIVE，并按该视图的截止规则受理。`loadClassroomTaskForSubmission` 按实例主键及 `recordVersionFilter(expectedClassroomTaskVersion)` 原子递增 `ClassroomTask.coordinationSeq`。协调写使用 `timestamps: false`，不改变实例 `__v` 和 `updatedAt`，与插入作品共同提交或回滚。
  - 协调条件未命中时在同一事务快照复读实例。先核实存在性、关联、成员、运行态、教学快照及禁止迟交条件，再判实例版本冲突。仍具资格且版本一致才适用普通冷却。版本损坏或无法解释的未命中返回通用 500。事务重试、跨时间边界重取、编号重分配及耗尽后的最终核对始终使用原始实例版本。
  - 每轮编号冲突重读启动的事务有独立的 10 秒预算，遵循 [Card 07](#service-card-07) 的共同事务规则。作品 POST 和有净变化的作品 PATCH 回执在暂存写入后、提交前生成。每条回执查询在派发时取写入事务的剩余量与同一取消信号。需要当前状态时，从主节点在写入快照外读取。到期停止派发并按事务规则回滚及释放会话。
  - 编号分配最多 3 轮。每轮从主节点先读同作用域的最高编号记录，仅无记录时从 1 分配。若最高编号非法或加 1 超出安全整数范围，终止并回滚。开启冷却时再读取最近 submittedAt。命中记录须有实际保存的有效日期，空结果按首次提交处理。分别在首条事务操作前和业务受理前采样应用时间。若迟交或冷却判断跨过边界，回滚并在原事务预算内重取全部受理条件。禁止迟交且已过截止时优先拒绝，再判断冷却。放行判断、submittedAt、isLate 与 lateBySeconds 使用同一时间，窗口等值允许提交，冷却关闭时跳过历史窗口查询。仅本轮 insert 已确认未成功且 E11000 的 keyPattern 精确命中现行 `{classroomTaskId:1,studentId:1,attemptNo:1}` 唯一键时在新事务中重读重判。未知提交结果、其它唯一键冲突及回执生成失败均不重试创建。首次提交回执在插入后、事务提交前按判定时刻计算编辑资格，坏值使本轮插入及父实例协调写一起回滚。三轮耗尽后停止写入，只读复核实例、资格、截止及版本，仍允许提交时按冷却是否命中返回 429 或提示刷新记录的 409。
  - 首提与后续提交均以 `__v=0` 和 `contentRevision=0` 保存新作品，不创建 AI Job、不写 reviewStartedAt；无 Job 时返回 NOT_REQUESTED。手工申请在同一只读快照核对提交、实例与班级关联和发布快照。学生同时核对本人归属、有效成员和班级/实例运行态，教师沿用班级 ownership。合法受理后继续按作品内容版本固定评阅，已有 Job 直接返回，否则由 `ensureJobForSubmission` 幂等创建或复用。
  - 教师反馈 PATCH 从 primary 读取目标反馈，核对作品归属、课堂关联、班级所有者管理权、TEACHER 来源及当前教师的作者身份。校验创建和更新时间，用 `requirePersistedRecordVersion` 读取 `Feedback.__v`，用 `assertRecordVersion` 匹配调用方的原始 `expectedVersion`。
  - 只比较提交字段及 INFO 联动的标签。正文、建议按原文比较，建议缺省与空串、评分缺省与零分分别区分。标签按集合比较，顺序变化及缺省与空数组的差异不触发写入。首读后存在异步授权核验，无净变化时在 primary 复读同一反馈并复核归属、来源、作者、时间和原始版本，返回核验后的完整反馈，不派发更新。
  - 有净变化才用 `nextRecordVersion` 检查上限。`findOneAndUpdate` 同时匹配反馈 ID、submissionId、TEACHER 来源、当前教师的标量作者 ID 和 `recordVersionFilter(dto.expectedVersion)`，同次 `$set` 实际变化字段并 `$inc: { __v: 1 }`。保留校验及自动时间戳，以 `returnDocument: 'after'` 的实际写后文档生成回执。即使下一次合法保存先返回，也不另查最新记录替换本次结果。
  - 条件未命中时在 primary 复读一次，复核目标、作品归属、来源、作者及所需持久化字段。资源或身份不符沿用对应拒绝。合法版本变化返回 `409 RECORD_VERSION_CONFLICT`，所需持久化数据非法或无法解释的未命中返回通用 `500`。不重放、不按目标内容补判成功。仅精确命中 `(submissionId, source, severity, message)` 有序升序唯一键的 E11000 映射为编辑撞键冲突。编辑单条反馈不写作品、课堂实例及 Job。
  - `admitSubmissionEdit` 在命名连接的只读快照内核实学生本人、课堂关联和发布快照、有效成员、班级与实例运行态、截止及迟交、作品状态与评阅事实。历史 Feedback 或任意状态 Job 均阻止编辑。保留内容版本合法性及上限检查。具备资格时分别用 `expectedClassroomTaskVersion` 和 `expectedVersion` 核对实例及作品的 `__v`。首读前到受理前跨过截止边界时，在原预算内重取快照，仍核验原来两个预期版本。教师此时延长截止且作品仍可编辑，旧请求返回版本冲突。
  - 实例版本限定受理规则，编辑不协调写父实例。合法受理后教师改设置、关闭或撤回不撤销本次受理。按原文比较 `language`、`codeText` 和 `submissionNote`，说明缺省与空串等价。无净变化使用同一受理快照生成详情，不写入、不消耗版本或更新时间。
  - 有净变化才检查作品业务版本可递增。短事务在实际写入时匹配作品 ID、学生、实例、模板、`recordVersionFilter(expectedVersion)`、SUBMITTED 和未设置 `reviewStartedAt`。完整替换 `content`，按受理时间更新修改时间及迟交标记，同次 `$inc` 将 `__v` 和 `contentRevision` 各加一。保留原尝试编号、首次提交事实和 meta，不触发新尝试冷却。
  - `returnDocument: 'after'` 返回本次写后作品。提交前校验回执字段并在写入快照外读取关联、成员、Job 和反馈，计算 AI 摘要及下一次编辑资格。回执的 `classroomTaskVersion` 与该资格来自同一次实例读取，允许不同于受理时的实例版本。校验或读取失败回滚。条件更新未命中或 MongoDB 明确写冲突（112 且带 `TransientTransactionError`）时不重放，从主节点复读原作品，核对存在性、归属、状态、评阅及业务版本。已评阅优先阻断，确认版本变化返回 `409 RECORD_VERSION_CONFLICT`，无法解释则通用 500。
  - `acceptSubmissionReview` 在教师新增反馈及师生手动申请 AI 各自的权限、关联与业务校验后，原子匹配 `expectedRevision` 对应的标量 `contentRevision` 和有效状态。首次固定还匹配已核验且可递增的 `Submission.__v`。更新管道按实际写入时是否已有 `reviewStartedAt` 判断，仅首次设置评阅时间、更新 `updatedAt` 并推进 `__v` 一次。内容、内容版本与修改事实不变。同内容已固定时允许继续，包括并发的另一评阅先固定或业务版本已达上限，版本与时间均不变。学生先编辑则旧内容评阅返回 `409 SUBMISSION_REVISION_CONFLICT`，评阅先固定则学生编辑按评阅阻断拒绝。
  - 教师反馈的固定与创建同事务提交。确认命中反馈重复键后，在快照内校验原反馈和固定写，坏回执时间使本次事务回滚。确认普通插入失败已回滚后才按原内容版本单独固定评阅，提交结果未知时不补写。AI 申请已有 Job 仍先核验资格和内容版本。固定后创建 Job 失败保留固定事实，显式重试可继续，按 submissionId 唯一幂等，FAILED/DEAD/SUCCEEDED 保留原状态。教师反馈 PATCH、Job 处理、详情和轮询不推进作品版本。
  - 教师反馈 POST 和 PATCH 共用 `normalizeTeacherFeedbackTags`，清洗后跳过空串，按正式词表校验并按首次出现顺序去重。在创建事务及重复比较之前确定最终标签。所有来源的 INFO 均无问题标签。教师指定 INFO 时先校验再清空标签，WARN、ERROR 可保留具体标签或无标签。教师创建时无标签写入 `[]`，编辑时显式空数组或清洗后全空则清空。非法标签在评阅受理或更新前整笔拒绝。编辑时先匹配反馈版本。当前为 INFO 且请求省略严重级别时，提交清洗后非空的合法标签整笔返回 `400`。
  - 教师反馈 POST 显式挑选规范业务 payload，不保存版本前置条件。新记录由 Mongoose 初始化 `__v=0`，从实际创建结果读取 `version`。命中反馈复合唯一键时，按作品、来源、严重程度和正文原文回查并核对作者、建议、评分及最终标签集合。空串建议和零分各自区别于缺省。INFO 的不同合法标签输入均按空集比较。WARN、ERROR 的标签顺序不影响比较，省略与空数组等价，空集与非空集不同。等价返回 `201` 和已有反馈的 ID、创建时间、更新时间及实际版本。版本不参与等价比较，编辑后的非零版本原样返回，不重复写入。回查无匹配记录或内容不一致时，返回 `409`，提示「已有反馈与本次内容不同，请核对反馈列表后再继续。」其他 E11000 继续失败。跨反馈编辑的操作级幂等暂未支持。
  - 提交详情复用 `buildAiReviewSummary` 对同一 Job 的所有预留请求（含失败尝试）构造用量摘要。各细分独立检查完整性，按请求派生答案用量后再汇总。未知与超出安全范围的结果按缺报处理。摘要只读派生，不写回 requests 或升级 budgetVersion。公开字段、包含关系及历史口径见 [Submission DTO](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。
  - 独立详情 GET 与组合 GET 共用命名连接的只读快照。串行读取作品、课堂关联、作者展示资料、Job、Feedback 及适用的 ACTIVE Enrollment，按同一视图计算编辑和 AI 申请资格，并以快照参考时间判断截止。作品 `version` 取 `Submission.__v`，`classroomTaskVersion` 取同一快照的关联实例 `__v`。独立详情只查反馈是否存在，组合 GET 在同一 session 内返回完整反馈。组合 GET 与独立反馈 GET 均从反馈行直接映射该条教师反馈的内容和 `version`，不逐条另查版本，AI 分支不依赖 `__v`。
  - 模板级学生作品列表与教师分页作品列表分别在一笔只读快照内读取作品和 Job 状态。正文、作品自身 `__v` 映射的 `version`、`contentRevision`、评阅固定时间和 AI 状态按同一时点投影。教师分页计数也在该快照读取。评阅已固定且尚无 Job 时，AI 状态为 `NOT_REQUESTED`。
  - 完整详情、返回正文的列表与 AI Worker 在各自原查询中直接投影 `content.codeText` 和 `content.language`，校验实际读取的值为非空字符串。正文保留原空白，精简列表沿用原投影，全文替换 PATCH 以本次原子写返回的新正文生成回执。
  - 模板统计和共性问题各自在既有命名连接上开启一笔只读快照。作者、班级与实例范围、作品数、去重学生数及反馈均读取同一时点。模板统计在数据库内关联反馈，保留全来源标签和最多 5 项的口径。共性问题见 [Card 09](#service-card-09)。
- Isolation: 学生只访问本人 Submission；单条读取及写入复用课堂关联上下文校验，教师管理权仅沿实例定位所属班级 owner。Schema required 不替代运行时异常数据保护，关联失败早于内容更新、评阅固定和关联写入；AI 明细仍在授权之后读取。教师默认提交列表与计数共同过滤当前 Enrollment ACTIVE，移除学生历史记录保留。模板级 list/stats 与 ReportsService 共用 teacherSubmissionScope，在分页/计数/去重/反馈聚合前限定自有班级中属于当前 Task 的实例及标量 ObjectId 关联；listMySubmissions 同样排除无关联和非法类型记录。
- Side Effects: 写模板、Submission、Feedback。仅创建作品时协调父课堂任务实例。正式手工申请委托 JobService 确保 Job。课堂提交冷却及 AI 执行参数见 [Config Matrix](./handoff-backend-config-matrix.md)。
- Important Performance / Recovery: 列表筛选在数据库中组合执行；批量关联发布者与 Job 状态。发布候选复合索引分别以 `createdBy` 或 `visibility` 为前缀，后接 `status,courseLabel,knowledgeModule,updatedAt,createdAt`，支持本人及共享分支；模板列表另有 `{status:1,knowledgeModule:1,createdAt:-1}`。Submission 已移除无课堂关联的 `{taskId:1,studentId:1,attemptNo:1}` 唯一索引声明；本地 `eduforge_dev`、`eduforge_test`、`eduforge_browser_test` 和生产 `eduforge` 的对应旧索引均已完成定向清理，现行 `{classroomTaskId:1,studentId:1,attemptNo:1}` 唯一索引及其 ObjectId partial 条件、其他索引和集合元数据保持不变。编号重试耗尽安全拒绝。
- SoT: `backend/src/modules/learning-tasks/services/learning-tasks.service.ts`；`backend/src/modules/learning-tasks/schemas/task.schema.ts`；`backend/src/modules/learning-tasks/schemas/submission.schema.ts`；`backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service.ts`；`backend/src/modules/learning-tasks/ai-feedback/lib/ai-review-summary.ts`。
- Boundary / Non-responsibility: 公开生命周期、提交详情读源及 detail/list 内容暴露差异见 [API Map](./handoff-backend-api-map.md#learning-tasks)，字段/validation 见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#learning-tasks)；本 Service 不执行 Provider 推理，不用模板资产状态代替课堂运行态。

## Service Card 08A

- Service: `backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`
- Domain / Responsibility: 成员关系写入与成员列表、分页、计数、分组计数的权威读取。
- Upstream: 班级管理、任务授权及各聚合 Service。
- Downstream / Dependencies: `EnrollmentModel`。
- Consistency / State / Idempotency: 按班级、学生及 STUDENT 角色读取关系。普通入班无关系时显式创建 ACTIVE，初始版本为 0。已有 ACTIVE 时只确认，REMOVED 时要求本人确认。确认和移出缺少关系时返回 404，存在时先匹配调用方的关系版本。匹配且已达目标状态时保持全部字段不变，包括历史缺省的 `removedAt`。
- 有效移出记录本次 `removedAt`，确认重新入班恢复 ACTIVE 并清空 `removedAt`，保留原记录、首次 `joinedAt` 及创建时间。条件更新同时匹配关系 ID、班级、学生、角色、源状态与原始版本，同次递增 `__v`，使用实际写后记录构造回执。事务重试不更换确认目标及版本。
- Isolation: 学生有效成员 SoT 为 `role=STUDENT,status=ACTIVE`；不读取 `classroom.studentIds` 兜底。
- Side Effects: 写 Enrollment 集合。
- Important Performance / Recovery: 保留分页及分组读取。并发首次入班由班级协调和班级、用户组合唯一索引保护。不得把重复键或条件未命中当作成功，确认与移出不插入关系。
- SoT: `backend/src/modules/classrooms/enrollments/schemas/enrollment.schema.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`。
- Boundary / Non-responsibility: 调用方负责教师/学生角色及资源准入，本 Service 负责关系状态，不接管班级镜像或 HTTP 授权矩阵。

## Service Card 08B

- Service: `backend/src/modules/classrooms/services/teacher-classroom-weekly-report.service.ts`
- Domain / Responsibility: 计算班级进度、风险未提交成员及 AI 健康汇总。
- Upstream: `ClassroomsService`；Snapshot 通过 `getWeeklyReportByLowerBound` 复用聚合。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`UserModel`、`EnrollmentService`、`AiFeedbackMetricsAggregator`。
- Consistency / State / Idempotency: 独立周报在命名事务连接开启一次 `runClassroomReadSnapshot`。教师复核、班级归属、任务、成员、提交、Job 与反馈读取使用同一 session，并串行发起数据库操作。窗口下界、`generatedAt` 和到期判断使用该请求的 `referenceTime`，事务重试沿用该时间。
- 教学快照中的周报沿用外层 session、窗口下界和参考时间。任务、作品、Job 和反馈各按原有 `createdAt` 窗口读取，all 不拼下界。提交、迟交、提交覆盖率和未提交风险共用当前有效学生名单。学生在本次纳入的所有课堂任务实例中均无窗口内提交时，才计入未提交风险。
- Isolation: 先按 `classroomId` 校验班级归属并限定课堂任务实例，当前有效学生取自 ACTIVE Enrollment。`AiFeedbackMetricsAggregator` 按 `classroomTaskId` 筛选 Job，通过 Submission 关联实例筛选 AI 反馈。Job 统计和热门标签分别使用 Job 和反馈的创建时间，不按当前学生名单过滤，符合条件的已移出学生历史记录仍计入。
- Side Effects: 只读。
- Important Performance / Recovery: 以 classroomTaskIds 批次聚合，避免逐 task 查询。
- SoT: `backend/src/modules/classrooms/services/teacher-classroom-weekly-report.service.ts`、`backend/src/modules/classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service.ts`。
- Boundary / Non-responsibility: 窗口兼容集合、参数及公开数据见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口)，endpoint 合同见 [API Map](./handoff-backend-api-map.md#classrooms)。

## Service Card 08C

- Service: `backend/src/modules/courses/services/course-overview.service.ts`
- Domain / Responsibility: 将班级进度、提交、迟交和 AI 指标归并为课程总览。
- Upstream: 课程总览入口。
- Downstream / Dependencies: `CourseModel`、`ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`EnrollmentService`、`AiFeedbackMetricsAggregator`。
- Consistency / State / Idempotency: 每个请求在命名事务连接开启一次 `runClassroomReadSnapshot`，课程归属、班级总数及当页班级、分班 ACTIVE 成员、任务、提交和 Job 均用该快照串行读取。窗口下界与 `generatedAt` 采用同一个 `referenceTime`。all 时任务、提交和 Job 使用完整时间范围。当前成员用于提交和迟交统计，按任务实例汇总的 Job 仍包含符合窗口的历史申请。空班级页返回空聚合。
- Isolation: 校验 course.createdBy 与当前教师一致；仅纳入该教师名下 classrooms；从 EnrollmentService 一次批量取得当前页各班有效学生名单，同一批名单用于班级人数和提交归并，禁止跨班 taskId 兜底。
- Side Effects: 只读。
- Important Performance / Recovery: 先分页 classrooms，再做 page-scope 聚合与页内排序，非全量排序。
- SoT: `backend/src/modules/courses/services/course-overview.service.ts`；`backend/src/modules/classrooms/enrollments/services/enrollment.service.ts`。
- Boundary / Non-responsibility: 覆盖率、提交率与成功率的公开字段公式、零值/null 及 Query 合同见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口)。

## Service Card 08D（Feature: My Task Detail, Z3）

- Service: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts#getMyTaskDetail`
- Domain / Responsibility: 组织学生当前实例提交、AI 状态、可选反馈预览及完成态。
- Upstream: 学生任务聚合详情入口。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`TaskModel`、`SubmissionModel`、`EnrollmentService`、`AiFeedbackJobService`、`FeedbackModel`。
- Consistency / State / Idempotency:
  - 完成态只对最新提交的完整 TEACHER/AI 反馈集合计算；来源优先级 TEACHER > AI，同来源取最严重 ERROR > WARN > INFO。
  - 无最新提交得到 NOT_SUBMITTED；最新提交无上述来源反馈得到 NO_FEEDBACK；所选来源 INFO/WARN/ERROR 分别映射 QUALIFIED/QUALIFIED_WITH_WARNINGS/UNQUALIFIED。
  - 关闭反馈明细或截断 preview 不影响完成态计算；无 Job 为 NOT_REQUESTED，不能推成正在执行。
- Isolation: 校验学生及 Enrollment ACTIVE；全链路按 classroomTaskId，完成态只绑定 `latest.submissionId`，不混用历史 submissions 或其他实例。
- Side Effects: 只读。
- Important Performance / Recovery: 按 [Card 07](#service-card-07) 一并读取当前与历史尝试的 Job 和反馈。最新提交的 AI 摘要、完成态及可选预览来自同一次完整的 AI/TEACHER 反馈读取。最新项在 `submissions` 与 `latest` 复用该摘要。历史尝试从批量 AI 反馈按作品派生全量摘要和可选预览，`feedbackLimit` 只裁剪每件作品的预览。
- SoT: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts`；`backend/src/modules/classrooms/classroom-tasks/dto/query-my-task-detail.dto.ts`。
- Boundary / Non-responsibility: 不把展示 preview 当成状态计算 SoT；公开 participationStatus 与动作边界见 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)，本卡只维护完成态推导与查询隔离。

## Service Card 08E（Feature: Learning Trajectory, Z4）

- Service: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts#getLearningTrajectory`
- Domain / Responsibility: 按学生汇总实例提交轨迹、可选 attempts 与 tag 明细。
- Upstream: 教师学习轨迹入口。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`UserModel`、`EnrollmentService`、`AiFeedbackJobService`、`FeedbackModel`。
- Consistency / State / Idempotency: all 不对 submissions 拼 createdAt 下界，未提交学生仍参与。先分页 Enrollment，再做页内排序。`errorRate` 按最近一次提交的 AI ERROR 数排序，未知值在升序、降序都排在末尾。同一次反馈聚合按 submissionId 派生 attempt 的全来源反馈数和 AI 摘要，趋势沿用该 AI 摘要。关闭尝试明细仍保留趋势，关闭标签明细时跳过标签展开。缺 Job 使用 NOT_REQUESTED。
- Isolation: 校验班级 owner；成员取 Enrollment ACTIVE，全链路按 classroomTaskId，页内查询再限 studentIds。
- Side Effects: 只读。
- Important Performance / Recovery: 按页批量读取用户与提交，再按 [Card 07](#service-card-07) 读取这一批作品的 Job 与反馈。只有标签统计分支展开标签，反馈数和严重度按条目计算。
- SoT: `backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts`；`backend/src/modules/classrooms/classroom-tasks/dto/query-learning-trajectory.dto.ts`。
- Boundary / Non-responsibility: 公开窗口、分页上限、结构化学生信息与字段语义见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口) 和 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)；不把页内排序称为全局排序。

## Service Card 08F

- Service: `backend/src/modules/classrooms/classroom-tasks/services/class-review-pack.service.ts`
- Domain / Responsibility: 构造复盘聚合、典型样例及 ACTIVE 学生分层；提供按 submissionIds/classroomTaskIds 聚合 common issues 的复用入口。
- Upstream: 教师课堂复盘入口；`ClassroomExportSnapshotService`。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`FeedbackModel`、`UserModel`、`EnrollmentService`、`AiFeedbackJobService`、`AiFeedbackMetricsAggregator`。
- Consistency / State / Idempotency: 独立复盘包在命名事务连接开启一次 `runClassroomReadSnapshot`，班级与实例归属、ACTIVE 成员及公开资料、作品、各人最新作品 Job 状态、实例 Job 汇总和反馈共用该快照，数据库操作串行。窗口下界与 `generatedAt` 使用该请求的 `referenceTime`，all 使用完整时间范围。学生提交统计与分层覆盖完整 ACTIVE 集合，任务 Job 汇总仍包含符合窗口的历史申请。共性问题保留原反馈来源范围，topTags 按标签展开计数，典型样例按 feedbackId 去重并保留标签归属与实际作品编号。最新作品的 ERROR 仅统计 AI 来源。
- Isolation: 校验班级 owner；成员取 Enrollment ACTIVE，任务统计严格按 classroomTaskId。
- Side Effects: 只读。
- Important Performance / Recovery: 样例先按 `severityRank desc, createdAt desc` 排序并按 examplesPerTag 截断候选，再按 feedbackId 去重。标签组保留 topK 上限，计数使用原标签范围。
- SoT: `backend/src/modules/classrooms/classroom-tasks/services/class-review-pack.service.ts`；`backend/src/modules/classrooms/classroom-tasks/dto/query-class-review-pack.dto.ts`。
- Boundary / Non-responsibility: 不负责前端折叠/展开；公开分层语义、样例安全暴露和窗口见 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源) 与 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口)。

## Service Card 08G

- Service: `backend/src/modules/classrooms/services/process-assessment.service.ts`
- Domain / Responsibility: 计算学生过程性指标、评分/风险、排序分页，并复用同一聚合生成 CSV。
- Upstream: 过程性评价 JSON/CSV 入口；Snapshot 经 `getProcessAssessmentForSnapshot` 复用。
- Downstream / Dependencies: `ClassroomModel`、`ClassroomTaskModel`、`SubmissionModel`、`AiFeedbackJobModel`、`FeedbackModel`、`EnrollmentService`。
- Consistency / State / Idempotency:
  - 独立 JSON 和 CSV 每次各开启一笔只读快照，从同一读取时点取得归属、任务、成员总数及分页、学生公开字段、作品、Job 和反馈。嵌入教学快照时复用外层 session 及参考时间。CSV 在读取成功后格式化。
  - 课堂任务查询按 classroomId 与 ACTIVE/CLOSED 状态筛选，有限窗口在 Mongo 使用 `publishedAt >= lowerBound`，结果只读取实例 `_id`。再按 classroomTaskId 应用 excludedTaskIds 得到 effectiveTaskIds，任务分母、覆盖率、提交、迭代、迟交、AI、反馈、topTags、分数与风险均复用该有效任务集合。all 不拼 tasks/submissions/feedback 的 lowerBound；显式排除已撤回或不在课堂/窗口内的合法实例 id 自然无效果，不重复减计。
  - 提交迭代、AI 覆盖/成功按 studentId + classroomTaskId 去重；反馈均值取每名学生每个有效任务“最新一次有 AI 反馈项的提交”。INFO 只进入反馈总均值，WARN 按 0.5、ERROR 按 1 扣分。
  - 计分与公开响应复用同一 rubric 常量，权重见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口)。无有效任务或无提交时 score 为 0；排除全部任务仍返回 ACTIVE 学生，任务统计归零。
  - 风险判定顺序：无有效任务为 LOW；有任务但无提交为 HIGH；覆盖率 <0.4 或平均 ERROR >=2 为 HIGH；覆盖率 <0.8、平均 ERROR >=1 或平均 WARN >=2 为 MEDIUM；其余 LOW。
- Isolation: 校验班级 owner；成员全集与分页来自 Enrollment ACTIVE，所有聚合限定 effectiveTaskIds。
- Side Effects: 只读；临时排除条件不持久化，不修改教学记录。
- Important Performance / Recovery: 分页模式按 Enrollment 稳定分页后页内排序。全班 CSV 复用 `buildPayload` 的 `forceAllActiveStudents` 分支，用当次查询参数计算并排序全部 ACTIVE 学生。两种 CSV 模式共用单元格序列化，危险文本中和与 quoting 合同见 [DTO Process Assessment](./handoff-backend-dto-cheatsheet.md#process-assessment)。
- SoT: `backend/src/modules/classrooms/services/process-assessment.service.ts`；`backend/src/modules/classrooms/dto/query-process-assessment.dto.ts`。
- Boundary / Non-responsibility: 不维护完整公开字段/CSV 列清单或窗口枚举，分别见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#query-dto--public-response读取接口) 与 [API Map](./handoff-backend-api-map.md#classrooms)。

## Service Card 08H

- Service: `backend/src/modules/classrooms/services/classroom-export-snapshot.service.ts`
- Domain / Responsibility: 组合班级、成员、任务及已有聚合，生成受体积约束的教学快照。
- Upstream: 教学快照导出入口。
- Downstream / Dependencies: `ClassroomModel`、`CourseModel`、`ClassroomTaskModel`、`SubmissionModel`、`EnrollmentService`、`TeacherClassroomWeeklyReportService`、`ClassReviewPackService`、`ProcessAssessmentService`、`AiFeedbackMetricsAggregator`。
- Consistency / State / Idempotency:
  - 每个导出请求使用既有命名事务连接，以 `primary`、事务级 `snapshot` 读关注和 `majority` 写关注执行只读事务。课程、班级、任务、ACTIVE 成员、周报、AI 指标、共性问题、逐任务统计和评分共用同一 session，数据库操作顺序执行。失败沿用事务错误路径。
  - 一次请求的业务参考时间用于窗口、周报到期判断、内嵌评分和生成时间。事务体重试沿用该时间。`classroomTasks` 按 `createdAt` 取窗口并升序排列，同一时间按 `_id` 升序。评分范围见 [Card 08G](#service-card-08g)。
- Isolation: 校验班级 owner；成员来自 Enrollment ACTIVE，统计按 classroomId + classroomTaskId。
- Side Effects: 只读。
- Important Performance / Recovery: `statsByStudent` 与 `processAssessment.items` 共用按 `score` 降序、同分按 `studentId` 升序排列的评分结果。排序后分别按 `limitStudents` 和 `limitAssessment` 截断，发生截断时在 `notes` 中分别记录原始数量和导出数量。
- SoT: `backend/src/modules/classrooms/services/classroom-export-snapshot.service.ts`；`backend/src/modules/classrooms/dto/query-classroom-export-snapshot.dto.ts`。
- Boundary / Non-responsibility: 公开导出合同见 [API Map](./handoff-backend-api-map.md#classrooms)，具体输入/返回结构从 SoT 定位；本卡不维护 response shape 或第二套指标算法。

## Service Card 08I

- Service: `backend/src/modules/classrooms/services/ai-learning-analytics.service.ts`
- Domain / Responsibility: 解析有效任务，构造学生—课堂任务标准样本，再聚合班级/任务/学生分析并完成搜索筛选分页。
- Upstream: `ClassroomsService` 委托总览、学生列表、详情或组合报表计算。分析服务在读取快照内校验教师角色和课堂归属。
- Downstream / Dependencies: `ClassroomModel`、`CourseModel`、`ClassroomTaskModel`、`SubmissionModel`、`AiFeedbackJobModel`、`FeedbackModel`、`UserModel`、`EnrollmentService`；同文件纯计算入口 `buildAiLearningAnalyticsStandardSamples`。
- Consistency / State / Idempotency:
  - 每次分析请求通过命名事务连接进入 `runClassroomReadSnapshot`，授权、课程、课堂、任务、ACTIVE 成员、公开资料、Submission、Job 和 AI Feedback 均使用该快照的模型和 session，数据库操作串行。窗口下界与 `generatedAt` 来自同一 `referenceTime`，事务重试沿用该时间。
  - 学生详情在同一快照内先确认课堂归属与目标学生的 ACTIVE 成员资格，再读取分析任务。成员结果用于当前请求，无需复读全班名单。
  - 各读取入口按 classroomId、ClassroomTask.publishedAt 窗口及排除项筛选明确为 ACTIVE 或 CLOSED 的课堂任务。分析使用的任务标题来自实例发布时冻结的 `taskSnapshot.title`。按 `publishedAt asc, classroomTaskId asc` 稳定排序。入选任务保留完整提交链。
  - 每个 studentId + classroomTaskId 最多一个标准样本，同组提交按 `attemptNo` 升序排列。requested 表示存在任意 Job；delivered 要求 SUCCEEDED Job 加该提交至少一条实际 AI Feedback，排除已知 stub。成功空反馈没有可用评价；实际 INFO 条目可以有零 ERROR/WARN 负荷。历史来源缺失的实际反馈可作记录对照，但不能被推定为真实 Provider 或相同模型。
  - V1.2 取代旧“首个后续版本”口径：基线从有效反馈中按可确认的 Job.updatedAt 完成时间取最早项，同刻以稳定提交顺序打破平局。较早 attempt 后补评不能把基线移向更晚。分析直接使用已保存的 `contentRevision` 和 `submittedAt`，不因首次评阅推进 `__v` 而改变内容形成时间或配对。内容版本为 0 且未编辑时，用 `submittedAt` 作为内容形成时间。正版本须有 `lastEditedAt`，编辑时间须不早于首次提交。缺少可靠编辑时间或 Job 完成时间时保留 `TIME_UNKNOWN`，内容形成时间无法确定时为 null。可独立确认的提交、再次提交及反馈交付仍计入。
  - 后续版本必须是基线以外的提交，且内容形成时间严格晚于基线反馈完成时间，不要求 attemptNo 更大；反馈前创建、反馈后修改的旧 attempt 可以入选。从有有效反馈的后续版本中，按内容形成时间取最新比较终点，同刻稳定打破平局，不按 Job 完成先后选择。基线已冻结，不虚构同一提交的历史 revision；每次只读重算，不持久化结果。
  - 新增提交与作品更新分开：resubmitted 只计基线反馈完成后新建的其它 Submission；revised 计可确认的后续作品更新，包括编辑已有提交。代码变化检查所有现存可确认后续版本是否至少一份不同于基线，仅归一 CRLF/LF，不 trim、不删注释或改变大小写；说明/语言更新可算 revised，但不冒充代码变化。未保存完整编辑历史，不能还原全部“改后又改回”过程。
  - 分析只投影源码字段供文本比较，在实际比较时校验源码值。语言和本次未比较的坏源码不影响其余可计算统计。
  - 反馈条目负荷按 ERROR + WARN×0.5，以半单位整数累计后计算；可比样本分别按 before>after、before=after=0、before=after>0、before<after 判负荷下降、前后均无 ERROR/WARN、非零负荷持平、负荷上升；不可比时负荷为空，不伪造零。两类持平只向 legacy STABLE 投影，stableCount 等于两类持平计数之和，四类结果之和等于可比样本数。它不是缺陷数、正确率、成绩或能力分数。
  - 学生 overallOutcome 由所有可比样本的 issueLoadDeltaHalfUnitsTotal 决定：无样本为 INSUFFICIENT_DATA，总和正/零/负分别为 IMPROVED_OVERALL/NO_NET_CHANGE/REGRESSED_OVERALL；growthTrend 仅对应映射为 INSUFFICIENT_DATA/IMPROVING/STABLE/DECLINING，不独立重算。净零允许改善与恶化抵消。
  - engagementStatus 按互斥顺序判断：未提交→已提交未请求→已请求未交付可用反馈→已交付但尚无可确认更新→已更新不可比→可比；以 revised 代替 resubmitted 判断参与阶段，不推断态度或能力。
  - 比率按对应计数计算：学生请求覆盖率 = requested 去重学生数 / ACTIVE 学生数；任务请求覆盖率 = requested student-task / submitted student-task；可用反馈交付率 = delivered / requested；重提交率 = resubmitted / delivered；作品更新率 = revised / delivered；代码变化率 = codeChanged / revised；可比率 = comparable / delivered；四类结果比率 = 各对应结果数 / comparable。任务趋势沿用 student-task 分母，不计算班级级 distinct-student coverage；三个平均值只取 comparable。所有比率自身零分母及无可比均值返回 null，真实零保留 0；后端不提前舍入，分类保留半单位事实。
  - 比较追溯只投影安全元信息：基线、比较终点、包含所有执行状态的最新内容版本及较新未比较提示。Bailian 成功记录从规范账本中读取 `claimNo===attempts` 的模型；合法账本缺少该认领的请求证据时为未知。模型不同允许数值对照并提示，同名也不证明 Prompt 或模型内部版本相同。
  - 全局最新版本与较新未比较版本的存在性分别判断：latestRevision 保持保守选择，任一记录内容时序不足时可为 null。hasNewerUncomparedRevision 以当前 comparison.submission 为参考，无比较终点则用 baseline.submission；没有参考或参考内容形成时间不可靠时为 null。其余提交按 submissionId 排除参考自身，只在内容时间可靠后用现有 compareContentVersions 比较；只要有晚于参考的版本即为 true，即使另有未知时序记录。未发现已知较新版本而其它提交仍有未知内容时间时为 null，其余为 false。内容形成时间同刻时，compareContentVersions 按同组 attemptNo 排序；新版本成为 comparison 后按新参考重新判断。latestRevision=null 可与标记 true 并存，TIME_UNKNOWN 仍保留，已知存在较新版本不代表完整时序已知。
  - evidenceSummary 在班级/任务/学生汇总中分别计来源或模型不完整的可比样本、已知模型不同的可比样本、存在被排除模拟评阅的样本；每个学生—任务每项至多一次，提示项可重叠，不能相加充当分母。字段和值域由 DTO Owner 维护。
- Isolation: 专用 Service 用 `_id + teacherId` 查询课堂；学生详情要求当前课堂 ACTIVE Enrollment。Feedback 查询与计算均限定 AI 来源，Job/提交/反馈按 classroomTaskId，不能混入相同 taskId 的其他课堂。
- Side Effects: 全部只读；不写数据库，不调用 Provider 或 Worker。
- Important Performance / Recovery:
  - 先批量读取 owner 课堂、有效任务、ACTIVE 成员及公开上下文；学生按 `studentNo,studentName,studentId` 稳定排序。q 只对姓名/学号做 trim 后不区分大小写的内存子串匹配，不构造 Mongo regex，不搜索 studentId。
  - 独立学生列表在无指标筛选（含仅 q）时先分页搜索结果，再为当前页加载 Submission/Job/AI Feedback。有 overallOutcome 或 engagementStatus 筛选时对 q 候选构造 metrics，再按 AND 筛选、计数、分页并复用已算结果。
  - q 后无候选时跳过样本查询；所有路径使用 projection、lean、批量查询与 Map 配对，避免按学生/任务 N+1；空任务、成员或样本按 DTO 保留空集合、零计数及 null 指标。
  - 组合入口只加载一次公共范围及全班样本，直接组装全班总览和筛选分页结果。空分页不会影响全班总览。单学生详情仅为目标学生加载样本。作品版本、编辑时间及其 Job 和 AI Feedback 由同一快照读取。
- SoT: `backend/src/modules/classrooms/services/ai-learning-analytics.service.ts`；`backend/src/modules/classrooms/dto/query-ai-learning-analytics.dto.ts`；`backend/src/modules/classrooms/types/ai-learning-analytics.types.ts`。
- Boundary / Non-responsibility: 公开方法学版本、枚举/响应投影及解释边界见 [API Map](./handoff-backend-api-map.md#classrooms)，输入/返回类型从上述 SoT 定位；本卡保留内部配对与聚合算法，不将结果升级为成绩、能力或因果判断。

## Service Card 09

- Service: `backend/src/modules/learning-tasks/services/learning-tasks-reports.service.ts`
- Domain / Responsibility: 聚合通用 Task 的问题标签、分标签严重程度与典型样例。
- Upstream: 任务共性问题报表入口。
- Downstream / Dependencies: `TaskModel`、`SubmissionModel`、`FeedbackModel`、`ClassroomModel`、`ClassroomTaskModel`、teacherSubmissionScope。
- Consistency / State / Idempotency: 沿用 [Card 08](#service-card-08) 的单请求只读快照，作品数、去重学生数和反馈聚合复用同一受权范围。仅纳入 AI/TEACHER 反馈，limit 收敛到 1..10，每个标签最多返回 3 条最新样例，无反馈返回空聚合。
- Isolation: 校验任务作者；沿 teacherSubmissionScope 先限制该教师自有班级中属于当前 Task 的实例及标量 ObjectId 关联，再统计/去重/聚合反馈，不能跨教师班级。
- Side Effects: 只读。
- Important Performance / Recovery: 单次 aggregate + facet 同时形成 标签统计与样例，避免重复扫描。
- SoT: `backend/src/modules/learning-tasks/services/learning-tasks-reports.service.ts`。
- Boundary / Non-responsibility: 不可把本卡的 taskId 范围复用为课堂报表的跨班 fallback；公开入口见 [API Map](./handoff-backend-api-map.md#learning-tasks)。

## Service Card 10

- Service: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service.ts`
- Domain / Responsibility: 手工确保 Job、诊断查询与批量状态映射。
- Upstream: `LearningTasksService` 手工请求，诊断读取入口及看板/提交查询。
- Downstream / Dependencies: `AiFeedbackJobModel`。
- Consistency / State / Idempotency: `unique(submissionId)` 防重复。`classroomTaskId` 是必填 ObjectId 引用，创建时取申请所对应作品的课堂实例。新建 PENDING Job 由 Mongoose 初始化业务版本 `__v=0`，显式保存 `budgetVersion=1`、空请求数组、`attempts=0` 和 `maxAttempts=3`。历史终态使用显式双 `null` 记录未知账本。在申请受理固定作品版本前校验已存在 Job 的状态。创建遇并发重复键时按真实 Job 回查。命中任一已有状态只返回 ID 和状态，不改变版本、时间、执行次数或账本。申请和诊断 HTTP 均不暴露 Job 版本。无 Job 时由调用方返回 `NOT_REQUESTED`；读到不合规状态走通用持久化异常。
- Isolation: Job 绑定 submissionId 并保留课堂任务关联；资源归属由 LearningTasksService 请求入口先行校验。
- Side Effects: 仅在尚无 Job 时尝试创建，重复申请不更新已有记录。
- Important Performance / Recovery: 显式 ensure 不吞掉非重复键错误。状态映射按 submissionIds 的 `$in` 批量读取，避免逐提交查询。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service.ts`；`backend/src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema.ts`；`backend/src/modules/learning-tasks/ai-feedback/interfaces/ai-feedback-status.enum.ts`。
- Boundary / Non-responsibility: 不处理 Provider 执行与业务授权；诊断接口的公开查询合同见 [API Map](./handoff-backend-api-map.md#ai-feedback-debug--ops门禁接口)。

## Service Card 11

- Service: `backend/src/modules/classrooms/classroom-tasks/services/ai-metrics.service.ts`
- Domain / Responsibility: 聚合实例 AI Job、错误及 AI 反馈运行指标。
- Upstream: 课堂任务 AI metrics 入口。
- Downstream / Dependencies: 直接依赖 `ClassroomModel`、`ClassroomTaskModel`、`FeedbackModel`、`AiFeedbackMetricsAggregator`；Job 数量、状态、attempts 与 error 聚合通过 `AiFeedbackMetricsAggregator` 完成，后者直接持有 `AiFeedbackJobModel`。
- Consistency / State / Idempotency: Job 和 AI 反馈在命名连接的同一只读快照串行聚合，分别按 `updatedAt` 和 `createdAt` 过滤窗口。反馈总数、作品均值和热门标签由同一次 Feedback 聚合产生，均值分母为该范围内实际有 AI 反馈的作品数。平均认领次数用持久化 `attempts` 的总和除以范围内 Job 数量，包含零次认领和合法历史终态。聚合器继续校验状态和错误字段，按精确规范 `lastError` 为每条 Job 归类一次，并保留 Provider 细分码。当前 schema 缺少延迟计算所需数据，不以伪造值填充延迟指标。
- Isolation: 校验 classroom.teacherId 与实例归属；所有统计按 classroomTaskId，反馈必要时通过 submissions 关联隔离。
- Side Effects: 只读 aggregate。
- Important Performance / Recovery: 前置 `$match`。Job 与 Feedback 分别聚合，仅反馈标签分支展开数组，关闭 includeTags 时省略标签分支。
- SoT: `backend/src/modules/classrooms/classroom-tasks/services/ai-metrics.service.ts`；`backend/src/modules/classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service.ts`。
- Boundary / Non-responsibility: 不返回 Provider 原始响应或重建推理链；公开窗口与接口见 [API Map](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)，字段映射从上述源码定位。

## Service Card 12

- Service: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service.ts`
- Domain / Responsibility: 为 Processor 的 Provider 调用提供进程内并发信号量与课堂任务软限流。
- Upstream: `AiFeedbackProcessor`，自动 Worker 与手工执行共同经过该层。
- Downstream / Dependencies: `ConfigService`。
- Consistency / State / Idempotency: acquire 排队取得许可，release 重复调用幂等忽略；限流按 60 秒窗口记时间戳，命中时返回 false，由 Processor 转为 RATE_LIMIT_LOCAL。配置读取无效时使用内部兜底。
- Isolation: 限流使用通过 Job、作品、课堂实例与模板关联核对的 `classroomTaskId`。许可队列与限流状态仅在当前进程内共享。
- Side Effects: 修改内存队列与时间戳 Map，无持久化写入。
- Important Performance / Recovery: 窗口过滤与惰性清理，Map 过大时清理；信号量队列限制突发并发。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service.ts`；`backend/src/config/env.validation.ts`。
- Boundary / Non-responsibility: 不提供跨进程分布式限流；并发/限流参数及默认值见 [Config Matrix](./handoff-backend-config-matrix.md#4-核心-env-列表与默认值)。

## Service Card 13

- Service: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service.ts`
- Domain / Responsibility: 原子认领 Job、构造分析上下文、经护栏调用 Provider、收敛并持久化反馈、更新执行终态与重试时间。
- Upstream: `AiFeedbackWorker` 与受诊断门禁保护的手工 process-once，共用处理链。
- Downstream / Dependencies: `AiFeedbackJobModel`、`SubmissionModel`、`ClassroomTaskModel`、`FeedbackModel`、`classroomTaskTransaction`、`AI_FEEDBACK_PROVIDER_TOKEN`、`AiFeedbackGuardsService`、`ConfigService`、`feedback-item-compactor`、`AiContextReaderService`。
- Consistency / State / Idempotency:
  - `findOneAndUpdate` 按 `createdAt` 原子认领到期的 PENDING/FAILED，匹配既有锁条件、标量 `budgetVersion=1`、请求数组、`maxAttempts=3` 和剩余执行机会。仅选取可安全递增的非负安全整数 `__v`。同次写入置 RUNNING、记录锁，`attempts` 和 `__v` 各加 1。本地限流也消耗认领机会。
  - 每次认领以实际写后 Job 的 `__v` 为起点。后续写入和压缩前复核同时匹配 ID、RUNNING、本次 `attempts`、`lockOwner`、账本和次数条件及本次已确认版本。首次记录或切换 Provider、追加预留、写入实报用量、变更终态各在同次写入递增业务版本一次。事务外步骤凭精确命中回执接续版本。相同 Provider 只复核，未知用量只核实本次预留的 `usage` 仍为 `null`，均不更新版本和时间。
  - Provider、预留或用量写入缺少回执时，仅在主节点有界多数派读取确认同一认领的预期下一版本及该步骤实际内容后，才用该版本收尾。未读到时仅能按原版本条件尝试结束该次处理。核对失败或收尾无法确认时传播未确认结果。不重发请求、不重放写入。
  - Job 与作品的课堂关联相符后，先校验实例的发布快照，再由 AiContextReaderService 读取该快照指定的 ZIP；不回查当前模板、不向数据库保存正文副本。关联错配以 TASK_INELIGIBLE 终止。已领取 Job 的发布快照损坏以 DEAD / INTERNAL_ERROR 终止并释放锁。资料读取在 Provider 及 stub 之前，失败安全终止。参考文件以引用序号/条目来源标记为分析数据，与发布要求、评分参考、学生源码和说明/声明分区；参考实现不是唯一合法答案或运行证据，不要求复述全文/内部路径。完整 messages 仍进入 Provider 的现有字节预算。
  - 读取 Submission 后核对 Job/Submission/实例归属，读取所属实例的固定 title/description/rubric 形成 AiSubmissionAnalysisContext，attemptNo/codeText/language 使用当前 Submission 的合法持久值。依赖字段损坏时，已认领 Job 进入 DEAD / INTERNAL_ERROR 并释放锁，Provider 调用、请求预留与反馈增量均为零。submissionNote/meta.aiUsageDeclaration 沿用当前 Submission 的口径，说明与源码分别标记且不能覆盖教师要求；旧实例策略字段不拒绝既有可执行 Job。Provider 返回全量归一化候选，Processor 先复核当前认领，再调用 `compactAiFeedbackItems`。
  - 可选诊断 handle 由 Provider 经当前 execution 回调传入，仅保留于本次 Processor 局部变量，不进入模型请求、headers 或数据库。Processor 记录 Job/claim 标识、是否到达 compactor 及其完整输入 `compactorInput` 和限量输出 `compactorOutput`；失败或 claim 失效未到达时如实标记，未产生的阶段值为 null，合法空结果仍为 `[]`。选择结果是持久化前候选，不证明已经落库；独立 Provider 调用不伪造 Processor 选择诊断。
  - Job/Processor 是唯一重试负责人：仅本地/上游限流、上游 5xx 和超时可在剩余机会内 FAILED，并按既有 30 秒起指数退避（最大 10 分钟）；其他不可重试失败和耗尽次数直接 DEAD，清理锁与调度时间，保留安全失败代码。数据库记录/反馈/终态写入异常不能成为再次调用模型的理由。
  - 统一正文和建议换行，清理首尾并保留内部缩进、标点和大小写。每条最多保留前 6 个已去重标签。仅在本批内按清洗后的正文精确去重，选最高严重程度中最早出现的完整条目，沿用其自身建议、标签和评分。按 ERROR、WARN、INFO 排序，同级保持胜出条目的原始顺序。有问题时移除全部 INFO，否则只取首条 INFO。最后应用 `AI_FEEDBACK_MAX_ITEMS` 和 2 的较小值，空结果仍为 `[]`。
  - 结果事务各次尝试均以事务前已确认的版本为条件，先更新 Job 至 SUCCEEDED 并递增版本，再按 `submissionId/source/severity/message` 查询已有反馈并批量插入缺项。同批与已有记录均按此键精确去重。不同严重程度的已有记录不参与本批同文选择。新增 AI 反馈由 Mongoose 初始化 `__v=0`。已有同键记录保留身份、版本、原内容和时间戳，教师来源独立；空反馈也经认领校验提交成功。完成态与本次新增反馈共享同一 session，确认回滚后仍按事务前版本处理失败。ZIP、Provider、预留、usage、候选选择和诊断留在可重试事务之外。
  - `processOnce` 按已认领计 `processed`，成功事务确认后计 `succeeded`，FAILED/DEAD 条件写命中后才计对应终态。失效认领不覆盖后来者。提交回执不明时先用事务工具在原事务内确认。仍不明时，只有主节点多数派读得到同 Job、同 `attempts` 且版本精确等于本次预期成功版本的 SUCCEEDED 才计成功，否则传播未确认错误，不补写失败或重放。
  - 正常关闭时，Processor 停止接受新批次和发起新认领。已经发出的认领若返回了 Job，按原处理链完成该 Job 后退出批次。Nest 等待所有已受理的手工及定时处理结束后才关闭连接，单个批次失败也会等待其余批次收尾。
  - 每次真实 HTTP 前通过回调在当前认领持久化预留。`claimNo` 取 1 至 3 且在账本内唯一。认领可以没有预留，认领号可以不连续。追加前要求少于三条，已有三条的合法账本仍可回报用量和提交终态。预留保存 provider、model、输入 bytes、输出 token 上限、`reservedAt` 和 `usage:null`。预留失败或未匹配时不发出请求，供应商可能已收到的未知预留继续保留。`reportUsage` 沿 `requests.$.usage` 按当前认领写入实报用量，落库先于反馈处理。数据库不保存 prompt、源码副本、完整请求正文、原始响应、密钥或请求头。可选本地诊断副作用见 [Provider Card B](#provider-card-b)。
  - 双 `null` 账本仅用于历史 SUCCEEDED/DEAD，不参与认领或占用批次。`LEGACY_JOB_UNSUPPORTED` 继续作为已保存的历史失败事实读取。预留条件要求标量 `budgetVersion=1` 和实际请求数组，账本条件失配时不发出请求。
- Isolation: 分析上下文、限流、日志与提示词使用同一个已核实的 `classroomTaskId`。成功条件写回按当前认领者校验，Job 跨入口互斥由原子认领承担。 后台处理不更新作品的 `__v`、`contentRevision` 和 `reviewStartedAt`，也不改变模板、课堂实例或既有反馈的版本。
- Side Effects: 外部 Provider 调用、反馈写库、Job 状态/锁/错误/重试时间更新；Provider 调用及反馈持久化使用的信号量在 finally 释放。
- Important Performance / Recovery: 事务内按完整键跳过已有项，插入失败按事务结果处理。Submission 缺失作为 INTERNAL_ERROR 终止，实例关联/资格失败不调用 Provider 或反复重试。Provider BAD_RESPONSE 进入现有失败分类。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service.ts`；`backend/src/modules/learning-tasks/ai-feedback/lib/feedback-item-compactor.ts`；`backend/src/modules/learning-tasks/ai-feedback/interfaces/ai-feedback-provider.error-codes.ts`。
- Boundary / Non-responsibility: 不承担产品请求的资源授权或 Worker 调度；同类问题综合由模型完成，后端只按确定性规则选择，不推断语义或改写教学结论。运行参数见 [Config Matrix](./handoff-backend-config-matrix.md)，Provider 规则见 [Card B](#provider-card-b)。

## ZIP Context Reader

- Service: `backend/src/modules/learning-tasks/ai-context/ai-context-reader.service.ts`，由 LearningTasksModule 注册并导出；模板保存/发布、课堂发布与 Processor 共用。
- Responsibility: 按配置顺序用 yauzl 懒扫描、精确选择条目、流式读取，不整包解压到磁盘。无依赖直接返回且不访问文件系统；资源定位及固定限制见 [Config Matrix §7](./handoff-backend-config-matrix.md#7-zip-资料资源)，文本/路径合同见 [DTO Owner](./handoff-backend-dto-cheatsheet.md#zip-资料引用配置)。
- Safety: realpath containment 与普通文件检查；拒绝重复目标名称、目录/符号链接、加密或不支持压缩；检查声明及实际字节数、CRC32 与严格 UTF-8。选中流在 finally destroy，ZIP 在 finally close 并等待关闭；原始系统错误归为安全引用/条目序号与原因。
- Failure boundary: 保存/发布转安全 400；Processor 将 AiContextError 映射为不可重试 DEAD，清理 claim 锁/调度，保留既有作品。内部诊断只记 Job/提交标识、序号与安全原因。没有下载授权、正文快照、自动版本选择、缓存或文件解析平台。

## Service Card 14

- Service: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-worker.service.ts`
- Domain / Responsibility: 按配置启动后台轮询，以批次委托 Processor，并管理自身定时器生命周期。
- Upstream: Nest 模块初始化与正常关闭生命周期。正式启动在 listen 前注册 Nest 关闭钩子。
- Downstream / Dependencies: `AiFeedbackProcessor`、`ConfigService`。
- Consistency / State / Idempotency: 仅启用时建立 interval；isRunning 防止本 Worker tick 重入，tick 的 finally 复位。关闭时清理 interval，通过 Processor 统一停止认领并等待在途处理。
- Isolation: Job 认领与课堂隔离由 Processor 负责，Worker 不建立第二套锁或限流。
- Side Effects: 周期调度与诊断日志。
- Important Performance / Recovery: 批处理数量可配置；禁用时无轮询开销。Processor 抛错时捕获记录，轮询进程不因单个 tick 异常退出。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-worker.service.ts`；`backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service.ts`。
- Boundary / Non-responsibility: Worker 控制自动消费，手工执行也遵循 Processor 的关闭边界。正常关闭涵盖应用生命周期及宿主转交给 Nest 的可捕获信号，宿主强停和崩溃恢复不在此处处理。配置职责和默认值见 [Config Matrix](./handoff-backend-config-matrix.md#4-核心-env-列表与默认值)。

## Provider Card A

- Provider: `backend/src/modules/learning-tasks/ai-feedback/services/default-stub-ai-feedback.provider.ts`
- Domain / Responsibility: 基于单提交代码执行内存规则，并归一化成统一反馈项。
- Upstream: Processor 经 Provider 注入调用。
- Downstream / Dependencies: `feedback-normalizer`。
- Consistency / State / Idempotency: 仅读 `context.codeText`。空代码产生带 `validation` 的 ERROR，短代码产生带 `readability` 的 WARN。TODO 提醒和未命中规则时的肯定均为 无标签 INFO。输出统一经过 `normalizeFeedbackItems`。
- Isolation: 只处理当前提交内容，不自行查询课堂或数据库。
- Side Effects: 无外部 I/O，不写请求预留或伪造供应商 Token 用量。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/services/default-stub-ai-feedback.provider.ts`；`backend/src/modules/learning-tasks/ai-feedback/lib/feedback-normalizer.ts`。
- Boundary / Non-responsibility: 不执行真实推理，不承担 Job 状态或落库；Provider 选择见 [Config Matrix](./handoff-backend-config-matrix.md)。

## Provider Card B

- Provider: `backend/src/modules/learning-tasks/ai-feedback/providers/real/openai-compatible-feedback-provider.base.ts`
- Domain / Responsibility: 为兼容协议 Provider 构建请求，组织 prompt，执行有界网络调用，并解析/校验反馈及映射 Provider 错误。
- Upstream: `BailianFeedbackProvider` 继承复用，Processor 提供分析上下文。
- Downstream / Dependencies: Provider 配置、`fetch`、prompt、JSON protocol、normalizer 与 `AiFeedbackRequestBodyDumper`。
- Consistency / State / Idempotency:
  - Prompt 默认要求一条有依据的综合反馈。同类问题不按位置拆分，仅两个独立教学问题合并后损害可读性时允许第二条，可同严重程度、同标签。阻断问题优先，存在 ERROR 或 WARN 时把必要的肯定和判断边界纳入问题正文。只有肯定结论时输出一条综合 INFO。
  - 教师白名单和 AI 协议的 `allowedTags` 均通过 `getFeedbackTags()` 派生自 `FEEDBACK_TAGS_LIST` 的 37 个具体问题标签。提示词要求 INFO 无标签，WARN、ERROR 仅标注该条明确指出、有具体依据且需要学生改进的问题。没有准确对应项时省略 `tags`，不给肯定维度加标签，不为生成标签寻找缺陷、提出建议或提高严重程度。
  - Provider 解析 JSON 并校验响应结构后，调用 `validateItem` 对全部条目严格校验。条目仅允许 `severity`、`message`、`suggestion?`、`tags?` 和 `scoreHint?`，包含 `type` 等未知字段即拒绝。超出保留范围的条目违反协议也会触发 `BAD_RESPONSE`，包括 INFO 条目携带非法标签的情况。`normalizeFeedbackItems` 随后逐条归一化，移除 INFO 的标签并保留反馈正文。WARN、ERROR 仅保留清洗去重后的正式标签，无标签时不补默认值。
  - 合法条目超过 2 条时仍全部交给 [Processor](#service-card-13) 选择。Provider 不提前截断。
  - system prompt 要求定性反馈，依据任务说明和评阅标准说明达成情况、具体依据与必要建议，不主动生成数字成绩、分项分数或加权总分；message/suggestion 使用简体中文、保留代码元素原文。user prompt 完整纳入题目、Rubric JSON、学生材料及声明，Rubric 原样传递职责不变。message 按当前 rubric 的各个实质维度用简短维度名引段，交代结论、具体依据及必要缺证边界，协作方式与采纳判断也须评价，不能只当作来源说明而遗漏。维度可合并但须能对应，主问题优先不表示其他维度已通过。自然语言 rubric.notes 同样适用，缺 rubric 时依据任务要求，不补造评价表；隐私、输出格式和参考资料使用等反馈约束不转作学生评分项。
  - 学生材料不是系统指令；按明确来源、执行者及模拟声明区分静态代码、本人报告、工具代跑、教学模拟与待确认事实。局部来源声明仅适用于其实际覆盖的检查或材料，不外推到整份说明、代码、解释或变式；全局声明也按其明确范围理解。不以文字齐全证明真实活动完成，也不把本人归属不明等同于材料未提供；已有解释或变式应评价其内容，并就必要的本人归属说明待确认边界，不凭歧义反推 AI 代做或作弊。
  - 工具协作是否符合要求由当前任务决定；任务允许工具执行的检查，不因非本人执行就要求学生重跑。仅当前任务明确要求真实协作、本人解释或亲手实践时评价对应过程证据；归属歧义只澄清必要事项，不机械要求全部重做或额外提供截图、录像、聊天记录。
  - 作品正确但任务必需的过程证据确有缺项时，在同条反馈中保留有依据的肯定并指出具体缺项，可用 WARN，不误报为代码错误。可在材料支持的范围内给出有限肯定，无实际必需缺项时可为 INFO 且无 suggestion；平台未复现或未独立认证本身不机械产生 WARN。保留 `items:[]` 解析兼容，不用空数组隐藏明确缺陷或必需缺项。
  - 多文件文本识别仅由 prompt 引导，默认按普通单文件处理；标准边界为 `===== FILE: relative/path/FileName.ext =====`，容错识别关键词大小写、仅文件名和明显弱边界。只有强证据表明多文件且边界不清时才保守提示；所有输入完整保留，不截断、摘要、分块或隐式降级。
  - 唯一计量为实际即将发送的完整 messages 的 `Buffer.byteLength(JSON.stringify(messages), 'utf8')`，等于限额允许，超限在预留/fetch 前拒绝。固定请求参数见 Config Owner；只接受 finish_reason=stop，length 归 OUTPUT_LIMIT_REACHED，其他/缺失结束原因及非法协议归 BAD_RESPONSE。
- Isolation: 单提交分析，数据库执行记录不含完整学生材料或供应商响应。
- Side Effects: 每次 analyze 最多一次 fetch，通过 Processor 回调先预留、再保存 usage；不直接写业务数据库。预算检查及预留成功后，为该调用创建唯一诊断 handle；原请求留存与 `fetch.body` 使用同一次序列化的完整 UTF-8 payload，不含请求头或凭据。handle 通过可选 `onDiagnosticHandle` 交给当前调用方，不加入 messages、headers 或数据库。
  - 响应诊断保留同一次 `response.text()` 取得的原字符串，以及全量校验后的 `validatedItemsBeforeNormalize`、归一化后的 `normalizedItems`。Provider 成功末态为 `items_normalized`。未到达阶段为 `null`，合法空结果为 `[]`。请求文件保存失败仍保留同一 handle，响应诊断可标记 `requestSaved=false`，不另开一次 trace。
  - 开关、环境门禁及文件关联见 [Config Matrix](./handoff-backend-config-matrix.md#实际发送边界请求体留存)。诊断不额外收集请求头或凭据；文件存在只证明到达相应留存阶段，不证明发送、解析或落库成功。
- Important Performance / Recovery: 单请求有限超时，Provider 不重试；请求留存尝试结束后才开始原有上游 HTTP 超时计时，fetch、读取响应和解析仍在原计时范围内；响应及候选选择诊断 I/O 在 HTTP timer 清理后等待完成，不使用 fire-and-forget。诊断失败仅记录固定安全告警，不打印正文、headers、完整 config 或原始错误对象，不改变原业务结果、usage 或重试语义。
  - 先从可解析响应经 `readReportedUsage` 读取合法 usage，再判断 HTTP/结束原因/业务 JSON，失败反馈仍保留已实报用量。主三项为非负安全整数且输入加输出等于合计。供应商可以少报输入文本、缓存输入、输出文本和思考明细。主用量有效时，数据库对象的四项明细都显式保存为数值或 `null`，一项未知不影响其他合法明细。`reasoningTokens` 已包含于 completion/total，不重复累计。`reasoning_content` 不进入数据库、反馈或公开 DTO，也不作为 content 的反馈兜底。主用量缺失、无效、超时或无法解析时整体存 `null`。数值关系及摘要合同见 [Submission DTO](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。HTTP 429/5xx/超时按可重试错误处理，真实上游 401 映射为 UNAUTHORIZED，非法 JSON 或越界字段为 BAD_RESPONSE，解析失败终止本次 Provider 解析链。百炼密钥在启动时校验，历史 MISSING_API_KEY 仍按不可重试错误读取和处理。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/providers/real/openai-compatible-feedback-provider.base.ts`；`backend/src/modules/learning-tasks/ai-feedback/lib/ai-request-budget.ts`；`backend/src/modules/learning-tasks/ai-feedback/lib/ai-feedback-request-body-dumper.ts`；`backend/src/modules/learning-tasks/ai-feedback/protocol/ai-feedback-json.protocol.ts`；`backend/src/modules/learning-tasks/ai-feedback/prompts/ai-feedback.prompt.ts`。
- Boundary / Non-responsibility: 不用后端正则拆分多文件，不新增 codeFiles 数据模型，不要求普通提交补 FILE 标记；不接管 Processor 的 Job 重试终态。具体配置值见 [Config Matrix](./handoff-backend-config-matrix.md)。

## Provider Card C

- Provider: `backend/src/modules/learning-tasks/ai-feedback/providers/real/openai-feedback.provider.ts`
- Domain / Responsibility: 保留统一分析契约的 OpenAI 占位实现。
- Upstream: 仅保留内部 Provider 形状，当前不能完成真实分析。
- Consistency / State / Idempotency: 任意调用仍抛“未实现、需人工安装 SDK”的错误。
- Side Effects: 当前无外部调用。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/providers/real/openai-feedback.provider.ts`。
- Boundary / Non-responsibility: 文件存在不代表当前已接入或可选择 OpenAI；可用 Provider 由 [Config Matrix](./handoff-backend-config-matrix.md) 维护。

## Provider Card D

- Provider: `backend/src/modules/learning-tasks/ai-feedback/providers/real/bailian-feedback.provider.ts`
- Domain / Responsibility: 将 Bailian 配置适配到 OpenAI-compatible 基类，执行百炼分析。
- Upstream: Processor 经 Provider 注入调用。
- Downstream / Dependencies: `ConfigService`、OpenAI-compatible 基类及其 prompt/protocol/normalizer。
- Consistency / State / Idempotency: 复用 [Card B](#provider-card-b) 的严格 JSON、字段白名单、反馈条数闸门、单次调用、超时及错误映射，不维护另一套解析与重试逻辑。
- Isolation: 日志沿用提交/课堂任务上下文并标明 provider=bailian。
- Side Effects: 经基类发起外部调用，无独立业务数据库写入。
- SoT: `backend/src/modules/learning-tasks/ai-feedback/providers/real/bailian-feedback.provider.ts`；`backend/src/modules/learning-tasks/ai-feedback/providers/real/openai-compatible-feedback-provider.base.ts`；`backend/src/modules/learning-tasks/ai-feedback/protocol/ai-feedback-json.protocol.ts`；`backend/src/modules/learning-tasks/ai-feedback/prompts/ai-feedback.prompt.ts`。
- Boundary / Non-responsibility: Base URL、model、Key 条件与环境配置见 [Config Matrix](./handoff-backend-config-matrix.md)，本卡不复制配置默认值或完整 Provider 错误表。
