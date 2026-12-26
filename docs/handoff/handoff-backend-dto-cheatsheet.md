# DTO / Public Data Contract Cheatsheet

## Scope / Owner

本文按领域与 DTO / response family 维护稳定公开数据合同，回答“输入和返回数据长什么样、如何校验与转换”。源码是最高事实源；只覆盖既有 handoff 依赖的合同，不追求穷举仓库全部内部类型。

- 本文拥有 Body / Query / Param、validation / transform / whitelist、enum、default / nullable / optional、nested shape、兼容字段及敏感字段省略。
- Method/runtime Path、鉴权、资源归属、状态流转、HTTP 错误和副作用见 [Backend API Map](./handoff-backend-api-map.md)；内部配对、聚合、查询、排序与性能策略见 [Service Map](./handoff-backend-service-map.md)。
- 前端消费与展示分别见 [Frontend API Map](./handoff-frontend-api-map.md) 和 [Route Map](./handoff-frontend-route-map.md)；验收规则见 [Testing Playbook](./handoff-backend-testing-playbook.md)。

## 更新规则（必须遵守）

- 公开数据变化时更新对应 DTO / response family，并核对 DTO、Controller 实际绑定与 response mapper；不恢复逐 endpoint 模板或重复 endpoint inventory。
- 无公开请求数据的入口不单独建卡；示例仅用于澄清 nested、nullable 或兼容合同。未列出的内部对象不得据此视为公开 response。
- 权限、生命周期、错误矩阵、副作用与内部计算步骤只链接其 Owner；删除旧字段说明前确认承接位置，不丢失唯一稳定 public contract。

## 阅读约定

- `?` 表示可省略；`T | null` 表示显式 null。TypeScript 中的 `Date` 经 HTTP JSON 序列化为日期字符串；不能把所有可省略字段假定为 null。
- 下文“分页校验”统一指可选 `page` 经 `Type(Number) + IsInt + Min(1)`、`limit` 经同样转换且范围 `1..100`；默认值按各 family 说明，不能把一个报表的默认值套给另一个。
- DTO 的 `IsOptional` 会跳过 undefined/null；正文单列有清空语义或使用 `ValidateIf` 的字段。未声明的 body 字段不能作为可写合同。
- 资源 Param 使用字符串 id；MongoId 格式约束由对应 DTO / Service 的 id 校验承担，不要求客户端发送 ObjectId 对象。`excludedTaskIds` 在课堂报表中指 `classroomTaskId`。
- `IsBooleanString` 的校验集合与最终布尔解析必须分开看：相关 DTO 接受 `true/false/1/0` 字符串，哪些值启用选项以各 family 说明为准。
- 整条记录的公共版本约定用 `version` 返回内部 `__v`，操作起点用 `expectedVersion`。关联任务模板、课堂任务实例的预期版本分别约定为 `expectedTaskVersion`、`expectedClassroomTaskVersion`；`expectedRevision` 仍指作品内容版本。具体接口是否要求版本以已接入的 DTO 与接口合同为准。
- [公共版本 DTO](../../backend/src/common/dto/expected-version.dto.ts) 要求 Body 的 `expectedVersion` 为非负安全整数 JSON 数字。DELETE Query 只接受单个规范十进制文本（`0` 或不带前导零的正整数），转换后同样校验安全整数范围。缺失或非法均返回 400。

## Auth

### 登录与 Password Reset 输入

来源：[LoginDto](../../backend/src/modules/auth/dto/login.dto.ts)、[ForgotPasswordDto](../../backend/src/modules/auth/dto/forgot-password.dto.ts)、[ResetPasswordDto](../../backend/src/modules/auth/dto/reset-password.dto.ts)。

| DTO | 必填字段与 validation / transform |
| --- | --- |
| `LoginDto` | `email: string` 用 `IsEmail`；`password: string` 用 `IsString`，保留原文，由共享密码规则校验。 |
| `ForgotPasswordDto` | `email: string`，trim + lowercase，再 `IsString + IsEmail`。 |
| `ResetPasswordDto` | `token: string`，trim 后 `IsString + MinLength(1)`；`newPassword: string` 用 `IsString`，规范化与长度由共享密码规则统一校验。不接受客户端业务版本。 |

### 密码与公开错误合同

- 新密码先 trim，规范化后至少 8 个 Unicode 码点，UTF-8 最多 72 字节；登录密码与 `currentPassword` 保留原文、不 trim，分别至少 6 个和 1 个 Unicode 码点，UTF-8 同样最多 72 字节。字符数量不使用 UTF-16 length，超字节输入不截断，也不进行旧超长密码兼容比较。
- DTO 负责字符串等结构校验，Service 与正式导入复用共享密码 helper；字符串密码策略拒绝返回 400 与 `PASSWORD_POLICY_VIOLATION`，非字符串、非法邮箱等结构校验仍为 400。
- 登录后的自助改密拒绝与当前密码相同的新密码。凭有效令牌重置时，密码校验仅执行新密码策略，允许再次使用符合策略的旧密码。
- 全局错误 JSON 的基础结构为 `{statusCode,timestamp,path,message}`；仅当 HTTP 状态与业务码的组合命中白名单时才公开 `code`。[API Courses](./handoff-backend-api-map.md#courses)、[Classrooms](./handoff-backend-api-map.md#classrooms) 与 [Classroom Tasks](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源) 约定的非空删除冲突（409）、禁止迟交（403）和提交冷却（429）保留对应 `code`。409 还可公开 `RECORD_VERSION_CONFLICT`、`PAGE_ACCOUNT_MISMATCH`、`SUBMISSION_REVISION_CONFLICT` 和 `TEACHER_FEEDBACK_TEXT_CONFLICT`。仅 409 `ENROLLMENT_REJOIN_REQUIRED` 可额外公开 `classroomId` 和 `enrollmentVersion`，合法 MongoId 与非负安全整数须同时有效才成组输出。其他冲突不返回这两个字段。指定冷却响应额外公开四项数值，完整形状与单位见 [Submission](#submission-request--response-family)。异常对象中的内部原因及其他扩展字段保持私有。4xx 保留现有中英文 message 原文及格式；所有 5xx 仅保留基础结构，message 统一为 `Internal server error`。
- 仅在确认合法的当前记录版本与预期版本不一致时返回 409 `RECORD_VERSION_CONFLICT`，message 为 `记录版本不一致，请核对最新内容后再操作。`。单凭条件写入未命中无法判定版本冲突。
- 认证 400 继续仅公开 `PASSWORD_POLICY_VIOLATION`、`RESET_TOKEN_INVALID` 两个 code；无效重置凭据的 message 为 `Reset token is invalid`。

### Auth public responses

来源：[AuthController](../../backend/src/modules/auth/controllers/auth.controller.ts)、[PasswordResetService](../../backend/src/modules/auth/services/password-reset.service.ts)。

- 登录返回用户投影 `{id,email,roles,status,createdAt}`；session token 不在 JSON 中返回。
- 忘记密码返回 `{message: "如果邮箱存在，我们将发送密码重置邮件。"}`；重置成功返回 `{message: "密码已重置，请使用新密码登录。"}`。
- 用户及 Password Reset 公开响应不返回密码、`passwordHash`、原始 token、`tokenHash`、`sessionId`、`credentialVersion`、`passwordResetRequestedAt` 或重置凭据内部字段；内部认证上下文不属于公开 response。
- 注销使用 `{ok:true}`。公开性、防枚举、冷却和会话行为仅见 [API Auth](./handoff-backend-api-map.md#auth)。

## Users

### Profile 与 ChangePassword

来源：[UpdateProfileDto](../../backend/src/modules/users/dto/update-profile.dto.ts)、[ChangePasswordDto](../../backend/src/modules/users/dto/change-password.dto.ts)、[UsersService](../../backend/src/modules/users/services/users.service.ts)。

| Family | 公开输入 |
| --- | --- |
| `UpdateProfileDto` | 必填 `expectedVersion`，JSON 数值，范围为 0 至 `Number.MAX_SAFE_INTEGER` 的整数。仅提交匹配版本可返回当前资料，`{}` 返回 400。可选 `name` 最长 100，`studentNo/employeeNo` 各最长 64。字符串保存前 trim，省略保留原值，显式 `null` 保存并返回 `null`。不接受 `version`、`__v`、目标用户 ID、`email/roles/status/passwordHash`、协调或凭据字段等白名单外输入。 |
| `ChangePasswordDto` | 必填字符串 `currentPassword/newPassword`；原文、trim、Unicode 码点及 UTF-8 字节校验统一见[密码与公开错误合同](#密码与公开错误合同)；不接受目标 `userId`、`sessionId`、`credentialVersion` 或客户端业务版本。 |

当前用户读取与资料更新共用公开投影 `{id,email,roles,status,name?,studentNo?,employeeNo?,createdAt,version}`。必需的 `version` 为整条 User 的业务版本号，不公开 `__v`、`coordinationSeq`、凭据代次或密码等内部字段。改密成功数据为 `{ok:true}`；会话副作用见 [API Users](./handoff-backend-api-map.md#users)。

登录、个人资料、课堂成员及提交者投影中的 `roles` 是非空、无重复的有序数组，元素精确为 `user`、`student`、`teacher` 或 `admin`。服务端返回已存顺序。关联用户不存在时沿用相应端点的用户缺失合同。

## Courses

### Course DTO / response family

来源：[CreateCourseDto](../../backend/src/modules/courses/dto/create-course.dto.ts)、[UpdateCourseDto](../../backend/src/modules/courses/dto/update-course.dto.ts)、[QueryCourseDto](../../backend/src/modules/courses/dto/query-course.dto.ts)、[CourseResponseDto](../../backend/src/modules/courses/dto/course-response.dto.ts)。

| DTO | 字段合同 |
| --- | --- |
| `CreateCourseDto` | 必填含非空白内容的字符串 `code/name/term`；可选 `courseLabel`，trim，空白转 undefined，`IsIn(TASK_COURSE_LABELS)`。 |
| `UpdateCourseDto` | 必填 `expectedVersion`（[ExpectedVersionDto](../../backend/src/common/dto/expected-version.dto.ts)）。`code/name/term` 允许省略并保留原值，提供时须为含非空白内容的字符串；`status: ACTIVE \| ARCHIVED` 允许省略并保留原状态，仅 undefined 跳过，显式 null 或非法枚举返回 400；`courseLabel` 共用分类白名单，省略保留原值，显式 null、空串或纯空白表示清空。 |
| `QueryCourseDto` | 可选字符串 `term`、枚举 `status: ACTIVE \| ARCHIVED`，以及分页校验。 |

`code/name/term` 在 POST 中不得缺失；POST/PATCH 显式 null、非字符串、空串或纯空白均在 DTO 校验阶段返回 400，PATCH 仅省略时跳过。非空白判断不转换合法文本：`code` 沿用 Schema trim，`name/term` 保留原文。

课程和班级创建不传新记录版本。两者的 PATCH 和专用 POST archive 都要求 Body `expectedVersion` 为非负安全整数，专用归档仅接收该字段。DELETE 通过完整 `ExpectedVersionQueryDto` 接收 Query `expectedVersion`，只允许单个规范十进制值。成功返回 `{ok:true,id,version}`，包含被删除记录的规范化 ID 和原版本。

`CourseResponseDto` 返回 `{id,version,code,name,term,courseLabel?,status,createdBy,createdAt,updatedAt}`。`version` 为必填数字，初始为 0。`status` 为持久化的 `ACTIVE | ARCHIVED`，新建写入 `ACTIVE`。完整课程、总览和选择了分类的班级摘要将持久化缺省映射为省略，提供该字段时要求标量 BSON string 精确命中 `TASK_COURSE_LABELS`，包含“未分类”。PATCH 清空输入沿用现有规则，落库使用 `$unset`。课程状态及归档期间编辑边界见 [API Courses](./handoff-backend-api-map.md#courses)；总览数据见[课程总览](#课程总览)。

## Classrooms

### Classroom 与正式成员 family

来源：[CreateClassroomDto](../../backend/src/modules/classrooms/dto/create-classroom.dto.ts)、[UpdateClassroomDto](../../backend/src/modules/classrooms/dto/update-classroom.dto.ts)、[JoinClassroomDto](../../backend/src/modules/classrooms/dto/join-classroom.dto.ts)、[QueryClassroomDto](../../backend/src/modules/classrooms/dto/query-classroom.dto.ts)、[ClassroomResponseDto](../../backend/src/modules/classrooms/dto/classroom-response.dto.ts)。

- 创建必填 `courseId`（`IsMongoId`）及含非空白内容的字符串 `name`，不要求课程版本。`UpdateClassroomDto` 必填 `expectedVersion`，可省略 `name/status` 并保留原值，仅 undefined 跳过校验。POST/PATCH 的 `name` 显式 null、非字符串、空串或纯空白均返回 400，POST 缺失 name 同样拒绝；合法 name 保留原文。更新 `status` 仅接受 `ACTIVE | ARCHIVED`，显式 null 或非法枚举返回 400。
- `JoinClassroomDto` 接收 `{joinCode}` 或 `{joinCode,classroomId,expectedVersion}`。加入码为字符串，后两项必须成对提供，分别为 MongoId 和成员关系版本。移出 Body 使用 `ExpectedVersionDto`，仅接收 `{expectedVersion}`。两处版本均为非负安全整数，显式 null、数字字符串及未声明字段均拒绝。
- `QueryClassroomDto`：可选 MongoId `courseId`、枚举 `status: ACTIVE | ARCHIVED` 与分页校验。
- `ClassroomResponseDto` 返回 `{id,version,courseId,course?,name,teacherId,joinCode,status,createdAt,updatedAt}`，不输出 `studentIds`、`__v` 或 `coordinationSeq`。`version` 是必填的班级业务版本号，初始为 0。`status` 为持久化的 `ACTIVE | ARCHIVED`，新建写入 `ACTIVE`。只读 `course` 是 `{id,code?,name?,term?,courseLabel?,status}`。关联缺失时省略 `course`，保留 `courseId`。省略状态的精简投影沿用各自 DTO。成员权威边界见 [API Classrooms](./handoff-backend-api-map.md#classrooms)。
- `ClassroomMembershipResponseDto` 仅用于入班与移出，保留完整班级字段并追加 `enrollment: {userId,status,version}`。根 `id/version` 属于班级，嵌套字段为对应学生的 ID、关系状态（入班 ACTIVE、移出 REMOVED）和实际关系版本。
- [QueryClassroomStudentsDto](../../backend/src/modules/classrooms/dto/query-classroom-students.dto.ts)：分页校验，默认 `page=1,limit=20`；`includeRemoved?` 用 `IsBooleanString`，默认 false，`1/true` 启用。返回 `{items,total,page,limit}`，成员 item 为 `{id,email,roles,status,name,studentNo,employeeNo,joinedAt,enrollmentVersion}`。`id` 是学生 User ID，`status` 和必填数字 `enrollmentVersion` 来自同一条 Enrollment，不返回 `passwordHash`。成员状态筛选及默认排序见 API / [Service Card 04](./handoff-backend-service-map.md#service-card-04)。

### Teacher / Student Dashboard response family

来源：[TeacherClassroomDashboardService](../../backend/src/modules/classrooms/services/teacher-classroom-dashboard.service.ts)、[StudentLearningDashboardService](../../backend/src/modules/classrooms/services/student-learning-dashboard.service.ts)。

| 输入 | 公开解析 |
| --- | --- |
| 教师看板 `includeClosedTasks` | Controller 单独绑定；仅查询文本 `"true"` 启用，省略或其他值均关闭，无独立 Query DTO。 |
| [QueryStudentDashboardDto](../../backend/src/modules/classrooms/dto/query-student-dashboard.dto.ts) | 继承 `QueryClassroomDto`；`includeHistorical?` 仅将查询文本 `"true"` 转为 true，其余现有值转为 false，再执行 `IsBoolean`。省略时控制器按关闭处理。 |

教师看板返回 `{classroom,summary,archiveSuggestion,tasks}`：

- `classroom`：`{id,name,courseId,status,joinCode}`。
- `summary`：`{studentsCount,publishedTasksCount,lateSubmissionsTotal,lateStudentsTotal}`。
- `tasks[]`：`{classroomTaskId,classroomTaskStatus,taskId,taskPublisher,taskTemplateStatus,title,knowledgeModule,publishedAt,dueAt,submissionsCount,distinctStudentsSubmitted,lateSubmissionsCount,lateDistinctStudentsCount,aiFeedback,topTags}`。
- `taskTemplateStatus` 为 `DRAFT | PUBLISHED | ARCHIVED | null`；`taskPublisher` 仅投影 `{id,name?}`，缺少发布者关联 ID 时为 null，有 ID 但缺少用户或姓名时返回 `{id}`；`dueAt` 可为 null。`aiFeedback` 包含 `pending/running/succeeded/failed/dead/notRequested` 数量；`topTags` 是 `{tag,count}[]`。
- `archiveSuggestion`：`{suggested:boolean,reason,message,lastSubmissionAt,latestActiveTaskDueAt,inactiveDays}`；后五项均可为 null。`reason` 枚举为 `NO_ACTIVE_TASKS | NO_RECENT_SUBMISSIONS | NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS`。现行建议触发时返回 `NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS`，未触发时返回 null。时间为字符串，`inactiveDays` 为 number。判定过程见 [Service Card 05](./handoff-backend-service-map.md#service-card-05)。

学生看板返回 `{items,total,page,limit}`；`items[]` 为 `{classroom,tasks}`，`total` 是最终班级分组数。

- `classroom`：`{id,name,courseId,status,teacher,course}`。`teacher={id,name,employeeNo}`；`course={id,name,term,code}`。关联记录缺失仍保留 id，文本缺失或空白为 null。
- 教师摘要无 email；课程摘要无 `courseLabel/createdBy/status/createdAt/updatedAt`；均不返回完整关联对象。
- `tasks[]`：`{classroomTaskId,taskId,title,publishedAt,dueAt,studentVisibilityStatus,isHistorical,myLatestSubmission,mySubmissionsCount,completionStatus}`。`publishedAt` 必返 ISO 日期时间字符串，`dueAt` 为 ISO 日期时间字符串或 null。`myLatestSubmission` 有提交时为 `{submissionId,attemptNo,createdAt,aiFeedbackStatus}`，其中 `createdAt` 为 ISO 日期时间字符串。无提交时整个 `myLatestSubmission` 为 null，`mySubmissionsCount` 为 0。
- `studentVisibilityStatus: CURRENT | RECENTLY_EXPIRED | HISTORICAL`，稳定必返；`isHistorical` 是相应布尔标志。时间窗口与访问过滤见 [API Classrooms](./handoff-backend-api-map.md#classrooms)。

### Student completion / participation public state

看板与 my-task-detail 共用 [TaskCompletionStatus](../../backend/src/modules/classrooms/services/student-task-completion-status.ts)，稳定必返，不等同于 AI job 状态：

| 字段 | 值域 / 空值合同 |
| --- | --- |
| `status` | `NOT_SUBMITTED \| NO_FEEDBACK \| QUALIFIED \| QUALIFIED_WITH_WARNINGS \| UNQUALIFIED`；分别表示未提交、无可用评价、合格、带警告合格、不合格。 |
| `severity` | `INFO \| WARN \| ERROR \| null`；有评价的三个结果分别对应 INFO / WARN / ERROR。 |
| `source` | `TEACHER \| AI \| null`；表示完成态所采用的评价来源。 |
| `latestSubmissionId` | `string \| null`，关联当前课堂任务内最新提交。 |
| `teacherFeedbackCount / aiFeedbackCount` | number，默认 0；与各来源最严重程度 `teacherWorstSeverity / aiWorstSeverity`（`INFO \| WARN \| ERROR \| null`）同时返回。 |

未提交时 `status=NOT_SUBMITTED`，id/source/severity/两类 worst severity 均为 null、数量均为 0；已提交但无可用评价时 `status=NO_FEEDBACK`，保留提交 id，source/severity 为 null。来源优先与完成态推导仅见 [Service Card 08D](./handoff-backend-service-map.md#service-card-08dfeature-my-task-detail-z3)。

my-task-detail 另稳定返回 `participationStatus={readOnly,canSubmit,canRequestAiFeedback,reason,message}`：

| `reason` | `readOnly` | `canSubmit / canRequestAiFeedback` | `message` |
| --- | --- | --- | --- |
| `ACTIVE` | false | 均 true | null |
| `CLASSROOM_NOT_ACTIVE` | true | false / false | 班级已归档或不可参与，仅可查看历史提交与反馈。 |
| `CLASSROOM_TASK_NOT_ACTIVE` | true | false / false | 课堂任务已关闭或不可参与，仅可查看历史提交与反馈。 |

班级与实例均为 ACTIVE 时，canSubmit/canRequestAiFeedback 均为 true。旧策略字段缺失或残留均不影响投影。这些值是展示信号；动作授权边界、原因优先级和模板兼容行为见 [API Classroom Tasks](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)。

## Classroom Tasks（Classrooms 子资源）

### ClassroomTask DTO / response family

来源：[CreateClassroomTaskDto](../../backend/src/modules/classrooms/classroom-tasks/dto/create-classroom-task.dto.ts)、[UpdateClassroomTaskDto](../../backend/src/modules/classrooms/classroom-tasks/dto/update-classroom-task.dto.ts)、[UpdateClassroomTaskStatusDto](../../backend/src/modules/classrooms/classroom-tasks/dto/update-classroom-task-status.dto.ts)、[ClassroomTaskResponseDto](../../backend/src/modules/classrooms/classroom-tasks/dto/classroom-task-response.dto.ts)。

| DTO | 字段合同 |
| --- | --- |
| `CreateClassroomTaskDto` | 必填 `taskId`（MongoId）和 `expectedTaskVersion`，后者取所选 Task 或发布候选项的 `version`。不传班级或新实例版本。省略 `dueAt` 表示无截止。接受无符号四位年 `YYYY`、`YYYY-MM`、`YYYY-MM-DD`，以及能忠实解析的日期时间（Z、明确偏移或按现有本地时区解释）。无效日历日期、年内日序、周日期、带符号四位年及会被宽松解析为其他时刻的写法返回 400。可选 `settings` 为对象，仅接受 `allowLate?`（Boolean），数组返回 400。省略 settings 或传 {} 时 allowLate 默认 true，显式 false 保留。`settings.maxAttempts` 与 `settings.aiFeedbackMode` 已退役，夹带任何值（包括 null）均由严格白名单返回 400。不保存默认策略或替代字段。发布请求不能指定 taskSnapshot。 |
| `UpdateClassroomTaskDto` | 必填实例 `expectedVersion`，另须在 `dueAt` 和 `allowLate` 中至少提交一个扁平字段。省略 `dueAt` 保留原值，null 或空白字符串清空，其他值沿用发布的日期校验。`allowLate` 接受 Boolean，null 不合法。空 PATCH 或只有版本均返回 400。不接受 `taskId/classroomId/publishedAt/createdBy/status/taskSnapshot/aiFeedbackMode/maxAttempts` 或 nested `settings`。退役的 maxAttempts 包括 null 均返回 400，与合法字段混用也整单拒绝。 |
| `UpdateClassroomTaskStatusDto` | 必填实例 `expectedVersion` 和 `status`，`IsIn` 值域 `ACTIVE \| CLOSED \| RECALLED`。允许值不等同于允许状态转换，见 API Owner。 |
| `ExpectedVersionQueryDto` | 删除通过完整 Query 接收实例 `expectedVersion`，仅允许单个规范十进制文本。仅在 Body 提供无效。成功返回 `{ok:true,id,version}`，其中 ID 和版本来自删除前的实例。 |
| [QueryClassroomTaskDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-classroom-task.dto.ts) | 分页校验；可选 `status` 使用 `TaskStatus`（`DRAFT \| PUBLISHED \| ARCHIVED`），不要误当为实例状态筛选枚举。 |

发布和两种 PATCH 的 Body 版本均为非负安全整数 JSON 数字。更新的扁平 `allowLate` 在返回数据中位于 `settings`。请求示例按前次成功回执的实例版本衔接。

- 发布 `POST`，模板版本为 5，返回实例版本 0。`{"taskId":"64a000000000000000000001","expectedTaskVersion":5,"dueAt":"2030-06-30"}`
- 清空截止时间 `PATCH`，返回实例版本 1。`{"expectedVersion":0,"dueAt":null}`
- 关闭 `PATCH …/status`，返回实例版本 2。`{"expectedVersion":1,"status":"CLOSED"}`
- 删除空实例 `DELETE …/:classroomTaskId?expectedVersion=2`，返回 `{"ok":true,"id":"64b000000000000000000002","version":2}`。

完整课堂实例的成功 HTTP 回包为 `{id,version,classroomId,taskId,status,publishedAt,dueAt?,settings,createdBy,createdAt,updatedAt,taskPublisher,task}`。`ClassroomTaskResponseDto.version` 必返，来自 `ClassroomTask.__v`，新实例为 0。DTO 将 `settings` 静态声明为可选，实际回包始终提供该对象。

- HTTP `publishedAt` 为日期字符串。完整实例和学生任务详情在无截止时省略 `dueAt`。看板及导出中约定的无截止 `null` 由持久化缺省得到。存储的 `publishedAt` 与已提供的 `dueAt` 均为 JavaScript 可表示的标量 BSON Date，设置 PATCH 清空以 `$unset` 移除截止字段。

- 普通列表、详情和 my-task-detail 的实例状态来自持久化的 `ACTIVE | CLOSED | RECALLED`。新发布写入 `ACTIVE`。
- 完整实例成功回包中的 `taskPublisher` 仅投影 `{id,name?}`。没有可用姓名时仍返回模板发布者的 `{id}`。`ClassroomTaskResponseDto` 的可选和 nullable 声明比实际回包更宽。
- `task={title,description,knowledgeModule,courseLabel?,difficulty?,rubric?,status}`。教学字段来自发布快照，`status` 仍为当前模板资产状态。嵌套教学内容不含模板版本或内部资料引用。
- 持久化 `settings` 可缺省，存在时须为 BSON 对象。`allowLate` 可缺省，存在时须为 BSON 布尔。完整课堂实例和学生任务详情的公开 `settings` 仅白名单投影 `allowLate`。缺少公开 `allowLate` 时返回 `settings: {}`，显式 `false` 原值保留。合法省略时按允许迟交处理，发布省略时默认写入 `true`，教师设置更新使用扁平布尔参数。GET 不回填、不清理、不更新时间戳。
- 发布候选的 Query / response 与 Task 模板 family 共用，见[发布候选模板](#发布候选模板)。

### Submission request / response family

来源：[CreateSubmissionDto](../../backend/src/modules/learning-tasks/dto/create-submission.dto.ts)、[UpdateSubmissionDto](../../backend/src/modules/learning-tasks/dto/update-submission.dto.ts)、[SubmissionResponseDto](../../backend/src/modules/learning-tasks/dto/submission-response.dto.ts)、[SubmissionDetailResponseDto](../../backend/src/modules/learning-tasks/dto/submission-detail-response.dto.ts)、[ClassroomTasksService](../../backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts)。

- `CreateSubmissionDto` 必填 `expectedClassroomTaskVersion` 和 `content`。首提和后续尝试均使用操作起点的实例 `version`，优先取 `my-task-detail.classroomTask.version`。不接受 `expectedVersion`、`expectedRevision`、`expectedTaskVersion` 或内部字段。
- `UpdateSubmissionDto` 必填 `expectedVersion`、`expectedClassroomTaskVersion` 和完整 `content`。分别提交编辑起点详情的 `version` 和 `classroomTaskVersion`。单用或同时携带 `expectedRevision` 均返回 400。拒绝归属、时间、attempt、评阅状态、meta 及其他系统字段。PATCH 成功返回 `SubmissionDetailResponseDto`。
- 以上请求版本只接受非负安全整数 JSON 数字，允许 0。缺失、null、字符串、布尔值、对象、数组、负数、小数及超出安全整数范围均返回 400。
- 创建和完整替换均须提供非 null 对象 `content={codeText:string,language:string,submissionNote?:string}` 并校验嵌套字段。仅创建时可选 `meta={aiUsageDeclaration?:string}`，父字段或声明显式为 null、父字段为数组均返回 400；声明允许空串并保留原文。创建与修改共用的 codeText/language 使用 `IsString + IsNotEmpty`，必须为非空字符串，空字符串 "" 在 DTO 阶段返回 400；保留原文、不 trim，不改变纯空白字符串的既有口径，language 无枚举白名单。submissionNote 可省略/空字符串，null、非字符串或超过 20,000 Unicode 码点返回 400；通过 ValidateIf 跳过 undefined、IsString 与 Unicode Matches 校验，保留原文/换行/缩进，省略时完整 content 响应统一为 ""。限制是产品字段长度，不是模型 Token 预算。多源码保持 `===== FILE: 相对路径 =====` 文本约定，仍要求源码，不提供纯文字提交类型。请求不接受客户端指定 submission 归属或 attemptNo。
- 课堂提交成功、模板下学生本人列表及教师分页列表的 `SubmissionResponseDto` 包含 `{id,version,taskId,classroomTaskId,studentId,attemptNo,contentRevision,lastEditedAt,lastEditIsLate,reviewStartedAt,editing,content,meta?,status,aiFeedbackStatus,submittedAt,isLate,lateBySeconds,createdAt,updatedAt}`；`content={codeText,language,submissionNote}`，submissionNote 始终为字符串；meta 只白名单投影 aiUsageDeclaration。`submittedAt` 来自已保存的有效 BSON Date，响应使用 ISO 字符串。`isLate` 是布尔标量，`lateBySeconds` 是非负安全整数。`isLate=false` 时秒数为 0，`true` 时允许为 0，表示迟交不足一秒。
- 独立详情 GET 和编辑回执的 `SubmissionDetailResponseDto` 包含 `{id,version,classroomTaskVersion,taskId,classroomTaskId,studentId,studentName,taskTitle,language,content,meta?,submittedAt,attemptNo,contentRevision,lastEditedAt,lastEditIsLate,reviewStartedAt,editing,isLate,lateBySeconds,aiFeedbackStatus,aiReview}`。`submittedAt/isLate/lateBySeconds` 为必需的首次提交事实，`studentName` 可为 null，`attemptNo` 为保存的正安全整数。`content={language:string,codeText:string,submissionNote:string}`，源码和语言为原样保存的非空字符串，顶层与嵌套 `language` 为同一持久值。`taskTitle` 为实例发布时保存的标题。meta 仅返回已有 aiUsageDeclaration，不暴露任意内部字段、不从说明派生声明。
- [SubmissionWithFeedbackResponseDto](../../backend/src/modules/learning-tasks/dto/submission-with-feedback-response.dto.ts) 的 `detail` 为 `SubmissionDetailResponseDto`，版本字段只在 `detail` 内，`feedback` 为按 `createdAt` 升序的 [FeedbackResponseDto](#feedback-dto--response-family) 数组，保留独立反馈 GET 的字段省略规则与空数组。
- `SubmissionResponseDto` 和 `SubmissionDetailResponseDto` 的 `classroomTaskId` 均为必需的 `string`，来自已验证的保存值，不输出 undefined/null 或从请求参数补造。`SubmissionWithFeedbackResponseDto` 仅通过 `detail.classroomTaskId` 承载该字段。关联异常不再作为正常详情返回，列表排除无关联及非法类型记录。权限与关联错误语义见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。
- `version` 取作品自身 `Submission.__v`，`classroomTaskVersion` 取详情判定编辑资格所用的关联 `ClassroomTask.__v`。后者仅在作品详情中返回，不从模板、提交时的实例版本或 URL 推算。课堂摘要和历史尝试预览不增加版本字段。
- 两种作品响应共有 `contentRevision:number`、`lastEditedAt:Date|null`、`lastEditIsLate:boolean|null`、`reviewStartedAt:Date|null` 和 `editing={canEdit:boolean,reason:string|null,message:string|null}`。版本均为非负安全整数。`contentRevision` 只随内容变化，供评阅、内容形成时间及学习分析使用。历史作品的业务版本与内容版本可不相等，分别读取，不相互推算。
- 例如按 `(version, contentRevision)` 记，创建 `(0, 0)` 且修改时间、修改迟交标记和评阅时间均为 null。连续两次实际编辑依次为 `(1, 1)`、`(2, 2)`，无净变化时不变。首次正式评阅后为 `(3, 2)`，同内容继续评阅仍为 `(3, 2)`，保留首次评阅时间与作品 `updatedAt`。
- `editing.reason`：可编辑时 null；稳定阻断值为 `INVALID_STATE | REVIEW_STARTED | NOT_OWNER | CLASSROOM_TASK_UNAVAILABLE | TASK_MISMATCH | ENROLLMENT_INACTIVE | CLASSROOM_UNAVAILABLE | CLASSROOM_ARCHIVED | CLASSROOM_TASK_CLOSED | DEADLINE_PASSED | UNAVAILABLE`。客户端仅在作品与实例版本有效且明确 `canEdit=true` 时开入口，资格不等同于 AI 申请资格。
- `submittedAt/isLate/lateBySeconds` 始终保留首次提交事实，`createdAt` 保留记录创建时刻；`lastEditedAt/lastEditIsLate` 仅由实际内容保存成对更新，按受理时的 dueAt/allowLate 判定。`updatedAt` 不是内容修改时间；`reviewStartedAt` 表示正式受理评阅，之后不自动清除，不表示 Feedback/Job 已创建。
- 学生新建或编辑的业务版本冲突返回 `409 RECORD_VERSION_CONFLICT`。教师创建反馈及师生申请 AI 的内容版本冲突返回 `409 SUBMISSION_REVISION_CONFLICT`。评阅状态和反馈幂等冲突返回 `409` 及各自公开消息。客户端读取权威详情核对原因。拒绝和恢复流程见 Service Owner。
- `aiFeedbackStatus` 值域 `NOT_REQUESTED | PENDING | RUNNING | SUCCEEDED | FAILED | DEAD`，无 job 显式返回 `NOT_REQUESTED`。首提与后续 attempt 在尚无手工 request 或其它既有评阅事实时均为 NOT_REQUESTED，不因提交自动进入评阅。
- 详情新增 `aiReview={provider,canRequest,requestBlockReason,failure,retryScheduled,nextRetryAt,inputCoverage,usage}`：
  - provider 为 `bailian | stub | null`；canRequest 仅表示当前用户符合 A1 申请资格且尚无 Job，允许时 requestBlockReason=null，否则为安全中文原因。授权及 POST 幂等合同见 API Owner。
  - failure 为 null 或 `{code,message}`；code 白名单为 `AI_CONTEXT_UNAVAILABLE | AI_CONTEXT_LIMIT_EXCEEDED | INPUT_BUDGET_EXCEEDED | OUTPUT_LIMIT_REACHED | PROVIDER_CONFIGURATION | RATE_LIMITED | UPSTREAM_UNAVAILABLE | INVALID_RESPONSE | TASK_INELIGIBLE | LEGACY_JOB_UNSUPPORTED | INTERNAL_ERROR`。message 为服务端安全中文，不返回 lastError、堆栈、上游原文或连接信息。输入超限文案为“作业已保存，完整内容超过 AI 输入限额，本次未生成 AI 反馈。”；次数耗尽保留最后原因。
  - retryScheduled 仅新版 FAILED、尚有次数、有 notBefore 且当前 Worker 启用时为 true，nextRetryAt 此时为 ISO 时间，其余 false/null；计划不保证已开始或成功。
  - inputCoverage 为 `FULL | NOT_SENT | UNKNOWN`。FULL 仅本版 Bailian 成功，表示完整材料进入请求，不认证运行或掌握；确定无真实请求及 stub 为 NOT_SENT；旧结果及已预留但覆盖无法确认的未成功结果为 UNKNOWN。
  - usage 为 `{reservedRequests,reportedRequests,unreportedRequests,promptTokens,inputTextTokens,cachedInputTokens,uncachedInputTokens,completionTokens,outputTextTokens,reasoningTokens,answerTokens,totalTokens}`，12 个字段均必有，类型为 number|null。reservedRequests 是持久化预留数，不是准确送达数；reportedRequests 是获得合法主 usage 的记录数，缺少可选细分仍计入实报；unreportedRequests 为两者之差，表示缺少合法主 usage 的预留数，不等同于失败请求数、未送达数或缺少思考明细的请求数。
  - 四项实报细分对应供应商 `usage.prompt_tokens_details.text_tokens` → inputTextTokens、`prompt_tokens_details.cached_tokens` → cachedInputTokens、`completion_tokens_details.text_tokens` → outputTextTokens、`completion_tokens_details.reasoning_tokens` → reasoningTokens。明细分别要求非负安全整数，0 有效；前两项不得超过 promptTokens，后两项不得超过 completionTokens。缺失、null、类型错误、负数、小数、非有限数、超安全整数或超过所属总量，仅使对应项为 null，不丢弃合法主 usage 或其他合法明细；主三项沿用原校验，主 usage 无效仍整体为 null。
  - answerTokens 为逐请求 `outputTextTokens - reasoningTokens`，只在两项明确合法且前者不小于后者时可得；缺少 text_tokens 不以 completionTokens 替代，负差不归零、不取绝对值。它表示模型原始最终回答的非思考文本用量，包含返回 JSON 结构等内容，不是页面反馈文字单独消耗的 Token；反馈解析失败也可能已产生该用量。uncachedInputTokens 为逐请求 `promptTokens - cachedInputTokens`；这两项仅在后端摘要派生，不持久化。
  - 汇总范围是同一 Job 的全部预留请求，包含失败尝试。主三项仍要求全部请求已报告才返回合计，否则三个合计均 null。四项实报细分各自独立判断：全部请求对应字段均有效、已知才求和，任一未知仅使该项合计为 null。answerTokens、uncachedInputTokens 必须先逐请求校验并计算再求和，任一请求缺依据或关系非法，对应合计为 null，不对跨请求汇总值直接相减；新增合计超安全整数范围也为 null。
  - completionTokens 已包含思考，totalTokens 仍为输入加输出，不再叠加 reasoningTokens；outputTextTokens 是包含思考的文本输出分类。文本与缓存属于不同分类，不能将所有展示条目相加。
  - 无 Job 或 v1 账本零预留时，所有用量字段均为 `0`。历史终态以显式 `budgetVersion:null` 和 `requests:null` 表示未知账本，公开的 12 项用量均为 `null`，`inputCoverage=UNKNOWN`。v1 的每项预留都显式存储 `usage:null` 或含主三项与四项细分的规范对象。显式未知细分只影响依赖它的指标。摘要所读取的账本或用量缺失、形状非法时走通用异常。
  - 只暴露摘要，不含执行记录、prompt、源码副本、原始响应、密钥或请求头；客户端不可写预算版本、用量、覆盖、次数和失败来源。轻量列表不含 aiReview.
- `QueryClassroomTaskSubmissionsDto` 只有分页校验，默认 `page=1,limit=20`；返回 `{items,total,page,limit}`。item 为 `{id,taskId,classroomTaskId,student,attemptNo,submittedAt,isLate,lateBySeconds,status,aiFeedbackStatus,feedbackCount}`。
- 列表 `student={id,email,roles,status,name,studentNo,employeeNo}`，后三项文本可为 null。`attemptNo` 是该学生在当前 classroomTaskId 下实际保存的正安全整数，从 1 开始分配，允许存量编号有间隔。
- 列表 `feedbackCount` 为该 submission 的全来源 Feedback 总条数，没有反馈时为 0；它不是 AI-only 的 `feedbackSummary.totalItems`。
- 详情允许公开 `content.codeText`；课堂任务提交列表不返回 codeText；以上投影均不返回 passwordHash。
- 指定提交冷却错误除基础错误字段及公开 code 外，携带 `cooldownMs/cooldownSeconds/retryAfterMs/retryAfterSeconds` 四个正整数。cooldownMs 是完整冷却窗口毫秒数，retryAfterMs 是当前剩余等待毫秒数，满足 `0 < retryAfterMs <= cooldownMs`；两项秒数分别为对应毫秒数除以 1000 后向上取整。保留既有中文 message 原文及格式，不因较早请求读到较晚提交而给出超过完整窗口的重试时间；触发条件、HTTP 状态与业务码见 [API Classroom Tasks](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)。

### My-task-detail / AI feedback summary family

[QueryMyTaskDetailDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-my-task-detail.dto.ts)：可选 `includeFeedbackItems` 用 `IsBooleanString`，默认 false，仅 `"true"` 启用；`feedbackLimit?` 经 Type(Number)，整数 `1..20`，默认 5。

顶层返回 `{classroom,classroomTask,task,me,submissions,latest,completionStatus,participationStatus}`：

- `classroom={id,name,courseId,status}`；`classroomTask={id,version,classroomId,taskId,status,publishedAt,dueAt?,settings}`（`version` 为实例自身版本，`settings` 必返，沿用[完整实例的公开投影](#classroomtask-dto--response-family)）；`task={id,title,description,knowledgeModule,courseLabel?,difficulty?,rubric?,status}`；`me={studentId}`。
- `submissions[]`：`{id,attemptNo,createdAt,aiFeedbackStatus,feedbackSummary,feedbackItems?}`。
- `latest`：`{submissionId,attemptNo,aiFeedbackStatus,feedbackSummary,feedbackItems?} | null`；未提交时为 null。
- `feedbackSummary={totalItems,topTags,severityBreakdown}`，只统计 AI 反馈；`topTags` 为 `{tag,count}[]`；`severityBreakdown={INFO,WARN,ERROR}`。空摘要为总量 0、tags 空数组、三类严重程度计数 0。
- `feedbackItems?` 仅开启预览时返回，最新与历史作品均仅展示 AI 反馈，元素 `{source,severity,message,suggestion?,tags?}`，空时为 `[]`；预览上限不改变完成态。公开完成态见[学生状态 family](#student-completion--participation-public-state)。

## Query DTO / Public Response（读取接口）

本节按报表 / Analytics family 组织，保留既有章节锚点供 Service Map 定位。窗口合法值以各 Query DTO 为准；支持 `all` 的报表中，它表示当前资源口径下无时间下界，不是固定 90/180 天。前端主选项见 Route Map，不与后端兼容集合混用。

### 课程总览

来源：[QueryCourseOverviewDto](../../backend/src/modules/courses/dto/query-course-overview.dto.ts)、[CourseOverviewService](../../backend/src/modules/courses/services/course-overview.service.ts)。

- `window?: all | 1h | 24h | 7d`，`IsIn`，默认 all；`1h/24h/7d` 兼容可用。
- `sort?: studentsCount | submissionRate | overallSubmissionCoverage | aiSuccessRate | pendingJobs | failedJobs`，默认 aiSuccessRate；`order?: asc | desc`，默认 desc。
- 分页校验，默认 `page=1,limit=20`。
- 各班的学生数、提交人数、触达率、任务完成度和迟交统计均按该班当前 `role=STUDENT`、`status=ACTIVE` 的 Enrollment 计算。迟交人数按学生去重，迟交次数按实际迟交提交数计算。
- item 的 `submissionRate` 保持“至少提交过一次的学生覆盖率”：`distinctStudentsSubmitted / studentsCount`，零分母为 0。
- `overallSubmissionCoverage` 是全部已发布课堂任务整体提交覆盖度：`sum(distinctStudentsSubmitted per classroomTask) / (studentsCount * publishedClassroomTasks)`，零分母为 0；不能与 submissionRate 互换。
- `ai.aiSuccessRate` 在 `jobsTotal=0` 时为 null，否则为 `succeededJobs / jobsTotal`。上述是公开字段定义；查询与聚合实现仅见 [Service Card 08C](./handoff-backend-service-map.md#service-card-08c)。

### Learning trajectory

来源：[QueryLearningTrajectoryDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-learning-trajectory.dto.ts)、[ClassroomTasksService](../../backend/src/modules/classrooms/classroom-tasks/services/classroom-tasks.service.ts)。

- `window?: all | 7d | 24h | 30d`，默认 all，24h/30d 为兼容窗口；分页校验，默认 `page=1,limit=20`。
- `sort?: latestAttemptAt | attemptsCount | errorRate | notSubmitted`，默认 latestAttemptAt；`order?: asc | desc`，默认 desc。
- `includeAttempts? / includeTagDetails?` 用 IsBooleanString，均默认 true；显式传值时仅 `"true"` 启用，`"1"` 虽通过布尔字符串校验但不会启用。
- 返回 `{classroomId,classroomTaskId,window,generatedAt,page,limit,total,items}`。
- item：`{studentId,studentName,student,attemptsCount,latestAttemptAt,latestAiFeedbackStatus,trend,attempts}`；`student={id,name,studentNo,email}`，文本可为 null；`studentName` 为兼容字段。无提交学生也有 item，次数 0、latest 时间/AI 状态为 null。
- `trend={errorCountFirst,errorCountLatest,errorDelta,topTagsFirst,topTagsLatest}`；tags 是 `{tag,count}[]`。首末错误数分别统计对应提交的 AI ERROR 条目。有 AI 条目但无 ERROR 时为 `0`，没有该次提交或没有 AI 条目时为 `null`。只有首末为两次不同提交且两者计数已知时，`errorDelta` 为最近减首次；单次提交的首末计数相同，变化量为 `null`。
- `attempts[]`：`{submissionId,attemptNo,createdAt,isLate,lateBySeconds,aiFeedbackStatus,feedbackCount,feedbackSummary}`；关闭 includeAttempts 时返回 `[]`。attempt 的 `createdAt` 为记录创建时间，迟交字段为首次提交事实。`feedbackCount` 是全来源总量；`feedbackSummary` 复用上文 AI-only family，关闭 tag details 时摘要 tags 为空数组。
- 不返回 passwordHash 或提交正文。页内排序与反馈聚合见 [Service Card 08E](./handoff-backend-service-map.md#service-card-08efeature-learning-trajectory-z4)。

### Review pack

来源：[QueryClassReviewPackDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-class-review-pack.dto.ts)、[ClassReviewPackService](../../backend/src/modules/classrooms/classroom-tasks/services/class-review-pack.service.ts)。

- `window?: all | 7d | 24h | 30d`，默认 all，24h/30d 为兼容窗口；`topK?` 经 Type(Number)，整数 1..30，默认 10；`examplesPerTag?` 同样转换，整数 1..5，默认 2。
- 顶层 `{classroomId,classroomTaskId,window,generatedAt,overview,commonIssues,examples,studentTiers}`。
- `overview` 包含 `studentsCount/submittedStudentsCount/submissionRate/attemptsDistribution/lateSubmissionsCount/lateStudentsCount` 与 `ai={jobsTotal,successRate,errorsTop}`。
- `commonIssues` 包含 `topTags` 和 `topSeverities`。前者按标签出现次数统计，后者按反馈条数统计，含无标签反馈。`examples` 是按 feedbackId 去重的典型样例池，元素 `{feedbackId,submissionId,attemptNo,severity,message,suggestion?,source,primaryTag,matchedTags,tags}`。符合条件的反馈即使没有保存 `suggestion` 也可入选，回包可省略该字段。
- `studentTiers={good,watch,notSubmitted}`，三组为当前范围的完整 ACTIVE 学生分层，不是预览切片。每项 `{studentId,studentName,studentNo}`；good/watch 另有 `attemptsCount/latestErrorCount`。姓名缺失回落 `未知学生`。
- good 表示最新提交 AI job 成功且 AI ERROR 数为 0；watch 为其余已提交学生；notSubmitted 为窗口内无提交。`latestErrorCount` 仅指最新提交的 AI ERROR 数量。内部取样与分层步骤见 [Service Card 08F](./handoff-backend-service-map.md#service-card-08f)。
- examples 不返回 `codeText/prompt/apiKey`；响应无 `actionItems/teacherScript`。

### AI Metrics

来源：[QueryAiMetricsDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-ai-metrics.dto.ts)、[AiMetricsService](../../backend/src/modules/classrooms/classroom-tasks/services/ai-metrics.service.ts)、[公开聚合类型](../../backend/src/modules/classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service.ts)。

| Query | validation / default / 解析 |
| --- | --- |
| `window?` | `IsIn`：`1h \| 24h \| 7d`；默认 24h，不支持 all。 |
| `includeTags?` | `IsBooleanString`；省略时 true；显式值仅 `"true"` 启用，`"false"/"0"/"1"` 均关闭。不得按常见布尔习惯把 `"1"` 文档化为 true。 |

顶层为 `{classroomId,classroomTaskId,generatedAt,window,summary,errors,feedback}`：

- `summary={jobs,successRate,avgAttempts,avgLatencyMs}`；`jobs={total,pending,running,succeeded,failed,dead}`，均为数量。
- `successRate/avgAttempts` 无作业时为 0。`avgAttempts` 为窗口内作业的平均认领处理次数，含首次认领，尚未认领的作业按 0 次计入。`avgLatencyMs: number | null`，**当前实现固定返回 null**，不是 0。
- `errors` 为 `{code:string,count:number}[]`；只暴露归类后的 code/count，不返回原始 Provider 响应。
- `feedback={avgItemsPerSubmission,totalItems,topTags}`，为 AI 反馈统计；无反馈时平均数/总量为 0。`topTags` 为最多 5 项 `{tag,count}[]`，省略 includeTags 时正常返回；关闭或无数据时为 `[]`，不是缺省字段。
- 不返回代码、prompt、API key 或用户凭据。指标算法及内部 latency 限制原因仅见 [Service Card 11](./handoff-backend-service-map.md#service-card-11)。

### Weekly report

来源：[QueryClassroomWeeklyReportDto](../../backend/src/modules/classrooms/dto/query-classroom-weekly-report.dto.ts)、[TeacherClassroomWeeklyReportService](../../backend/src/modules/classrooms/services/teacher-classroom-weekly-report.service.ts)。

- `window?: all | 7d | 30d | 24h | 1h`，IsIn，默认 all；24h/1h 是后端兼容窗口。
- `includeRiskStudentIds?` 用 IsBooleanString，控制风险学生样本 id 暴露。
- 返回 `{classroom,window,generatedAt,progress,atRisk,aiHealth,topTags}`；`classroom={id,name,courseId,status}`。
- `progress` 为 `{studentsCount,publishedClassroomTasks,dueClassroomTasks,distinctStudentsSubmitted,submissionRate,lateSubmissionsCount,lateStudentsCount}`。
- `atRisk={notSubmittedStudentsCount,sampleStudentIds}`；未开启 id 暴露时 sampleStudentIds 为 `[]`。
- `aiHealth={jobs,successRate,rateLimitRatio,timeoutRatio,errors}`；jobs/errors 复用 AI Metrics 中的数量与 code/count 形状，三个比率零分母为 0。风险与聚合口径见 [Service Card 08B](./handoff-backend-service-map.md#service-card-08b)。

### Process Assessment

来源：[QueryProcessAssessmentDto 和 QueryProcessAssessmentCsvDto](../../backend/src/modules/classrooms/dto/query-process-assessment.dto.ts)、[ProcessAssessmentService](../../backend/src/modules/classrooms/services/process-assessment.service.ts)。

| Query | validation / default |
| --- | --- |
| `window?` | `IsIn`：`term \| 7d \| 30d \| all`；默认 all；term 仅兼容窗口，**24h 不合法**。 |
| `page? / limit?` | 分页校验，默认 `1 / 50`，`limit` 上限为 100。适用于 JSON 和省略 `scope` 的 CSV，包含只传 `window=all` 的请求。 |
| `sort?` | `score \| submissionsCount \| submittedTasksCount \| aiRequestedCount \| riskLevel`，默认 score。 |
| `order?` | `asc \| desc`，默认 desc。 |
| `excludedTaskIds?` | 接受逗号分隔或 repeated query；拆分、trim、去空后形成字符串数组，`IsArray + IsMongoId(each)`。每项指课堂任务实例 id。 |

CSV 专用 DTO 继承以上字段，额外接受可选的 `scope`。唯一显式合法值为 `all`，此时每名当前 ACTIVE 学生一行，包含零提交学生，空班仅返回表头。窗口、排除项和排序参数仍生效。`scope=all` 与显式 `page` 或 `limit` 同传时返回 400，非法 `scope` 也返回 400。JSON 沿用原 DTO，携带 `scope` 时按白名单校验返回 400。返回 JSON 为 `{classroomId,window,generatedAt,page,limit,total,rubric,items}`。

| Item 字段 family | 稳定形状 / 语义 |
| --- | --- |
| 学生 | `studentId,studentName,studentNo`；姓名缺失/空白为 `未知学生`，学号缺失/空白为 null。 |
| 提交与任务 | `submittedTasksCount,publishedTasksCount,submittedTasksRate,submissionsCount,iteratedTasksCount,lateSubmissionsCount,lateTasksCount`。 |
| AI | `aiRequestedCount,aiSucceededCount` 为请求/成功总次数；`aiRequestedTasksCount,aiSucceededTasksCount` 为任务数量，不能互换。 |
| 反馈 | `avgFeedbackItems,avgWarnItems,avgErrorItems,topTags:{tag,count}[]`；平均项为任务维度 AI 反馈代理，INFO 只进入 avgFeedbackItems，WARN / ERROR 分别进入相应字段；代表提交的选择见 Service。 |
| 评价 | `score:number,riskLevel:LOW \| MEDIUM \| HIGH`；零提交或有效任务为空时 score=0，排除全部任务时任务相关数量/统计归零，学生仍返回。 |

`rubric` 固定公开权重：`submittedTasksRate=0.45, submissionsCount=0.15, aiRequestQualityProxy=0.2, codeQualityProxy=0.2`，依次对应任务覆盖、迭代质量、AI 使用质量和代码质量代理。具体评分、risk、排除项重算与反馈选择仅见 [Service Card 08G](./handoff-backend-service-map.md#service-card-08g)。

CSV 是 UTF-8 BOM 开头的文本，列顺序为：

```text
studentName,studentNo,studentId,score,riskLevel,submittedTasksRate,submissionsCount,iteratedTasksCount,lateSubmissionsCount,lateTasksCount,aiRequestedCount,aiSucceededCount,aiRequestedTasksCount,aiSucceededTasksCount,avgWarnItems,avgErrorItems,topTags
```

CSV 空学号为空单元格，topTags 为 `tag:count` 以分号连接；JSON/CSV 均不返回密码、提交代码或 Provider 私有内容。导出媒体类型与高层行为见 [API Classrooms](./handoff-backend-api-map.md#classrooms)。

CSV 单元格编码保留 `string / number` 区别：字符串首字符为 `=`、`+`、`-`、`@`、`＝`、`＋`、`－`、`＠` 中任一个时，在原文本前添加一个真实 TAB（U+0009），再将整个字段强制用双引号包围，字段内双引号双写。TAB 位于引用字段内部，不是反斜杠与字母 `t`；例如 `=1+1` 的输出字段由“双引号 + U+0009 + =1+1 + 双引号”组成。字符串学号 `"-1"` 同样中和；number 单元格沿用当前数值序列化，不添加 TAB 或文本标记。

普通字符串保持既有 CSV quoting：包含逗号、双引号、CR 或 LF 时引用整个字段，并将内部双引号双写。中和仅发生在 CSV 导出序列化边界，不删除文本、不做 Unicode 归一化或使用 `="..."` 公式包装。姓名与学号进入编码器前仍使用既有 trim 投影；不因此改变数据库原值、JSON 投影、数值指标或查询/评分口径。UTF-8 BOM、上述列及顺序、记录间 LF 换行保持不变。该合同限定导出字节和 CSV 解析，不承诺所有电子表格程序、导入参数或再次另存后的通用安全。

### Classroom Export Snapshot

来源：[QueryClassroomExportSnapshotDto](../../backend/src/modules/classrooms/dto/query-classroom-export-snapshot.dto.ts)、[ClassroomExportSnapshotService](../../backend/src/modules/classrooms/services/classroom-export-snapshot.service.ts)。

| Query | validation / default |
| --- | --- |
| `window?` | `IsIn`：`7d \| 30d \| term`，默认 term；不支持 all。 |
| `limitStudents? / limitAssessment?` | `Type(Number) + IsInt`，范围 1..1000，分别默认 200。 |
| `includePerTask?` | `IsBooleanString`；默认 true，显式值仅 `"true"` 启用；`"1"` 不启用。 |

稳定顶层：`{meta,course,classroom,students,classroomTasks,summary,statsByClassroomTask,statsByStudent,processAssessment}`。

- `meta={generatedAt,window,effectiveWindow,notes:string[]}`；当前 term 回显仍为 term，effectiveWindow 为 30d，notes 说明该兼容口径；不把它描述为已接入学期边界。
- `course={id,code,name,term,status}`；`classroom={id,name,courseId,status}`；`students={total,exported}`，total 是正式学生总数，exported 是导出的 statsByStudent 项数。
- `classroomTasks[]={classroomTaskId,taskId,publishedAt,dueAt,allowLate}`。`publishedAt` 必返 ISO 日期时间字符串，`dueAt` 为 ISO 日期时间字符串或 null，`allowLate` 是 boolean。
- `summary={progress,aiHealth,commonIssues,late}`；progress/aiHealth 复用 Weekly report family，`late={lateSubmissionsCount,lateStudentsCount}`。
- `statsByClassroomTask[]` 包含 `classroomTaskId,taskId,submissions:{total,lateTotal,distinctStudents},ai:{jobsTotal,succeeded,failed,dead,pending,running,errorsTop},commonIssues`。 整体与逐任务的 `commonIssues` 均为 `{topTags,topSeverities}`。
- `statsByStudent[]={studentId,submittedTasksCount,submissionsCount,lateSubmissionsCount,aiRequestedCount,aiSucceededCount,topTags,riskLevel,score}`；`processAssessment={rubric,items}` 复用 Process Assessment family。
- 两个 limit 分别约束 statsByStudent 和 processAssessment.items；发生截断时 notes 写明对应区块、original 与 exported 数量。关闭 includePerTask 时 `statsByClassroomTask=[]`，notes 明示 `perTask omitted by includePerTask=false`，不是省略顶层字段。
- 不导出密码、token、学生提交 codeText、prompt 或 API key。组合、排序、截断执行策略仅见 [Service Card 08H](./handoff-backend-service-map.md#service-card-08h)。

### AI Learning Analytics

来源：[QueryAiLearningAnalyticsDto / QueryAiLearningAnalyticsStudentsDto](../../backend/src/modules/classrooms/dto/query-ai-learning-analytics.dto.ts)、[公开枚举与方法学常量](../../backend/src/modules/classrooms/types/ai-learning-analytics.types.ts)、[AiLearningAnalyticsService 返回投影](../../backend/src/modules/classrooms/services/ai-learning-analytics.service.ts)。

#### Analytics query family

- 基础 Query：`window?: all | 7d | 30d`，IsIn，默认 all；不支持 term。`excludedTaskIds?` 接受逗号分隔或 repeated query，拆分/trim/去空/去重为数组，再 `IsArray + IsMongoId(each)`；返回 context 中使用规范化 id。
- Students Query 继承基础 Query，增加分页校验，默认 `page=1,limit=20`；`q?` 为字符串，trim 后空白视为未传，最长 100；`overallOutcome? / engagementStatus?` 使用下述枚举。
- 组合 report 使用 Students Query，参数对两区的作用范围见 [API Classrooms](./handoff-backend-api-map.md#classrooms)。
- 无任意字段 sort 参数；搜索范围与 AND 组合见 [API Classrooms](./handoff-backend-api-map.md#classrooms)。window 的日期对象是有效课堂任务的 publishedAt，任务点仍可引用该任务完整提交范围。

#### Analytics context / methodology

| Family | 稳定字段 |
| --- | --- |
| `context` | `classroomId,classroomName,courseId,courseName,courseCode,courseTerm,generatedAt,window,effectiveTaskCount,excludedTaskIds`。课程三项文本可为 null，generatedAt 为时间字符串。 |
| `methodology` | `scope=AI_FEEDBACK_INTERVENTION_V1`；`version=AI_FEEDBACK_INTERVENTION_V1_2`；`sampleUnit=STUDENT_CLASSROOM_TASK`；`qualityProxy=ERROR_PLUS_HALF_WARN`；`disclaimer` 为下述公开文本。 |
| 学生摘要 | `{studentId,studentName,studentNo}`，姓名缺失/空白为 `未知学生`，学号缺失/空白为 null。 |

disclaimer：本分析仅反映 EduForge AI 反馈介入后的作品更新与反馈条目负荷变化，不代表 AI 对学习成绩或能力提升的因果贡献。

#### Analytics response families

| Family | Shape |
| --- | --- |
| 总览 | `{context,methodology,summary,taskTrends}`，任务趋势包含零提交任务。 |
| 学生列表 | `{context,methodology,page,limit,total,activeStudentsTotal,filters,items}`。 |
| 组合报表 | `{overview,students}`，两部分均必需，分别使用总览和学生列表的完整形状。 |
| 学生详情 | `{context,methodology,student,summary,taskPoints}`；每个有效课堂任务都有 task point。 |

`activeStudentsTotal` 是全部当前 ACTIVE 学生数，不受搜索筛选影响；`total` 是组合筛选结果数。`filters={q,overallOutcome,engagementStatus}` 回显规范化值，未传项为 null；无筛选时两个总数相等。

计数 family 的精确命名如下，全部为 number，空样本计数为 0：

- 总览 summary：`activeStudentsCount`；`submittedStudentTaskCount,aiRequestedStudentTaskCount,aiDeliveredStudentTaskCount,postFeedbackResubmittedStudentTaskCount,postFeedbackRevisedStudentTaskCount,postFeedbackCodeChangedStudentTaskCount,qualityComparableStudentTaskCount,improvedStudentTaskCount,remainedCleanStudentTaskCount,unchangedWithIssuesStudentTaskCount,stableStudentTaskCount,regressedStudentTaskCount`。
- taskTrend：`classroomTaskId,taskId,taskTitle,publishedAt`；`submittedStudentCount,aiRequestedStudentCount,aiDeliveredStudentCount,postFeedbackResubmittedStudentCount,postFeedbackRevisedStudentCount,postFeedbackCodeChangedStudentCount,qualityComparableStudentCount,improvedStudentCount,remainedCleanStudentCount,unchangedWithIssuesStudentCount,stableStudentCount,regressedStudentCount`。
- 学生 item 与详情 summary 共用 metrics：`submittedTasksCount,aiRequestedTasksCount,aiDeliveredTasksCount,postFeedbackResubmittedTasksCount,postFeedbackRevisedTasksCount,postFeedbackCodeChangedTasksCount,qualityComparableTasksCount,improvedTasksCount,remainedCleanTasksCount,unchangedWithIssuesTasksCount,stableTasksCount,regressedTasksCount`，另含 `overallOutcome,growthTrend,engagementStatus`；列表 item 还包含学生摘要。

总览 summary 与 taskTrend 共有 rate：`aiTaskCoverageRate,postFeedbackResubmissionRate,postFeedbackRevisionRate,postFeedbackCodeChangeRate,qualityComparableRate,improvedRate,remainedCleanRate,unchangedWithIssuesRate,regressedRate`；summary 另有 `aiStudentCoverageRate,aiDeliveryRate`，学生 metrics 同样提供 `postFeedbackRevisionRate`。所有 rate 均为 number|null，自身零分母为 null，分子0且分母大于0为真实0。summary、taskTrend 和学生 metrics 均返回 `averageIssueLoadBefore,averageIssueLoadAfter,averageIssueLoadDelta:number|null`，无可比样本时为 null；后端不提前舍入比率或均值。

summary、taskTrend 和学生 metrics 均有 `evidenceSummary={sourceUncertainComparableCount,modelChangedComparableCount,simulatedExcludedSampleCount}`，三个非负计数分别提示来源/模型不完整的可比样本、已知模型不同的可比样本及存在被排除模拟评阅的样本；可重叠，不可相加作为分母。

`taskPoint`：`{classroomTaskId,taskId,taskTitle,publishedAt,attemptsCount,aiRequested,aiDelivered,postFeedbackResubmitted,postFeedbackRevised,postFeedbackCodeChanged,qualityComparable,issueLoadBefore,issueLoadAfter,issueLoadDelta,detailedOutcome,outcome,baselineReview,comparisonReview,latestRevision,hasNewerUncomparedRevision,comparisonWarnings}`。未提交点次数为0、上述六个行为布尔值为false；不可比较点三个 issueLoad 为null、两种 outcome 均为 NOT_COMPARABLE。可比较点 issueLoad 是 number，delta 正值表达反馈条目负荷下降，不等同代码正确性或能力变化。

- `aiRequested` 表示有请求 Job；`aiDelivered` 表示有非模拟可用反馈，不能把成功空反馈算作零负荷。`postFeedbackResubmitted` 只指反馈后新增提交，`postFeedbackRevised` 包括可确认的反馈后编辑；两者不改变 attemptsCount。详细时间与选择算法见 Service Owner。
- `baselineReview/comparisonReview/latestRevision` 均为 object|null，共同形状为 `{submissionId:string,attemptNo:number,contentRevision:number,submittedAt:string,lastEditedAt:string|null,contentVersionAt:string|null,feedbackCompletedAt:string|null,provider:bailian|stub|null,model:string|null}`。`attemptNo` 为实际保存的正安全整数。时间为 ISO，允许为空的未知项为 null。latestRevision 包括未申请、处理中、失败、空反馈及模拟版本，不限成功评阅；其中无完成事实不伪造完成时间。
- `hasNewerUncomparedRevision:boolean|null` 表示相对于比较终点（无终点则基线）是否存在较新未比较版本，独立于全局最新版本选择；latestRevision=null 可以与此标记 true 并存。标记 null 可能表示尚无比较参考，也可能表示时间信息不足，不能一律解释为最新版本时序未知或确定false；完整判定见 [Service Card 08I](./handoff-backend-service-map.md#service-card-08i)。
- `comparisonWarnings` 为稳定原因数组：`EMPTY_FEEDBACK | SIMULATED_REVIEW_EXCLUDED | SOURCE_UNKNOWN | MODEL_UNKNOWN | MODEL_CHANGED | TIME_UNKNOWN`。`SOURCE_UNKNOWN/MODEL_UNKNOWN` 仅检查实际存在的已选 baselineReview/comparisonReview；无比较终点时仍检查已有基线，不为 null 端点或非端点历史记录制造警告，来源已知不代表模型已知。`MODEL_CHANGED` 仍比较两端已知模型；`EMPTY_FEEDBACK/SIMULATED_REVIEW_EXCLUDED/TIME_UNKNOWN` 保留既有样本范围。来源缺失可作已有记录对照，但不能认证为真实 Provider；模型不同允许对照并提示，相同名称也不证明 Prompt 或内部版本相同。

#### Analytics public enums / compatibility

| 字段 | 值域 |
| --- | --- |
| `outcome` | `IMPROVED \| STABLE \| REGRESSED \| NOT_COMPARABLE` |
| `detailedOutcome` | `IMPROVED \| REMAINED_CLEAN \| UNCHANGED_WITH_ISSUES \| REGRESSED \| NOT_COMPARABLE` |
| `overallOutcome` | `INSUFFICIENT_DATA \| IMPROVED_OVERALL \| NO_NET_CHANGE \| REGRESSED_OVERALL` |
| `growthTrend` | `INSUFFICIENT_DATA \| IMPROVING \| STABLE \| DECLINING` |
| `engagementStatus` | `NO_SUBMISSION \| SUBMITTED_WITHOUT_AI_REQUEST \| AI_REQUESTED_WITHOUT_DELIVERY \| AI_DELIVERED_WITHOUT_REVISION \| REVISED_WITHOUT_COMPARABLE \| QUALITY_COMPARABLE` |

- V1.2 保留 legacy `stable*Count/growthTrend/outcome`：stable 数量涵盖 remainedClean 与 unchangedWithIssues 两类，二者都兼容投影为 outcome=STABLE；前者表示可比且前后均无 ERROR/WARN，后者表示非零反馈条目负荷持平。其它结果标签为负荷下降、负荷上升和不可对照。
- overallOutcome 表达当前任务范围净结果，growthTrend 是其 legacy 投影；NO_NET_CHANGE 可能包含改善与恶化抵消，不能理解为时间序列趋势。无可比样本时 overallOutcome/growthTrend 为 INSUFFICIENT_DATA。
- engagementStatus 表示当前范围到达的最深互斥反馈阶段，以作品更新替代旧重提阶段，旧 `AI_DELIVERED_WITHOUT_RESUBMISSION/RESUBMITTED_WITHOUT_COMPARABLE` 不再是现行查询值；时序不足只表示尚无可确认更新，不能断言未修改。产品解释边界见 API；V1.2 基线/最新已评阅内容版本选择、半单位整数算法、比率分母及计算、搜索筛选分页执行顺序唯一由 [Service Card 08I](./handoff-backend-service-map.md#service-card-08i) 维护。
- 以上投影不返回 codeText、submission 原文、prompt、原始 requests、Provider 原始响应、参考资料、API key、密码/hash 或内部半分字段；学生公开摘要不暴露 email 或完整 User。

## Learning Tasks

### Task template DTO / response family

来源：[CreateTaskDto](../../backend/src/modules/learning-tasks/dto/create-task.dto.ts)、[UpdateTaskDto](../../backend/src/modules/learning-tasks/dto/update-task.dto.ts)、[QueryTaskDto](../../backend/src/modules/learning-tasks/dto/query-task.dto.ts)、[TaskResponseDto](../../backend/src/modules/learning-tasks/dto/task-response.dto.ts)。

| DTO | 字段与校验 |
| --- | --- |
| `CreateTaskDto` | 必填含非空白内容的字符串 `title/description/knowledgeModule`；可选 `difficulty`（写入值域见下方）、对象 `rubric:Record<string,unknown>`、`courseLabel`、`visibility` 与 `status:DRAFT \| PUBLISHED`；status 默认 DRAFT。创建不接受版本字段。 |
| `UpdateTaskDto` | Body 必填 `expectedVersion`。上述业务字段可选。status 的校验集合为 `DRAFT \| PUBLISHED \| ARCHIVED`，其编辑行为见 API。rubric 不静态约束内部 key。 |
| `ExpectedVersionDto` | 模板 publish、archive 的 Body 均为 `{expectedVersion}`。 |
| `QueryTaskDto` | 可选 `scope:mine \| shared \| all`，默认 mine，trim + lowercase，空白视为未传；可选 status、字符串 knowledgeModule、courseLabel、difficulty（见下方查询合同）；分页校验。旧查询参数 `createdBy` 按未知属性返回 400。 |

- Task 的创建、更新、模板列表及发布候选查询不接受 `stage`，严格白名单对旧参数返回 400；公开模板、课堂内容、学生详情及教师看板均不投影旧记录中的该字段。新 Task 和新快照不写入该字段；迁移完成状态见[退役运维记录](./handoff-backend-config-matrix.md#taskstage-定向退役运维)。
- `title/description/knowledgeModule` 的 POST 必须提供，PATCH 省略保留原值，仅 undefined 跳过；显式 null、非字符串、空串或纯空白均返回 400。非空白判断不统一 trim：title/knowledgeModule 沿用 Schema trim，description 的换行、缩进及首尾空白原样保留。knowledgeModule 无枚举白名单。
- PATCH、publish 和 archive 的 `expectedVersion` 均为操作起点的非负安全整数，不能仅从 Query 传入。Body 中的未知字段按严格白名单拒绝。
- `courseLabel` 使用 `TASK_COURSE_LABELS` 单选白名单（如未分类、通用编程、Java 程序设计、数据结构、人工智能），不是 Course 外键。创建沿用 trim 后空白视为未设置；PATCH 省略保留原分类，合法分类 trim 后更新，显式空串、纯空白或 null 清空并移除字段。持久化 `courseLabel` 可缺省，存在时必须精确匹配枚举。
- Task 的新写入值域由 CreateTaskDto / UpdateTaskDto 与 Schema 共同约束：字段缺失或空串 `""` 表示未设置，三个准确英文值 `easy/medium/hard` 表示标准档位。创建省略不设置默认档位，PATCH 省略保留原值，显式空串清空；仅 undefined 跳过字段校验，null、空白、未知值、中文标签、大小写或首尾空格变体、数组、对象及数字均拒绝，不做值转换。UI 选项与安全显示约定由 [Frontend API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈) 维护。
- 难度查询合同：`QueryTaskDto` 与 `QueryPublishableTaskTemplateDto` 的可选 `difficulty` 仅接受准确单值 `easy/medium/hard`；省略表示不限制。显式空串、空白、未知值、大小写变体或数组均返回 400，不 trim、不转大小写、不推断别名。写入允许空串不代表查询也允许空串。
- `visibility: PRIVATE | SHARED` 是模板和发布候选的必有字段。请求值 trim + uppercase，空白视为未传。创建省略时写入 `PRIVATE`，PATCH 省略时保留原值。
- 模板列表和发布候选按 `courseLabel` 筛选时，`未分类` 匹配字段缺省或值为 `未分类` 的模板；具名分类按指定值筛选。items 与 total 共用同一筛选条件。scope 的可见性含义见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。
- `TaskResponseDto`：`{id,version,title,description,knowledgeModule,courseLabel?,visibility,difficulty?,rubric?,aiContextRefs?,status,createdBy,publisher,createdAt,updatedAt,publishedAt?}`。`version` 为同一模板记录的实际业务版本。模板列表和详情直接使用已对齐的描述与课程分类，并按下节投影资料引用。写回执使用实际保存的描述，保留分类和资料引用校验。rubric 保留合法缺省、null、空对象和自由结构。aiContextRefs 保留缺省和显式空数组。实际成功回包的 `publisher` 仅投影 `{id,name?}`，没有可用姓名时仍返回 `{id}`。DTO 的可选和 nullable 声明比实际回包更宽。

### ZIP 资料引用配置

CreateTaskDto / UpdateTaskDto 通过继承 `TaskAiContextDto` 接受嵌套 `aiContextRefs?: Array<{archivePath:string;entryPaths:string[]}>`；Task Schema 持久化引用，教师模板列表/详情按既有可见性返回。创建省略为无依赖；PATCH 省略保留最终引用，`[]` 清空，`null` 不合法。非空引用必须选择条目；拒绝重复 archivePath、同包重复 entryPath、非法嵌套字段；保留配置顺序。模板普通列表与详情按保存顺序复制引用字段，保留缺省与空数组。正式创建、保存和发布仍按 API 约定检查实际 ZIP。大小上限由 [Config Matrix §7](./handoff-backend-config-matrix.md#7-zip-资料资源) 维护。

路径以 `/` 分隔且精确匹配，不 trim、改大小写或补前缀；archivePath 相对于 `.local` 且包含教材目录，entryPaths 为 ZIP 内完整文件路径。拒绝绝对路径、盘符/UNC、反斜杠、NUL、`.`/`..` 与空路径段。读取的文本扩展名为 `.md/.markdown/.txt/.json/.diff/.patch/.c/.h/.cc/.hh/.cpp/.hpp/.cxx/.hxx/.java/.py/.js/.jsx/.mjs/.cjs/.ts/.tsx/.mts/.cts`，必须为严格 UTF-8，可带 BOM；不接受 NUL、无效 UTF-8 或二进制。未选中的 DOCX 不影响其它合法文本读取。

内部 TaskSnapshot 的 courseLabel 可省略，存在时须精确匹配 `TASK_COURSE_LABELS`。冻结资料引用时校验所需字段，逐项复制 `archivePath` 和 `entryPaths` 并保留顺序。课堂列表、详情及 my-task-detail 的 task 使用明确公开教学字段投影，不返回 aiContextRefs、资料正文或教师包路径。已有完整快照缺少此可选字段按无依赖。实际依赖的快照违反存储契约时走通用持久化异常。Submission/Job 不保存参考资料正文。

以下成员已通过真实第14章 ZIP 只读核实。这是读取与配置示例，不表示已完整审查正式代码评阅所需依赖：

```json
{
  "aiContextRefs": [
    {
      "archivePath": "human-ai-programming/student/第14章_学生配套_C++_V0.5.1.zip",
      "entryPaths": ["chapter14_cpp/notes/AI任务委托卡.md"]
    },
    {
      "archivePath": "human-ai-programming/teacher/第14章_教师与编辑配套_三语言_V0.7.zip",
      "entryPaths": ["chapter14_teacher/teacher/教学与练习说明.md"]
    }
  ]
}
```

### 发布候选模板

来源：[QueryPublishableTaskTemplateDto](../../backend/src/modules/classrooms/classroom-tasks/dto/query-publishable-task-template.dto.ts)、[PublishableTaskTemplateResponseDto](../../backend/src/modules/classrooms/classroom-tasks/dto/publishable-task-template-response.dto.ts)。

- 可选 `courseLabel` 使用同一白名单；可选字符串 `knowledgeModule`；两者 trim 后空白转 undefined。
- 可选 `difficulty` 沿用 [Task 模板 family 的难度查询合同](#task-template-dto--response-family)。
- `onlyMine?` 经 Transform，支持布尔/数字 true/false/1/0，以及 trim + lowercase 后对应字符串；空白视为未传，再 IsBoolean。
- 分页校验同通用分页约定。
- 返回 `{items,total,page,limit}`；item 为 `{id,version,title,description,knowledgeModule,courseLabel?,visibility,difficulty?,status,createdBy,createdById,publisher,createdAt,updatedAt,publishedAt?}`。每项必填 `version`，取该 Task 自身版本。候选不返回量规、ZIP 引用或内部版本字段。实际成功回包的 `publisher` 沿用 [普通模板](#task-template-dto--response-family) 的 `{id,name?}` 投影，DTO 的可选和 nullable 声明比实际回包更宽。候选资格与已发布排除见 [API Classroom Tasks](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)，课程分类排序见 [Service Card 07](./handoff-backend-service-map.md#service-card-07)。

### Feedback DTO / response family

来源：[CreateFeedbackDto](../../backend/src/modules/learning-tasks/dto/create-feedback.dto.ts)、[UpdateFeedbackDto](../../backend/src/modules/learning-tasks/dto/update-feedback.dto.ts)、[FeedbackResponseDto](../../backend/src/modules/learning-tasks/dto/feedback-response.dto.ts)。

| 字段 | 公开合同 |
| --- | --- |
| `expectedRevision` | 创建必填作品 `contentRevision`，为非负安全整数，拒绝缺失/null/字符串/负数/小数。版本前置不进入 Feedback 业务内容。历史更新使用 `expected` 核对字段原文。 |
| `source` | 合法来源仅 AI / TEACHER；公开创建只允许 TEACHER（Equals），其余值及 null 为 400；更新不可写。 |
| `severity` | 创建必填，更新可选；`INFO \| WARN \| ERROR`。 |
| `message` | 创建必填字符串，更新可选字符串。两者提供时均要求 `MinLength(1)`。 |
| `suggestion` | 可选字符串，创建与更新均保留空字符串。创建显式 null 视为省略。 |
| `expected` | 仅更新可选对象，允许 `message?: string`、`suggestion?: string \| null`。使用服务端原文，保留换行和首尾空白。只用于同次提交更新的对应字段。`expected.suggestion: null` 表示原建议缺省，现有 MongoDB 条件也匹配存储中的显式 null。空字符串精确匹配空字符串。省略整个对象保持旧合同。 |
| `tags` | 可选字符串数组，IsArray + IsString(each)。取值限于 [FEEDBACK_TAGS_LIST](../../backend/src/modules/learning-tasks/ai-feedback/lib/feedback-normalizer.ts) 中的 37 个具体问题标签。所有来源的 INFO 均无问题标签，WARN、ERROR 可无标签或标注具体问题。无标签可缺省或为 `[]`。教师创建时省略或传 `null`，保存并返回 `[]`。编辑时拒绝 `null`。教师提交的标签先校验，清洗后含非法标签（包括 `other`）整笔返回 400。教师创建 INFO、编辑时显式指定 INFO、提交空数组或清洗后全空均保存并返回 `[]`。其余编辑省略标签则保留原值。省略严重级别且提交非空具体标签时，写入目标须为 WARN 或 ERROR，冲突语义见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。 |
| `scoreHint` | 可选 number，`IsNumber`，0..100，保留零分。创建显式 null 视为省略。 |

创建和更新均拒绝 `type`，包括显式 null 及与合法字段混用。更新至少一个可写字段，`expected` 只提供前置条件。更新字段和整个 `expected` 对象都拒绝显式 null，只有 `expected.suggestion` 接受 null。更新白名单不含 `source/submissionId/createdBy/createdAt/updatedAt` 或任何任务、学生、课堂归属字段。

`FeedbackResponseDto` 包含 `{id,submissionId,source,severity,message,suggestion?,tags?,scoreHint?,createdAt,updatedAt}` 及作者 ID `createdBy`。`source=TEACHER` 时作者必有，`source=AI` 时可省略。`createdAt` 为原创建时间。写入和权限见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。

## AI Feedback diagnostics / request family

来源：[RequestAiFeedbackDto](../../backend/src/modules/learning-tasks/dto/request-ai-feedback.dto.ts)、[QueryAiFeedbackJobsDto](../../backend/src/modules/learning-tasks/dto/query-ai-feedback-jobs.dto.ts)、[ProcessAiFeedbackJobsDto](../../backend/src/modules/learning-tasks/dto/process-ai-feedback-jobs.dto.ts)。

- `RequestAiFeedbackDto`：必填 `expectedRevision`，取作品 `contentRevision`，校验同教师创建反馈；可选 `reason:string`，最长 200。已有 Job 也必须校验本次 expectedRevision，不自动补最新版。
- `QueryAiFeedbackJobsDto`：可选 `status:PENDING | RUNNING | SUCCEEDED | FAILED | DEAD`；`limit` 转整数，1..100，默认 20。
- `ProcessAiFeedbackJobsDto`：可选 `batchSize`，整数 1..50，body 不声明数值字符串转换。手工 `process-once` 省略 `batchSize` 时使用 `AiFeedbackProcessor.DEFAULT_BATCH_SIZE`，当前为 5。`AI_FEEDBACK_WORKER_BATCH_SIZE` 仅控制后台 Worker 的自动处理批次。
- `process-once` 返回 `{processed, succeeded, failed, dead}`，四项均为本批 Job 数。`processed` 计已认领数，`succeeded` 计已确认成功数，`failed`、`dead` 分别计条件写入 `FAILED`、`DEAD` 成功的数量。认领失效时可能只计入 `processed`，见 [Service Card 13](./handoff-backend-service-map.md#service-card-13)。
- 诊断 Job item：`{id,submissionId,status,attempts,maxAttempts,notBefore,lockedAt,lockOwner,lastError?,createdAt,updatedAt}`。`attempts` 和 `maxAttempts` 取实际持久值。v1 的 `attempts` 为 0 至 3 的整数，`maxAttempts` 固定为 3。历史双 `null` 终态保留真实计数。`lastError` 取精确的 `AI_FEEDBACK: <已定义码>` 或清错后的 `null`，尚未产生错误时可以缺省。`notBefore/lockedAt/lockOwner/createdAt/updatedAt` 可为 `null`。来源：[AiFeedbackJobService.listJobs](../../backend/src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service.ts)。
- 产品请求与 debug/ops 门禁分别见 [API Learning Tasks](./handoff-backend-api-map.md#learning-tasks) 和 [API Debug / Ops](./handoff-backend-api-map.md#ai-feedback-debug--ops门禁接口)，不在数据 family 复制角色矩阵。
