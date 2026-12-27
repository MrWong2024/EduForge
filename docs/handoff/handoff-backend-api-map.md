# 接口地图（Controller Scan）

## Scope / Owner

本文是公开 HTTP endpoint inventory 与 endpoint-level contract 的 Owner，回答“接口在哪里、谁能调用、对外做什么”。源码是最高事实源；下文 runtime Path 保留统一 `/api` 前缀。

- 本文拥有 Method/Path、endpoint purpose、Controller-level authentication / authorization、ownership、资源边界、生命周期、业务/HTTP 错误、可见副作用与必要的高层兼容语义。
- Query 字段、validation/transform/default、完整 response/nested shape、enum/nullability 和 safe exposure 由 [DTO / Public Data Contract Cheatsheet](./handoff-backend-dto-cheatsheet.md) 唯一维护。
- 内部配对、查询、排序、聚合公式、比率分母与计算、索引及性能策略见 [Service Map](./handoff-backend-service-map.md)；配置参数见 [Config Matrix](./handoff-backend-config-matrix.md)。
- frontend consumption 与 BFF 见 [Frontend API Map](./handoff-frontend-api-map.md)；testing/evidence 见 [Backend Testing Playbook](./handoff-backend-testing-playbook.md) 和 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md)。

## 全局认证与授权口径

- 认证使用服务端 Session + HttpOnly Cookie，Cookie 名称 `ef_session`。登录创建服务端 session 并写 Cookie；注销清除 Cookie 并使该 session 失效。
- 当前用户探针固定为 `GET /api/users/me`，用于确认 Cookie session 与当前用户身份已建立；公开数据见 [DTO Users](./handoff-backend-dto-cheatsheet.md#users)。
- 全局 `SessionAuthGuard` 通过 `APP_GUARD` 保护非 `@Public()` 路由；公开例外包括登录、忘记密码、重置密码等显式 Public 路由。
- 已登录师生页面的业务写入可携带 `X-Expected-User-Id`。Guard 先验证该请求的真实会话，未认证返回原有 401。有效会话与页面预期账号不一致，或所传 ID 为空或无效时，返回 409，公开错误码为 `PAGE_ACCOUNT_MISMATCH`，提示重新打开页面。这个字段只约束写入归属，角色和资源权限仍由服务端判定。省略请求头的既有后端直连调用沿用原合同。
- `RolesGuard` 由 Controller 显式启用；Service 继续执行资源归属校验，前端 role gate 仅承担体验层入口约束，不能替代后端授权。
- `TEACHER_ROLES` 接受 `teacher` 或 `admin`，课程、班级、课堂任务、提交与报表仍按各入口校验资源归属；`STUDENT` 仅访问自己 Enrollment ACTIVE 的班级任务、自己的提交与反馈。
- Enrollment 是成员关系的权威来源。采用当前学生范围的授权与统计使用 `role=STUDENT,status=ACTIVE` 的 Enrollment；旧 `classroom.studentIds` 已退役，不再输出或作为 fallback，公开数据见 [DTO Classroom family](./handoff-backend-dto-cheatsheet.md#classrooms)。
- 课堂分析、报表、复盘、导出及课堂提交读取按班级和课堂任务实例隔离，教师所有权及学生范围依各入口校验。禁止用模板 `taskId` 兜底跨班聚合，通用模板入口的独立语义见 Learning Tasks。课堂任务 AI 指标在授权实例上分别按 Job 和 AI 反馈各自的时间口径应用查询窗口，符合条件的已移出学生历史记录仍计入，见 [Service Card 11](./handoff-backend-service-map.md#service-card-11)。
- 登录与会话均要求用户 active；会话须未过期且凭据版本有效，非字符串或不符合格式的 Cookie 不进入查询。认证失败、停用或凭据失效统一返回 `401 Unauthorized`，不区分账号不存在、停用和密码错误。会话认证通过后，debug/ops 开关关闭返回 `404`，优先于角色拒绝的 `403`。详见 [AI Feedback Debug / Ops](#ai-feedback-debug--ops门禁接口)。

- 已授权操作在正常流程中确认其实际依赖的持久化字段违反契约时，返回通用 `500 Internal server error`。响应不包含字段名或原值。既有资源不可见、无权限和正常竞争继续按各入口合同处理。
- 课程、班级、课堂任务、模板、作品和反馈的正式 `createdAt`、`updatedAt` 取自各自的持久化字段。正常读取确认实际依赖的时间字段非法时沿用通用 500。分页总数统计原查询范围内符合条件的记录。没有提交时的 `lastSubmissionAt: null` 及未取得独立时间证据时的 `TIME_UNKNOWN` 沿用各自合同。

## App

| Method | Path   | 用途                            |
| ------ | ------ | ------------------------------- |
| GET    | `/api` | 基础连通性返回（Hello World）。 |

## Auth

| Method | Path                        | 用途                                                       |
| ------ | --------------------------- | ---------------------------------------------------------- |
| POST   | `/api/auth/login`           | 登录并写入 `ef_session` Cookie（HttpOnly）。               |
| POST   | `/api/auth/logout`          | 注销并清除 `ef_session` Cookie。                           |
| POST   | `/api/auth/forgot-password` | 提交邮箱申请一次性密码重置邮件（固定返回通用成功提示）。 |
| POST   | `/api/auth/reset-password`  | 使用一次性 token 设置新密码，使修改前的会话与重置凭据失效。 |

Notes:

- login/logout 成功均为 HTTP 201；forgot-password/reset-password 成功均为 HTTP 200。
- 师生顶栏退出发送 `X-Expected-User-Id`，由认证 Guard 比对本次请求的有效会话。账号不一致返回 `409 PAGE_ACCOUNT_MISMATCH`，原会话继续有效且响应不清 Cookie。未认证仍为 `401`。匹配时撤销当前会话并按原属性清除 `ef_session`，省略请求头的后端直连调用兼容。已受理退出的响应可能先于或晚于另一标签的新登录响应。
- 忘记密码与重置密码是公开入口。忘记密码对邮箱不存在、不可登录用户及正常请求统一返回通用成功提示，避免枚举；只有允许登录的用户才创建 token 并触发邮件。
- 新申请在 User 上成功占位时即取代旧重置凭据。60 秒冷却期内占位未命中，不创建 token、不影响已有凭据，也不发邮件。新邮件发送失败不恢复旧凭据，不回退本次占位。通用 HTTP `200` 无法证明占位或发信成功。
- 重置使用一次性 token。token 无效、已消费、过期、被新请求替代、凭据代次过旧或用户不可登录时，统一返回 400 `RESET_TOKEN_INVALID`。预检后用户业务版本变化导致条件写入未命中时也返回同一错误，不公开版本冲突。公开文案见 [DTO 密码与错误](./handoff-backend-dto-cheatsheet.md#密码与公开错误合同)。正常成功使修改前的全部会话与重置凭据失效，不会自动登录或写入登录 Cookie。竞争失败不恢复已消费 token，应重新申请重置链接；密码已写入后发生后续故障不自动回滚或重放。
- 请求校验、公开 message 及凭据省略见 [DTO Auth](./handoff-backend-dto-cheatsheet.md#auth)；token 领取、失效与恢复策略见 [Service Card 01C](./handoff-backend-service-map.md#service-card-01c)。

## Users

| Method | Path                            | 用途                                                         |
| ------ | ------------------------------- | ------------------------------------------------------------ |
| GET    | `/api/users/me`                 | 读取当前会话用户公开信息及整条记录的 `version`。              |
| PATCH  | `/api/users/me`                 | 携带 `expectedVersion` 更新 `name/studentNo/employeeNo`。      |
| POST   | `/api/users/me/change-password` | 当前登录用户自助修改密码（需校验 `currentPassword`）。       |

Notes:

- 读取与修改资料都基于当前登录会话，不接受替其他用户修改资料；公开资料白名单与相同返回投影见 [DTO Users](./handoff-backend-dto-cheatsheet.md#users)。
- GET 和 PATCH 成功均返回 HTTP 200。PATCH 缺少或传入非法 `expectedVersion` 返回 400。版本匹配后，仅提交版本或资料无净变化时返回原资料及版本，不写库。有变化时同次更新并返回新版本。确认版本不一致时，即使目标值已满足也返回 409 `RECORD_VERSION_CONFLICT`。
- 自助改密不接收客户端版本，成功返回 HTTP 200。改密先校验当前密码；无竞争成功后原 Cookie 继续有效，其它旧会话与旧重置凭据失效。从服务端读取账号到改密写入期间，账号及凭据仍有效但业务版本已变化时返回 409 `RECORD_VERSION_CONFLICT`。账号停用、凭据失效或迁入时当前会话已注销则返回 401，要求重新登录；若密码已写入，不回滚新密码或复活会话。内部协作见 [Service Card 02](./handoff-backend-service-map.md#service-card-02)，密码及错误字段见 [DTO](./handoff-backend-dto-cheatsheet.md#密码与公开错误合同)。

## Courses

| Method | Path                              | 用途                                    |
| ------ | --------------------------------- | --------------------------------------- |
| POST   | `/api/courses`                    | 教师创建课程。                          |
| PATCH  | `/api/courses/:id`                | 教师更新课程（含 `status` 归档/恢复）。 |
| DELETE | `/api/courses/:id`                | 教师删除空课程（仅无班级引用时允许）。  |
| GET    | `/api/courses`                    | 教师分页查询课程。                      |
| GET    | `/api/courses/:id`                | 教师获取单课程详情。                    |
| GET    | `/api/courses/:courseId/overview` | 课程总览（AB）。                        |
| POST   | `/api/courses/:id/archive`        | 归档课程。                              |

Notes:

- `teacher` 或 `admin` 可通过课程角色门禁，课程仍须由当前用户创建。总览仅涵盖该用户名下班级，课堂任务按实例隔离，采用当前学生范围的指标以有效 Enrollment 为准。
- 总览是当前课程口径下的提交覆盖与 AI 运行概览，支持无时间下界的历史读取；各窗口、兼容提交率与整体覆盖率的区别见 [DTO 课程总览](./handoff-backend-dto-cheatsheet.md#课程总览)，聚合见 [Service Card 08C](./handoff-backend-service-map.md#service-card-08c)。
- 课程状态为 `ACTIVE | ARCHIVED`。PATCH 省略状态时保留原值，支持归档与恢复。已归档课程允许创建班级，普通内容编辑仍返回 `400`。即使资料值相同或同时要求恢复，归档期间提交基础字段仍整笔拒绝。
- 课程新建、列表、详情和更新返回完整记录及 `version`。PATCH（200）和专用 POST archive（201）均在请求体中要求 `expectedVersion`。仅版本或无净变化时须先匹配版本，成功后保留原版本和 `updatedAt`。有净变化时版本加 1。缺失或非法版本返回 400。
- 同一起点的编辑先成功时，旧版编辑、归档或删除返回 409 `RECORD_VERSION_CONFLICT`，即使修改不同字段或目标已满足。归档先成功时，含基础字段的 PATCH 返回 `400 Archived courses cannot be updated`。空课程先删除时，在途编辑、归档或再次删除返回 `404 Course not found`。
- DELETE 要求 Query `expectedVersion`，先核对本人课程版本，成功返回 `200 { ok: true, id, version }`，其中版本为删除前的值。仅无任何班级引用的空课程可删除；非空时返回 `409 Conflict`，`code=COURSE_NOT_EMPTY`，message=`该课程下已有班级记录，不能删除，只能归档`。
- 有权限的教师同时删除空课程并为该课程建班时，若删除先提交，DELETE 返回 `200 { ok: true, id, version }`，POST 返回 `404`。若建班先提交，POST 返回 `201`，DELETE 返回上述 `409 COURSE_NOT_EMPTY`。
- 引用检查与内部一致性见 [Service Card 03](./handoff-backend-service-map.md#service-card-03)。课程分类是对齐坐标，不构成外键或额外权限边界；字段与返回数据见 [DTO Courses](./handoff-backend-dto-cheatsheet.md#courses)。

## Classrooms

| Method | Path                                                  | 用途                                                                                                                      |
| ------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/classrooms`                                     | 教师创建班级并分配 `joinCode`。                                                                                           |
| PATCH  | `/api/classrooms/:id`                                 | 教师更新班级（含 `status` 归档/恢复）。                                                                                   |
| DELETE | `/api/classrooms/:id`                                 | 教师删除空班级（仅无任务且无 enrollment 历史时允许）。                                                                    |
| GET    | `/api/classrooms`                                     | 教师分页查询班级。                                                                                                        |
| POST   | `/api/classrooms/join`                                | 学生首次入班、重复入班或确认重新加入。                                                                                                |
| GET    | `/api/classrooms/mine/dashboard`                      | 学生学习看板（按 `classroomTaskId` 聚合个人提交与 AI 状态；Query `includeHistorical` 可回看当前 ACTIVE 班级下历史任务）。 |
| GET    | `/api/classrooms/:id/dashboard`                       | 教师班级看板（按 `classroomTaskId` 聚合提交/AI 状态/tags；Query `includeClosedTasks` 可显式包含已关闭任务）。             |
| GET    | `/api/classrooms/:classroomId/weekly-report`          | 班级周报（AA）。                                                                                                          |
| GET    | `/api/classrooms/:classroomId/process-assessment`     | 过程性评价（Z6）。                                                                                                        |
| GET    | `/api/classrooms/:classroomId/process-assessment.csv` | 过程性评价 CSV（Z6）。                                                                                                    |
| GET    | `/api/classrooms/:classroomId/ai-learning-analytics`  | AI 反馈介入成效分析：班级总览与课堂任务趋势。                                                                             |
| GET    | `/api/classrooms/:classroomId/ai-learning-analytics/report` | AI 反馈介入成效分析：从同一次只读快照返回班级总览和学生分页。                                                       |
| GET    | `/api/classrooms/:classroomId/ai-learning-analytics/students` | AI 反馈介入成效分析：ACTIVE 学生分页列表。                                                                         |
| GET    | `/api/classrooms/:classroomId/ai-learning-analytics/students/:studentId` | AI 反馈介入成效分析：单个 ACTIVE 学生详情与全任务点。                                                       |
| GET    | `/api/classrooms/:classroomId/export/snapshot`        | 教学数据快照导出（Z9）。                                                                                                  |
| GET    | `/api/classrooms/:id`                                 | 获取班级详情（teacher owner 或 student member）。                                                                         |
| GET    | `/api/classrooms/:id/students`                        | 教师分页查看班级正式成员列表（默认 Enrollment ACTIVE；`includeRemoved=1/true` 可包含 REMOVED）。                          |
| POST   | `/api/classrooms/:id/archive`                         | 教师归档班级。                                                                                                            |
| POST   | `/api/classrooms/:id/students/:uid/remove`            | 教师按名册中的成员关系版本移出学生。                                                                                                            |

Notes:

- 教师管理与报表入口要求 teacher owner；班级详情允许 owner teacher 或当前正式学生成员。成员权威来源为 Enrollment，不回退 legacy studentIds。
- 看板、课程总览、周报、过程性评价、教学导出快照及课堂复盘包在各自统计范围内按 `isLate === true` 计入迟交。以 `createdAt` 定义的窗口仍按记录创建时间筛选。
- 建班允许本人 `ACTIVE` 或 `ARCHIVED` 课程。课程不存在或不属于当前教师时返回 `404`，本人课程状态损坏时返回通用 `500`。移出学生时，授权后若回执所需的班级版本、班级状态或已存在的关联课程状态损坏，返回通用 `500`，成员关系保持原样。
- 建班、列表、详情、更新、入班与移出学生的完整班级回执均含班级 `version`。PATCH（200）和专用 POST archive（201）均要求 Body `expectedVersion`。仅版本或目标已满足时也须匹配版本，匹配后无变化则不改版本和 `updatedAt`。实际修改同次递增一次。DELETE 要求 Query `expectedVersion`，先核对本人班级版本，成功返回 `200 { ok: true, id, version }`，版本取删除前的值。缺失或非法版本返回 400。
- 改名先成功时，旧版编辑、归档或删除返回 409 `RECORD_VERSION_CONFLICT`。归档先成功时，含名称的 PATCH 返回 `400 Archived classrooms cannot be updated`，包括同名或同时恢复。两次同版归档发生实际竞争时，后者返回版本冲突。空班级先删除时，在途编辑、归档或再次删除返回 `404 Classroom not found`。
- 正式成员列表仅 owner teacher 可读，非 owner 返回 `404`；默认 ACTIVE，显式包含移除成员时返回 ACTIVE + REMOVED 历史。每项 `enrollmentVersion` 取该学生在本班的成员关系版本。数据及选项解析见 [DTO Classroom family](./handoff-backend-dto-cheatsheet.md#classrooms)，默认成员排序和读取策略见 [Service Card 04](./handoff-backend-service-map.md#service-card-04)。
- 入班只操作当前认证学生本人。普通请求提交 `joinCode`，首次创建 ACTIVE 关系，已有 ACTIVE 时直接确认。已移出时返回 409 `ENROLLMENT_REJOIN_REQUIRED`，消息为“你曾被移出该班级，请确认是否重新加入。”，附 `classroomId` 和 `enrollmentVersion`。仅在加入码及班级可加入条件通过后提供确认信息。
- 学生主动确认时向同一入口提交原加入码、该班级 ID 和此次确认信息中的关系版本。加入码与目标不匹配或班级不存在返回 `404 Classroom not found`，已归档返回 `400 Classroom is archived`。确认不创建缺失的关系。
- 教师按操作起点名册的 `enrollmentVersion` 移出学生，已归档班级仍允许管理成员。移出与确认均要求 Body `expectedVersion`，关系不存在返回 `404 Enrollment not found`。先匹配关系版本，再判断是否已是目标状态。有效转换将关系版本加 1，同版同状态保持原关系。成功均为 201，回执含完整班级和对应的 `enrollment`。
- 两次普通首次入班可均成功，仅创建一条关系。同版移出或同版确认仅一次转换成功，旧请求返回 409 `RECORD_VERSION_CONFLICT`，即使目标状态已满足。重复入班读到 ACTIVE 后若发生移出，先前回执仍可为 ACTIVE，最终关系为 REMOVED。移出先提交、普通入班读到 REMOVED 时须重新确认。
- 教师看板默认仅返回 ACTIVE 课堂任务；显式包含关闭任务时返回 ACTIVE + CLOSED；RECALLED 实例不返回。既有实例不因关联模板非 PUBLISHED 而消失。各任务行的提交、迟交、AI 状态和标签按返回的任务范围及当前有效学生名单统计。归档建议中的 `lastSubmissionAt` 取本班全部课堂任务实例的最近提交时间，覆盖不可见实例、缺少关联模板的实例及已移出学生的历史提交。归档建议只作提示，不自动改变班级状态。
- 学生看板要求当前 Enrollment ACTIVE，默认只展示 ACTIVE 班级内 ACTIVE 课堂任务。模板变为 ARCHIVED/DRAFT 不影响既有实例可见性。有截止时间的任务在截止后 30 天内仍显示为近期过期，更早的归为历史；无截止时间的任务在发布后 90 天内显示，更早的归为历史。includeHistorical 仅放开时间窗口，不放开班级或课堂任务状态边界。
- 学生看板用截止时间决定任务的时间可见性，无截止时使用发布时间。当前页返回各任务的发布时间。
- 学生看板的 `myLatestSubmission.aiFeedbackStatus` 和 `completionStatus` 使用同一读取时点的最新作品 Job 与反馈。完成态优先采用教师反馈，见 [Service Card 06](./handoff-backend-service-map.md#service-card-06)。
- 看板的状态字段、公开摘要及缺失关联兼容见 [DTO Dashboard / Student state](./handoff-backend-dto-cheatsheet.md#teacher--student-dashboard-response-family)；归档建议与任务筛选计算分别见 [Service Card 05](./handoff-backend-service-map.md#service-card-05) / [06](./handoff-backend-service-map.md#service-card-06)。
- Weekly report 是 teacher owner 的班级进度/风险/AI 概览。提交、迟交、提交覆盖率和未提交风险按当前有效学生名单统计。AI Job 和 AI 热门标签按本班纳入查询的课堂任务实例及各自时间窗口统计，符合条件的已移出学生历史 Job 和 AI 反馈仍可计入。窗口与公开数据见 [DTO Weekly report](./handoff-backend-dto-cheatsheet.md#weekly-report)，内部计算见 [Service Card 08B](./handoff-backend-service-map.md#service-card-08b)。
- Process Assessment JSON / CSV 均为 teacher owner 的过程性指标，不能作为正式成绩仲裁。二者使用同一窗口内状态明确为 `ACTIVE` 或 `CLOSED` 的课堂任务和相同临时排除口径。JSON 分页返回，CSV 默认分页并可显式导出全班，媒体类型为 `text/csv; charset=utf-8`。临时任务排除只改变本次分析，不修改教学数据；零提交及排除全部任务时仍返回当前 ACTIVE 学生。
- PA 的合法窗口、term 旧链接兼容、零值、rubric 及 CSV 数据合同见 [DTO Process Assessment](./handoff-backend-dto-cheatsheet.md#process-assessment)；评分、risk 与排除重算见 [Service Card 08G](./handoff-backend-service-map.md#service-card-08g)。
- AI Learning Analytics 的独立总览、组合报表、学生列表和学生详情四个入口均要求 `TEACHER_ROLES` 并校验班级所有者身份；课堂不存在或非 owner 返回 `404 Classroom not found`。学生详情仅允许当前课堂 ACTIVE Enrollment 学生，REMOVED、外班及非法学生 id 均安全返回 `404`。
- Analytics 以课堂任务发布时间界定范围，各入口统一保留有效 ACTIVE/CLOSED 任务的完整提交链，并支持当前查询临时排除。总览和学生详情的任务标题取实例发布时保存的标题。每次读取使用独立只读快照。组合入口接受学生列表 Query，其窗口和任务排除作用于两区，搜索、指标筛选和分页只作用于学生表。学生列表的 q 只匹配姓名或学号，使用不区分大小写的子串匹配，并与 overallOutcome、engagementStatus 采用 AND 组合。非法 Query 按 DTO 校验拒绝（`400`）。V1.2 区分新增提交与作品更新，公开响应见 [DTO Analytics](./handoff-backend-dto-cheatsheet.md#ai-learning-analytics)，读取、配对和分页见 [Service Card 08I](./handoff-backend-service-map.md#service-card-08i)。
- Analytics 为只读记录对照，不回填、重评、解锁或改写历史业务事实。可用反馈交付排除已知模拟评阅与成功空反馈，历史来源未知不认证为真实模型；不同来源/模型、未比较较新版本及证据不足均提供安全提示。分析仅反映现存作品更新与反馈条目负荷，不覆盖全部 AI 使用，不是缺陷数、正确率、正式成绩、学习能力或因果贡献结论，也不能证明已阅读、理解或采纳。净结果可能相互抵消，不代表时间序列趋势；反馈阶段不表示态度、AI 依赖、能力或风险。
- Snapshot 是 teacher owner 的体积受控教学数据快照导出，整体与逐任务共性问题仅按问题标签和严重程度汇总。超量数据附带截断提示；Query、meta/notes、公开投影与敏感省略见 [DTO Snapshot](./handoff-backend-dto-cheatsheet.md#classroom-export-snapshot)，组合与截断策略见 [Service Card 08H](./handoff-backend-service-map.md#service-card-08h)。
- 班级状态为 `ACTIVE | ARCHIVED`，PATCH 支持归档/恢复，保留 POST archive。省略状态时保留原值。入班和发布要求班级为 `ACTIVE`。仅无 ClassroomTask 且无 Enrollment 记录（包含 REMOVED 历史）的空班级可删除；只有旧 studentIds 残留不再阻止删除。非空时返回 `409 Conflict`，`code=CLASSROOM_NOT_EMPTY`，message=`该班级已有成员或任务记录，不能删除，只能归档`。

对同一初始为空的 ACTIVE 班级，合法删班请求分别与入班或发布请求并发时，结果如下。删班成功不级联删除关联资源。

| 并发 POST | 先提交方 | DELETE | POST | 终态 |
| --- | --- | --- | --- | --- |
| `/api/classrooms/join` | 删班 | `200 { ok: true, id, version }` | `404 Classroom not found` | 班级已删除，无成员关系或课堂任务 |
| `/api/classrooms/join` | 入班 | `409 CLASSROOM_NOT_EMPTY` | `201` | 班级保留，新增一条 ACTIVE 成员关系 |
| `/api/classrooms/:id/tasks` | 删班 | `200 { ok: true, id, version }` | `404 Classroom not found` | 班级已删除，无成员关系或课堂任务 |
| `/api/classrooms/:id/tasks` | 发布 | `409 CLASSROOM_NOT_EMPTY` | `201` | 班级保留，新增一个课堂任务实例 |

## Classroom Tasks（Classrooms 子资源）

| Method | Path                                                                      | 用途                                                              |
| ------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| POST   | `/api/classrooms/:id/tasks`                                               | 教师将已发布 Task 发布到班级（生成 ClassroomTask 实例）。         |
| GET    | `/api/classrooms/:id/publishable-task-templates`                          | 班级发布候选模板分页查询（内置可见性/PUBLISHED/已发布去重规则）。 |
| GET    | `/api/classrooms/:id/tasks`                                               | 教师/学生查看班级任务列表。                                       |
| GET    | `/api/classrooms/:id/tasks/:classroomTaskId`                              | 教师/学生查看班级任务详情。                                       |
| PATCH  | `/api/classrooms/:classroomId/tasks/:classroomTaskId`                     | 教师更新课堂任务实例级发布参数（截止时间/迟交）。                 |
| PATCH  | `/api/classrooms/:classroomId/tasks/:classroomTaskId/status`              | 教师更新课堂任务实例生命周期状态（关闭/撤回/恢复提交）。          |
| DELETE | `/api/classrooms/:classroomId/tasks/:classroomTaskId`                     | 教师删除自己班级中没有关联记录的课堂任务实例。                    |
| POST   | `/api/classrooms/:classroomId/tasks/:classroomTaskId/submissions`         | 班级发布实例提交入口（绑定 `classroomTaskId`）。                  |
| GET    | `/api/classrooms/:classroomId/tasks/:classroomTaskId/submissions`         | 教师分页查看课堂任务实例提交列表（仅 `classroomTaskId`）。        |
| GET    | `/api/classrooms/:classroomId/tasks/:classroomTaskId/my-task-detail`      | 学生端任务聚合详情（Z3）。                                        |
| GET    | `/api/classrooms/:classroomId/tasks/:classroomTaskId/learning-trajectory` | 学习轨迹（Z4）。                                                  |
| GET    | `/api/classrooms/:classroomId/tasks/:classroomTaskId/review-pack`         | 课堂复盘包（Z5）。                                                |
| GET    | `/api/classrooms/:classroomId/tasks/:classroomTaskId/ai-metrics`          | AI 运行指标报表（AI）。                                           |

Notes:

- 管理、提交列表、轨迹、复盘和 AI metrics 入口要求 teacher owner；普通任务列表/详情允许 owner teacher 或当前 Enrollment ACTIVE 学生。实例必须属于路径所指班级。
- 发布候选查询仅 owner teacher 可读，非 owner 返回 `404`；仅返回当前教师可见的已发布模板（自己私有、自己共享、他人共享），排除当前班级已发布过的模板。每项 `version` 来自该模板。字段见 [DTO 发布候选](./handoff-backend-dto-cheatsheet.md#发布候选模板)；课程分类优先与排序见 [Service Card 07](./handoff-backend-service-map.md#service-card-07)，索引见 [08](./handoff-backend-service-map.md#service-card-08)。
- 发布 POST 的 Body 必填 `taskId` 和所选模板的 `expectedTaskVersion`，无需提供班级或新实例版本。班级非本人所有、模板不存在或不可见时返回 `404`。班级已归档或可见模板非 PUBLISHED 时返回 `400`。以服务端选定合法模板快照的读取时点核验版本。选定前模板仍有发布资格但版本已变，即使内容复原也返回 `409 RECORD_VERSION_CONFLICT`，不读取 ZIP 或写入。选定后模板编辑、归档或可见性变化不替换该快照。写事务仍复核班级归属和 ACTIVE 状态。同班同模板首次并发发布仅一次 `201`，重复发布返回 `400`，已撤回的实例仍占用该位置。
- 服务端发布前校验候选快照，确认坏数据时返回通用 `500`。发布时保存教学内容，模板之后编辑/归档不改写实例；发布和更新均不接受 AI 策略字段，普通 PATCH 继续拒绝快照等禁止字段。外链文字被保存，不保证外部文件内容固定。
- 新实例默认 ACTIVE。关闭（`ACTIVE -> CLOSED`）停止新提交，保留作品和反馈，实例仍可纳入过程性评价。恢复提交（`CLOSED -> ACTIVE`）沿用原截止时间和迟交设置，能否提交仍由提交入口按实际规则判定。
- ACTIVE 或 CLOSED 均可撤回为 RECALLED，包括已有作品的实例。撤回停止新提交，保留作品、反馈和 AI Job，历史记录沿用既有读取权限。过程性评价排除该实例及其贡献；周报仍按既有活动时间口径统计，聚合边界见 [Service Card 08G](./handoff-backend-service-map.md#service-card-08g) 和 [08B](./handoff-backend-service-map.md#service-card-08b)。RECALLED 是生命周期终态，状态 PATCH 拒绝后续流转（`400`）。
- 发布、列表项、详情、配置和状态 PATCH 的完整实例均含实例自身的 `version`，新实例为 0。两个 PATCH 分别接收设置和状态，Body 均须提交操作起点的实例 `expectedVersion`。配置仅在 ACTIVE/CLOSED 可编辑，至少提供 `dueAt` 或 `allowLate`。版本匹配且设置无净变化时返回 `200`，版本和 `updatedAt` 不变。实际更新一次递增一个版本，`200` 回执含写后的状态、日期、设置及版本。输入和返回字段见 [DTO ClassroomTask](./handoff-backend-dto-cheatsheet.md#classroomtask-dto--response-family)。
- 发布、配置、状态和删除的预期版本缺失或非法返回 `400`。教师管理时班级不可见、实例不存在或不属于指定班级返回 `404`。重复当前状态、撤回后改设置或变更状态均返回 `400`。操作仍允许但版本已变时返回 `409 RECORD_VERSION_CONFLICT`，消息为「记录版本不一致，请核对最新内容后再操作。」依赖的持久化版本损坏、需要递增但已达上限或无法解释的条件写入未命中返回通用 `500`。
- 同版设置竞争即使修改不同字段或目标相同，也只有一次实际更新成功。设置与关闭或恢复提交竞争时，先写入者 `200`，后者版本冲突。先改设置再按旧版撤回、先关闭再按旧版撤回均返回 `409`，先撤回再关闭或改设置返回 `400`。两次同版关闭或撤回同一实例时，重复操作返回 `400`。
- 删除须在 Query 提交实例 `expectedVersion`。ACTIVE、CLOSED、RECALLED 均可按版本删除。编辑先成功时旧版删除返回 `409 RECORD_VERSION_CONFLICT`。该版本冲突的错误 `path` 不含查询串，不回显预期版本。版本匹配后，如有 `Submission` 或 `AiFeedbackJob` 的 `classroomTaskId` 指向该实例，则返回 `409 CLASSROOM_TASK_NOT_EMPTY`，实例及关联记录全部保留。无直接引用时返回 `200 { ok: true, id, version }`，取删除前版本。删除不级联，也不触发撤回，保留班级、源模板及其他班级的同模板实例。删除先成功时，在途修改、重复删除或向该实例提交返回 `404`。
- 教师删除与学生首次提交竞争同一空的 ACTIVE 实例时，删除先提交则 DELETE `200`、POST `404`，实例与作品均不存在。学生先提交则 POST `201`、DELETE `409`（`CLASSROOM_TASK_NOT_EMPTY`），实例保留，且该学生恰有一条 `attemptNo=1` 的作品。事务内的父实例写入见 [Service Card 07](./handoff-backend-service-map.md#service-card-07) 和 [08](./handoff-backend-service-map.md#service-card-08)。
- 教师撤回与学生首次提交竞争同一空的 ACTIVE 实例时，撤回先写入则 PATCH `200`、POST `409`，终态 RECALLED 且无作品。学生先提交则 POST `201`、PATCH `200`，终态 RECALLED 并保留一条 `attemptNo=1` 的作品。
- 课堂实例 POST 首提与后续新尝试均须在 Body 提供操作起点的 `expectedClassroomTaskVersion`，优先取 `my-task-detail.classroomTask.version`。缺失、非法或附带作品预期版本返回 `400`。成功返回 `201` 和新作品，`version` 与 `contentRevision` 均为 0。
- 课堂提交要求班级 ACTIVE、实例 ACTIVE、学生 Enrollment ACTIVE，且实例已保存发布快照；无需关联模板仍为 PUBLISHED，模板归档不拒绝既有实例提交。有截止时间、禁止迟交且已超过截止时间时，返回 `403`，`code=LATE_SUBMISSION_NOT_ALLOWED`。
- 在提交事务协调写入时核验实例版本。教师先修改设置且学生仍具备提交资格时，旧版请求返回 `409 RECORD_VERSION_CONFLICT`，消息为「记录版本不一致，请核对最新内容后再操作。」不分配尝试、不消耗冷却。若已关闭、撤回或禁止迟交且已过截止，优先按当前资格拒绝。学生先提交不改变实例版本，教师仍可用原版调整设置或状态。
- 过截止后的提交与编辑将合法省略的 `allowLate` 视为允许迟交。实际需要该设置时，坏的父对象或非布尔子值走通用 500。详情、设置和状态回执核对公开投影所需的迟交设置。
- 实例版本匹配后，同一 studentId + classroomTaskId 在冷却窗口内重复提交返回 `429`，`code=SUBMISSION_COOLDOWN_ACTIVE`，并提供重试时间提示；配置与默认窗口见 [Config Matrix](./handoff-backend-config-matrix.md)，提示数据见 [DTO Submission](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。
- 实例提交列表非 owner 返回 `404`；严格按 classroomTaskId 读取，默认只包含当前 ACTIVE 学生的 submissions，total 与 items 的成员范围一致。默认提交时间倒序及实现见 [Service Card 07](./handoff-backend-service-map.md#service-card-07)；公开列表、全来源 feedbackCount 与详情内容暴露区别见 DTO Submission。
- 实例提交列表、学习轨迹和学生任务详情的作品 AI 状态与反馈派生字段使用同一批次的读取时点。实例提交列表和学习轨迹尝试明细的 `feedbackCount` 计入所有来源。学习轨迹的严重度、标签及趋势来自 AI 反馈，关闭尝试明细仍返回最新状态和趋势。学生任务详情的摘要与预览来自 AI 反馈，最新作品的完成态优先采用教师反馈。
- my-task-detail 为 student only，仍要求 Enrollment ACTIVE。`classroomTask.version` 为实例自身版本。participationStatus 只提供状态层只读信号，原因优先级为 `CLASSROOM_NOT_ACTIVE > CLASSROOM_TASK_NOT_ACTIVE > ACTIVE`；模板状态只供展示，不决定学生运行态。该信号不计算截止、迟交或冷却；不能替代动作入口的最终校验；字段及反馈预览合同见 [DTO My-task-detail](./handoff-backend-dto-cheatsheet.md#my-task-detail--ai-feedback-summary-family)。
- Learning trajectory 覆盖当前 ACTIVE 学生，包括未提交学生；Review pack 提供该实例的问题标签和严重程度分布、典型问题样例与完整学生分层。两者均支持资源范围内无时间下界的读取，兼容窗口、返回形状和安全暴露分别见 [DTO Trajectory](./handoff-backend-dto-cheatsheet.md#learning-trajectory) / [Review pack](./handoff-backend-dto-cheatsheet.md#review-pack)；内部聚合/样例选择见 [Service Card 08E](./handoff-backend-service-map.md#service-card-08efeature-learning-trajectory-z4) / [08F](./handoff-backend-service-map.md#service-card-08f)。
- AI metrics 的 jobs 与 feedback 均严格按 classroomTaskId 隔离，不跨班；独立窗口集合与 nullable 延迟等公开数据见 [DTO AI Metrics](./handoff-backend-dto-cheatsheet.md#ai-metrics)，内部指标实现见 [Service Card 11](./handoff-backend-service-map.md#service-card-11)。

## Learning Tasks

| Method | Path                                                                 | 用途                                              |
| ------ | -------------------------------------------------------------------- | ------------------------------------------------- |
| POST   | `/api/learning-tasks/tasks`                                          | 创建任务。                                        |
| PATCH  | `/api/learning-tasks/tasks/:id`                                      | 更新任务。                                        |
| POST   | `/api/learning-tasks/tasks/:id/publish`                              | 发布任务。                                        |
| POST   | `/api/learning-tasks/tasks/:id/archive`                              | 将作者自己的已发布任务模板归档。                  |
| GET    | `/api/learning-tasks/tasks`                                          | 分页查询任务。                                    |
| GET    | `/api/learning-tasks/tasks/:id`                                      | 任务详情。                                        |
| GET    | `/api/learning-tasks/tasks/:id/submissions/mine`                     | 学生查看自己的提交与 `aiFeedbackStatus`。         |
| GET    | `/api/learning-tasks/tasks/:id/submissions`                          | 教师分页查看某任务提交。                          |
| GET    | `/api/learning-tasks/submissions/:id`                                | 提交详情及安全 AI 评阅摘要（学生本人或有权教师可见）。      |
| GET    | `/api/learning-tasks/submissions/:id/with-feedback`                  | 同一读取时点的提交详情与完整反馈列表。                  |
| PATCH  | `/api/learning-tasks/submissions/:id`                                | 学生本人在进入评阅前修改同一次提交。                    |
| POST   | `/api/learning-tasks/submissions/:id/feedback`                       | 教师新增 TEACHER 来源文字反馈。      |
| PATCH  | `/api/learning-tasks/submissions/:submissionId/feedback/:feedbackId` | 教师按反馈自身版本修改有权管理且由本人撰写的反馈。 |
| GET    | `/api/learning-tasks/submissions/:id/feedback`                       | 提交反馈列表（仅提交作品的学生本人或作品所属班级的所有者教师可见）。 |
| POST   | `/api/learning-tasks/submissions/:submissionId/ai-feedback/request`  | 手工触发 AI 入队请求（幂等）。                    |
| GET    | `/api/learning-tasks/tasks/:id/stats`                                | 任务统计（提交数、去重学生数、top tags）。        |
| GET    | `/api/learning-tasks/tasks/:id/reports/common-issues`                | common-issues 报表（topTags/examples）。 |

Notes:

- 模板可见性用于模板读取和[课堂任务实例发布](#classroom-tasksclassrooms-子资源)的资格校验。教师可用他人已发布的共享模板向自己有权发布的班级创建实例。以他人私有模板的已知 ID 请求创建实例仍返回 `404`。模板管理限 `teacher` 或 `admin`。编辑、发布对非作者或不存在的模板返回 `404`，归档对已存在的非本人模板返回 `403 Not allowed to archive task`。课程分类不参与权限、发布约束或跨课程复用限制；字段/默认/白名单见 [DTO Task template](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family)。
- 模板创建仅允许初始 DRAFT/PUBLISHED，默认 DRAFT，成功 `201` 且初始 `version` 为 0。后续单向 `DRAFT → PUBLISHED → ARCHIVED`。列表、详情及写入回执均返回模板自身的 `version`。
- 普通 PATCH 不承担生命周期变更：status 与当前状态不同时返回 `400 Task template status must be changed through lifecycle actions`；相同时忽略该字段并继续编辑其它内容。ARCHIVED 模板普通更新返回 `400 Archived tasks cannot be updated`。
- 编辑、发布和归档须在 Body 提交操作起点的 `expectedVersion`，缺失或非法返回 `400`。先核实权限和独立状态，合法版本不匹配时整笔拒绝，返回 `409 RECORD_VERSION_CONFLICT`，消息为「记录版本不一致，请核对最新内容后再操作。」服务端不重放请求。
- PATCH 成功返回 `200`，发布和归档成功返回 `201`。实际编辑、首次发布和归档各递增一次版本。版本匹配的无净变化 PATCH 保持 `version` 和 `updatedAt`。
- 创建、版本匹配的 PATCH（含无净变化）、草稿实际发布和课堂发布均校验最终生效的 ZIP 引用。显式 `[]` 清空时无需读取原 ZIP。DTO 非法和缺失/损坏/不可读/不支持/超限资料返回 400，使用引用/条目序号及安全原因，不暴露系统路径；不保存部分编辑、不创建无效实例。读取前已确认版本冲突、同版重复发布模板和归档模板均不读取 ZIP。课堂实例重复发布在插入时判断。已授权请求读取所依赖的持久化字段发现坏值时返回通用 `500`，写入前即拒绝。配置及公开投影见 [DTO ZIP 资料引用](./handoff-backend-dto-cheatsheet.md#zip-资料引用配置)。
- publish 要求 `teacher` 或 `admin` 且为模板作者。DRAFT 可发布，PUBLISHED 仅在版本匹配时幂等返回当前模板，保留首次 `publishedAt`，不修改 `updatedAt` 或版本。ARCHIVED 返回 `400 Archived task templates cannot be published`。
- archive 要求 `teacher` 或 `admin` 且为模板作者。仅 PUBLISHED 可归档，其余返回 `400 Only published task templates can be archived`。被 ClassroomTask 引用仍可归档，不影响已发布实例运行。
- 同版编辑先成功时，另一次编辑、草稿发布或已发布模板归档返回版本冲突。不同字段、相同目标值及 ZIP 校验期间的并发变化均不能绕过版本校验。
- 同版草稿发布先成功时，另一发布或未指定状态的编辑返回版本冲突，显式要求 DRAFT 的编辑返回上述生命周期 `400`。归档先成功时，编辑、发布或再次归档按各自的状态错误返回 `400`。
- 归档模板不能恢复为草稿。模板 restore POST 和模板级 submissions POST 已退役，按框架未注册路由返回 `404`。新作品通过课堂实例 POST 提交。
- 模板列表默认 `scope=mine`，包含本人全部模板。`shared` 包含明确保存为 `SHARED` 的模板（含本人共享模板），`all` 是两者的并集。旧查询参数 `createdBy` 按未知属性返回 `400`。详情允许作者读取，其他教师仅能读取明确共享的模板。不可见的模板返回 `404`。
- 模板级 submissions/stats/common-issues 继续要求模板作者权限，仅纳入该教师自有班级中属于当前模板的课堂实例；范围过滤先于分页、total、学生去重和反馈聚合。共享模板不授予作者访问他人班级作品的权限。学生 mine 仍仅本人。上述接口只接受标量 ObjectId 的 `classroomTaskId`，排除无关联或非法类型提交，不按模板 `taskId` 推测归属。
- 学生看板只统计当前学生在其可见课堂任务实例集合中的作品，不按模板 `taskId` 推测归属。
- 提交详情与反馈读取要求有效课堂关联：学生本人可读合法历史作品，不额外要求当前 ACTIVE Enrollment 或 ACTIVE 班级；教师权限仅来自所属班级 owner，不回退模板作者。正常无权用户仍为 `403`；Submission、Task、Feedback 不存在及 Feedback 不属于该提交时保留相应 `404`。字段及 detail/list 的代码暴露区别见 [DTO Submission](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。
- 独立详情 GET 和组合 GET 均沿用上述授权及关联校验。作品内容、作品 `version`、关联实例 `classroomTaskVersion`、`contentRevision`、评阅固定、AI 状态和资格基于同一读取时点。组合 GET 同时返回该时点的反馈列表，空数组表示该时点没有反馈。反馈 GET 与提交 PATCH 的响应见各自入口。
- 提交详情、反馈 GET/POST/PATCH、提交 PATCH 与 AI request 在基础身份/权限前置检查后统一校验关联：classroomTaskId 缺失、null 或非标量 ObjectId 返回 `409 Submission has no valid classroom task`；实例不存在返回 `404 Classroom task not found`；实例与提交的 taskId 不一致返回 `409 Submission does not match classroom task`；所属班级不存在返回 `404 Classroom not found`。关联失败早于作品修改、评阅版本固定及 Feedback/Job 写入；提交 PATCH 的关联异常不再沿用旧 `403`。
- 所有新提交均不自动创建 AI Job，也不因提交动作固定评阅版本；师生统一从正式 AI request 主动申请。该产品能力受登录、RBAC 与资源归属保护，不受 AI_FEEDBACK_DEBUG_ENABLED 门禁影响。按保存的 classroomTaskId 校验提交/实例/班级关联及快照：学生须本人、Enrollment ACTIVE、班级/实例 ACTIVE；教师须所属班级 owner，可评阅已移出学生的既有作品。旧策略字段缺失或残留均不控制申请资格。合法请求复用既有 Job 的真实状态幂等返回 200，包括 FAILED/DEAD/SUCCEEDED；不重置次数或重新排队，无 retry/reset 入口。合法申请仍先返回 Job，完整输入限额拒绝在异步处理后从详情读取，不改变作品提交成功；无新增预检接口。
- ZIP 读取不进入同步 request：申请仍先检查权限并幂等返回真实 Job 状态。Processor 每次执行重读实例指定资料；不可用或资源超限在 Provider 前直接 DEAD，零模型请求、零伪反馈，分别返回 AI_CONTEXT_UNAVAILABLE / AI_CONTEXT_LIMIT_EXCEEDED 的安全中文摘要，明确作业已保存、未生成反馈并联系教师。完整 messages 超限仍为 INPUT_BUDGET_EXCEEDED。手动申请后的资料/预算失败不回滚作品，无自动换版本、重放或 retry/reset 产品入口。
- 提交详情在原有读取授权之后增加安全 aiReview，师生获得相同的失败、用量和覆盖事实，当前用户动作资格可不同；轻量列表不扩展摘要。已授权读取实际依赖的 Job 字段不合规时返回通用 `500`。AI 申请在固定评阅前校验已存在 Job 的状态。字段与 null/0 语义见 [DTO Submission](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)，页面不依赖 debug/ops。
- 已授权操作实际依赖的发布快照违反存储契约时，返回通用 `500`。课堂列表、详情、设置和生命周期回执以及作品详情使用发布时保存的教学内容。损坏快照不得导致设置、状态、提交内容或 AI 评阅锁先行写入。独立新增和修改教师反馈仍按作品、权限和版本合同处理。
- 公开教师创建反馈只接受 source=TEACHER，非 TEACHER 值返回 400，不写反馈或 AI Job。教师 POST、PATCH 携带 `type` 一律整笔返回 `400`，反馈读取和写入回执均不含该字段。内部 Processor 仍保存 AI 来源。所有来源的 INFO 均无问题标签，WARN、ERROR 可带具体标签或无标签。教师 POST 和 PATCH 先校验所提交的标签，非法标签整笔返回 `400`。创建 INFO 保存并返回 `tags: []`，不同合法标签不影响同一 INFO 的等价重试。
- 教师反馈 POST 成功返回 `201` 和完整反馈，新记录 `version=0`。同一作品、来源、严重级别和正文命中唯一键后，受理条件仍有效且作者、建议、评分提示及最终标签集合一致时，返回 `201` 和已有反馈的原 ID、实际版本及时间，编辑后的非零版本也适用。回查无匹配记录或无法确认等价时，返回 `409`「已有反馈与本次内容不同，请核对反馈列表后再继续。」
- 教师反馈 PATCH 须在 Body 提交编辑起点的反馈 `expectedVersion` 和至少一个可写字段。缺失或非法版本、额外字段均返回 `400`。仅传版本返回 `400 At least one feedback field is required`。权限和关联校验通过后，版本不匹配整笔返回 `409 RECORD_VERSION_CONFLICT`「记录版本不一致，请核对最新内容后再操作。」不同字段、相同目标值和改后复原均不能放行旧版本。
- PATCH 省略字段保留原值，显式指定 INFO 时先校验所传标签，再同次清空问题标签。改回 WARN 或 ERROR 不恢复旧标签。版本匹配且当前为 INFO 时，省略严重级别并提交清洗后非空的合法标签，整笔返回 `400`「当前反馈为 INFO，不能添加问题标签。」无专属 code。空数组或清洗后全空可清空标签。
- PATCH 成功返回 `200` 和完整反馈。实际修改返回本次写后内容及递增一次的版本，无净变化返回核验后的当前反馈，保留 `version` 和 `updatedAt`。编辑撞唯一键返回 `409`「该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。」该错误与 POST 重复创建冲突均无专属公开 code。
- 独立反馈 GET、组合 GET 的 `feedback` 及教师反馈写入回执均按记录返回教师反馈自身的 `version`。AI 反馈不含该字段。已授权操作依赖的反馈版本非法或实际修改会使版本溢出时，返回通用 `500`。
- 作品 PATCH 须提交编辑起点的 `expectedVersion`（作品）、`expectedClassroomTaskVersion`（课堂任务实例）及完整 `content`。缺失、非法或携带 `expectedRevision` 返回 `400`。仅学生本人可编辑，包括仍有资格的较早尝试，不重新编号或检查新尝试冷却。请求及详情字段见 [DTO Submission](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。
- 先核验权限、关联、发布快照及编辑资格。已进入评阅、已有任何 Feedback 或任意状态的 AI Job 时，返回 `409` 和进入评阅的提示，无专属公开 code。成员不再有效、班级或实例非 ACTIVE、已过截止且禁止迟交时返回 `403`。仍允许编辑但任一版本不匹配时返回 `409 RECORD_VERSION_CONFLICT`，即使目标内容相同也不能保存。
- 受理快照确定实例版本和课堂规则。教师随后修改设置、关闭或撤回不撤销已合法受理的编辑。跨截止边界须重新受理时仍核对原实例版本，教师延长截止后旧请求若仍有资格则返回版本冲突。实际保存时原子核验作品版本和评阅状态，其他编辑或评阅先成功时不得覆盖。
- 作品 PATCH 成功返回 `200` 和详情。无净变化时保持原版本和时间。内容改变时作品 `version` 和 `contentRevision` 各加一，回执给出本次写后作品及判定后续编辑资格所用的实例版本。已授权操作发现其依赖的作品字段异常时返回通用 `500`。
- 新增教师反馈与产品 AI request 均须用 `expectedRevision` 提交所见 `contentRevision`，无需作品或实例业务版本。先完成权限、关联和输入校验，AI request 还需校验实际依赖的发布快照，再正式受理评阅；已有 Job 也不能跳过本次版本和权限校验。内容已变时返回 `409 SUBMISSION_REVISION_CONFLICT`。首次固定评阅只推进作品 `version`，同内容继续评阅不重复推进。查看详情、反馈列表及轮询不固定作品，不回填、清理历史字段或改写时间戳。既有冻结及 Job/反馈/用量事实保留；符合既有执行条件的 Job 继续处理，不补建或重置。版本竞争、固定成功后关联写失败的续行与幂等由 [Service Card 08](./handoff-backend-service-map.md#service-card-08) 维护。教师反馈 PATCH 不接受 `expectedRevision`。
- 教师反馈更新要求有效课堂关联、所属班级 owner 管理权及已记录作者为当前教师。反馈不存在或不属于该作品时返回 `404`。非 TEACHER 来源返回 `403 Only teacher feedback can be updated`。合法作者不匹配返回 `403 Not allowed to update feedback`。已授权读取到缺失或非法的教师作者时，沿用通用 500。
- 新建 TEACHER 反馈由后端记录当前教师为作者。PATCH 保留原作者与创建时间。字段合同见 [DTO Feedback](./handoff-backend-dto-cheatsheet.md#feedback-dto--response-family)，内部协作见 [Service Card 08](./handoff-backend-service-map.md#service-card-08)。

## AI Feedback Debug / Ops（门禁接口）

门禁条件：

- 两个入口均先经过全局 `SessionAuthGuard`。调试队列 GET 在会话缺失或无效时先返回 `401`。
- 会话认证通过后，`AiFeedbackDebugEnabledGuard` 在 `AI_FEEDBACK_DEBUG_ENABLED !== 'true'` 时返回 `404`。开启时由 `RolesGuard` 要求 `teacher` 或 `admin`（`TEACHER_ROLES`），角色不足返回 `403`。产品手工 AI request 沿用其独立的授权条件。

| Method | Path                                                | 用途                                    |
| ------ | --------------------------------------------------- | --------------------------------------- |
| GET    | `/api/learning-tasks/ai-feedback/jobs`              | 查询 job 队列状态（含失败与重试视角）。 |
| POST   | `/api/learning-tasks/ai-feedback/jobs/process-once` | 手动执行一次处理批次（用于调试/运维）。 |

输入与诊断投影见 [DTO diagnostics](./handoff-backend-dto-cheatsheet.md#ai-feedback-diagnostics--request-family)，Job/批次处理内部职责见 [Service Card 10](./handoff-backend-service-map.md#service-card-10) 及后续处理卡片。

## Maintenance

- 以 endpoint 为单位维护 inventory、角色/归属、生命周期、错误、副作用和高层兼容行为；路径变化在此更新，不要求 DTO 重建一份 endpoint 清单。
- Notes 新增字段矩阵、Query 默认值、nested response 或安全字段列表时，归入 DTO 对应 family，并从本节链接；新增配对、比率分母、查询/排序或聚合步骤时，定位 Service Owner。
- 删除 Notes 前逐条确认公开事实已由正确 Owner 承接；既有跨文档入口锚点保持可达，不用压缩行数代替事实保全。
