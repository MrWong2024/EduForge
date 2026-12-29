# EduForge 前端 API 对接地图

## 0) 本文定位

- 本文描述前端调用层与 BFF proxy / 后端接口 / 页面入口 / 类型适配之间的对接关系。
- 后端 endpoint、权限、生命周期与错误由 [Backend API Map](./handoff-backend-api-map.md) 维护，公开字段与校验由 [Backend DTO](./handoff-backend-dto-cheatsheet.md) 维护；本文只维护前端消费与适配。
- 页面路由、完成度与交互由 [Route Map](./handoff-frontend-route-map.md) 维护；本文中的页面/组件名称仅用于定位调用方。
- 组件职责、UI placement 与导航实现由 [Component Map](./handoff-frontend-component-map.md) 维护，本文不复制这些细节。
- 当前事实以 `frontend/**` 与 `backend/**` 源码为最高优先级；若本文与代码冲突，先核对代码再同步本文。

## 1) 前端 API 调用强制口径

- 正式业务请求必须走同域 `/api/proxy/**`；业务页面和组件不得直接请求后端 origin。
- 后端 origin 由 `FRONTEND_BACKEND_ORIGIN` 控制，BFF route 拼接为 `${FRONTEND_BACKEND_ORIGIN}/api/{path}`。
- Session 依赖后端 `ef_session` Cookie；前端 client 请求统一 `credentials: "include"`。
- Server Component / RSC 请求使用 server-only `frontend/lib/api/client.ts`，目标固定为经 `lib/http/frontend-origin.ts` 验证的 `FRONTEND_URL` + `/api/proxy/**`，继续通过真实 HTTP BFF 访问后端；不读取入站 Host 或 forwarded 头，不接受调用方 `origin`。
- `FRONTEND_URL` 仅未设置时默认 `http://localhost:3000`；显式空值或非法值拒绝，错误不回显配置值。只接受无凭据、路径、query、fragment 的 HTTP(S) origin，允许末尾根斜杠规范化。部署时必须核对 Next 进程实际输入与可达站点拓扑；backend 同名配置不表示 frontend 已收到。
- Server client 每次在当前请求上下文通过 `getInboundCookieHeader` 取得 Cookie，创建请求内 Headers 并转发；`getMe` 不重复复制 Cookie。固定 `redirect: "manual"`，调用方不可覆盖，3xx 沿非成功响应抛 `FetchJsonError`，不携带上下文自动跟随 Location。
- Client Component 请求使用 `frontend/lib/api/browser-client.ts`，浏览器自动携带同域 Cookie。师生业务写入通过 `usePageFetch` 将服务端 role gate 已确认的页面账号写入 `x-expected-user-id`；缺少可靠页面账号时，客户端在派发前停止操作。
- `app/api/proxy/[...path]/route.ts` 固定 `runtime = "nodejs"`，转发 `cookie`、`content-type`、`accept` 和 `user-agent`。受保护的 `POST`、`PUT`、`PATCH`、`DELETE`（包括退出）另转发 `x-expected-user-id`，缺失时传空值，保留服务端先校验会话再校验页面账号的顺序。GET、登录、忘记密码及重置密码沿用原入口。
- Nest `SessionAuthGuard` 从同一请求的真实会话取得账号和角色。会话无效沿用 `401`。会话有效但预期账号缺失或不一致时，正式页面收到 `409` 和公开 `code=PAGE_ACCOUNT_MISMATCH`，提示「当前登录账号与此页面不一致，请重新打开页面后再操作。」并结束旧编辑会话。业务授权仍取真实会话。直连后端且省略预期账号的既有调用保持兼容。
- 受保护的业务写入收到成功回执后，浏览器限时、禁用缓存读取 `users/me`。原访问仍有效、确认同账号且允许写入时，才按预期状态交付回执。确认换号时结束旧编辑会话。账号暂不可确认，或确认同账号但布局仍暂停时，保留输入并阻止直接接纳回执。恢复后按业务合同核对结果，身份恢复本身不能证明业务成功，也不会重发写请求。
- proxy 响应透传 `content-type/content-disposition/cache-control/location/set-cookie`；配置缺失或网络错误返回 `502` + `{ method, path, type }`。
- JSON 请求默认 `cache: "no-store"`；下载类链接可直接使用 `buildProxyPath(...)` 生成 `/api/proxy/**` href。
- 错误处理：收到非成功 HTTP 响应时，Server 侧抛 `FetchJsonError`，Client 侧抛 `BrowserFetchJsonError`。连接失败可能透传原始 `fetch` 错误，例如 `TypeError`。Client 侧的页面账号变化沿用专门处理。原始 `data` 和 `error-presenter.ts` 提取的 `message/code` 用于内部识别。用户只看到安全业务摘要，沿用既有公开消息匹配与可操作提示。

## 2) API client / helper 文件地图

| 文件 | 主要职责 | 典型调用方 | 注意点 |
|---|---|---|---|
| `frontend/lib/api/client.ts` | Server-only/RSC fetchJson；可信 origin + `/api/proxy/**`；补 inbound cookie；默认 `no-store` | `app/teacher/**/page.tsx`、`app/student/**/page.tsx`、`lib/auth/session.ts` | 无 `origin` 参数；目标来自 frontend 的 `FRONTEND_URL`；固定手动重定向 |
| `frontend/lib/api/browser-client.ts`、`frontend/lib/api/use-page-fetch.ts` | 同域 BFF 请求、页面账号绑定、账号变更及业务错误分类 | 教师课程、班级、模板、课堂任务、成员和反馈，学生入班、提交和编辑，师生 AI 申请及账号改密 | 受保护写入使用服务端已确认的页面账号；读取和公共认证沿用既有请求规则 |
| `frontend/app/api/proxy/[...path]/route.ts` | BFF proxy；转发 method/body/header 到后端 `/api/**` | 所有正式业务请求 | 唯一正式后端代理入口；由 `FRONTEND_BACKEND_ORIGIN` 控制上游 |
| `frontend/lib/api/error-presenter.ts` | 保留原始错误提取，最终说明仅返回业务 summary | 表单、页面错误态及内部原因识别 | 不清空或改写原始 data，不改变公开消息匹配与后端语义 |
| `frontend/lib/api/types-teacher.ts` | Teacher 域响应解析、容错 mapper、view-model 辅助类型 | 教师课程/班级/任务/报表页面 | API 字段变化先在这里或对应页面 mapper 收口 |
| `frontend/lib/api/classroom-task-options.ts` | Server-side 分页读取完整课堂任务选项；固定每页 100、按 total/短页停止、最多 20 页并按实例根 `id` 去重 | 过程性评价、AI 反馈介入成效分析 | 只读 `GET classrooms/:classroomId/tasks`；返回排除面板所需 `id/title/publishedAt/dueAt/status`，不承担写操作 |
| `frontend/lib/api/types-student.ts` | Student 域响应解析、容错 mapper、状态解析 | 学生看板、任务详情、提交详情 | 不在 JSX 深层散写 payload 访问 |
| `frontend/lib/auth/session.ts` | `GET users/me` 探针、role gate、登录态读取 | `app/teacher/layout.tsx`、`app/student/layout.tsx` | 当前用户探针驱动认证与角色分流；前端 gate 不替代后端授权 |
| `frontend/lib/http/frontend-origin.ts` | 纯函数验证 frontend `FRONTEND_URL` | `lib/api/client.ts` | 不依赖请求头；配置错误不回显输入 |
| `frontend/lib/http/server-cookie.ts` | Server-only 读取 inbound `cookie` header | `lib/api/client.ts` | 仅用于 Server/RSC 请求透传 session |

当前扫描未发现 `frontend/src/lib/api/**`、`features/**/api*` 或 `hooks/**` 下独立 API helper；新增 helper 时应同步本文。

## 3) 业务域调用地图

### 3.1 Auth / 当前用户

密码规范化、字符/字节边界与公开稳定错误字段以 [Backend DTO 认证合同](./handoff-backend-dto-cheatsheet.md#auth) 为权威；四表单通过 `lib/auth/password-policy.ts`、`lib/auth/auth-errors.ts` 消费，仅按 HTTP status 与根对象稳定 code 分类，不读取旧包装或猜测原始 message。生命周期与恢复交互由 Component / Route Map 维护。

- 登录：`LoginForm` -> `browser-client.fetchJson("auth/login")` -> `/api/proxy/auth/login` -> `POST /api/auth/login`。
  - 调用页面：`/login`。
  - 后端写 `ef_session`。登录成功后，`users/me` 必须返回符合 [Backend DTO](./handoff-backend-dto-cheatsheet.md#profile-与-changepassword) 的完整 `roles`，前端才处理站内 `next` 或角色首页。
- 登出：师生 `LogoutButton` 使用 Shell 持有的服务端页面账号，通过 BFF 发送 `POST /api/auth/logout` 和 `x-expected-user-id`。收到 `409 PAGE_ACCOUNT_MISMATCH` 后提示重新打开页面。成功时沿用清 Cookie 及回首页的处理，以注销回执完成流程。
- 忘记密码：`ForgotPasswordForm` -> `/api/proxy/auth/forgot-password` -> `POST /api/auth/forgot-password`。
  - 调用页面：`/forgot-password`。
  - 注意：消费后端防枚举响应；客户端 UX 节流不是权威门禁，服务端 cooldown 始终为最终约束。
- 重置密码：`ResetPasswordForm` -> `/api/proxy/auth/reset-password` -> `POST /api/auth/reset-password`。
  - 调用页面：`/reset-password`。
  - 注意：token 只从 URL query 读取，不写入 storage/cookie。
- 当前用户：`lib/auth/session.ts` -> `client.fetchJson("users/me")` -> `/api/proxy/users/me` -> `GET /api/users/me`。
  - 调用方：`app/teacher/layout.tsx`、`app/student/layout.tsx`。
  - 师生角色门禁、账号展示和编辑身份复核消费同一正式角色合同。旧单值 `role` 无授权或展示用途。畸形角色会进入相应的身份未确认路径，合法身份缺少所需角色沿用原失权路径。
- 当前用户改密：`ChangePasswordForm` -> `/api/proxy/users/me/change-password` -> `POST /api/users/me/change-password`。
  - 只提交 `currentPassword` 和 `newPassword`，业务版本由后端取得。仅改密收到 HTTP 409 且根 `code` 为 `RECORD_VERSION_CONFLICT` 时，明确本次未生效并暂停提交。用户主动读取 `users/me` 核对最新资料，确认原账号及当前页面资格后才可主动重新提交，不自动重放。
  - 注意：会话失效策略由后端处理，前端不自行清理其它 session。

### 3.2 Teacher 课程 / 班级 / 成员

- `lib/api/record-version.ts` 只接受非负安全整数（含 0），不补值或转换。完整课程、班级列表行及详情必读自身 `version` 和 `createdBy` 或 `teacherId`。课程总览、内嵌课程、建班候选和看板等只读投影按各自字段适配，不能用作写入起点。
- 同源 BFF 透传原始请求体、查询串、状态与错误正文。受保护写入保留页面账号头和成功后的账号复查。显式核对读取也验证账号与原访问，GET 不发写入账号头。身份探针只依赖身份与角色，不以用户资料版本替代账号判断。
- 课程与班级资料 PATCH 使用已接纳详情的 `expectedVersion` 和有净变化的字段。归档或恢复使用确认时列表行的版本与目标 `status`。200 回执核对资源、归属、状态、提交结果和实际变化对应的下一版本。DELETE 仅带单个 `?expectedVersion=数字`，200 要求 `ok:true`、同一 ID 和原版本。
- 仅 HTTP 409 与根 `code=RECORD_VERSION_CONFLICT` 表示版本冲突。保留草稿或作废旧确认，核对详情、列表或名册后再由用户操作。归档限制、非空拒绝、权限、不可见及账号变化独立分流。派发后网络异常、5xx 或无法核验的成功回执须核对结果，复读仅确认当前事实，不自动重放。
- 课程列表与详情：Server pages -> `client.fetchJson("courses...")` -> `/api/proxy/courses*` -> `GET /api/courses*`。
  - 课程列表读取顶层 `items/total/page/limit`。课程详情、创建与更新使用根对象，实体身份取 `id`。课程总览从正式 `course` 摘要取 `id`，班级关联仍取正式 `courseId`。
  - 课程、班级和课堂任务使用有效的 24 位十六进制 ObjectId 核对路由与回执。比较忽略大小写并保留正式 ID 原值。创建回执的非法 ID 沿用结果核对，保留输入与当前页面。
  - 调用页面：`/teacher/courses`、`/teacher/courses/:courseId/overview`、`/teacher/courses/:courseId/edit`、`/teacher/classrooms`。
  - 班级页服务端读取首批课程，显式指定的课程未命中首批时再请求 `GET /api/courses/:id`。已选课程不在已加载分页时，`CreateClassroomForm` 也可经浏览器 API 客户端和 BFF 补读详情。两处补读核对响应 `id` 和 `createdBy`，选项使用 `code` 和 `name`。教师点击「加载更多课程」时，表单请求 `GET /api/courses` 的下一页。
  - 注意：课程总览请求参数见 [Backend DTO](./handoff-backend-dto-cheatsheet.md#课程总览)，页面交互由 Route Map 维护。
- 课程创建/编辑：`CreateCourseForm`、`EditCourseForm` -> `/api/proxy/courses*` -> `POST/PATCH /api/courses*`。
  - 调用页面：`/teacher/courses*`。
  - 注意：`courseLabel` 值域来源仍由前端统一候选和后端 DTO 校验共同约束。
  - 普通课程列表和班级内嵌课程摘要直接读取可选的 `courseLabel`。课程详情和课程总览核对正式枚举，包含“未分类”。分类未改省略，明确清空发送空串。创建不发版本，201 核对完整课程、当前教师、ACTIVE、初始版本 0 及创建内容。
  - 课程编辑详情在 API 适配边界要求 `name`、`term` 为字符串，按服务端原文交给表单。
  - 编辑仅在比较净变化时移除 code/name/term 的 CR 和 LF（不插入空格），code 再按既有 trim 语义比较，name/term 保留首尾空格；等价字段省略。转换不写回详情或请求，实际改动沿用既有序列化，name/term 按当前输入原文发送。
- 课程生命周期：`CourseLifecycleActions` -> `/api/proxy/courses/:id` -> `PATCH/DELETE /api/courses/:id`。
  - 调用页面：`/teacher/courses`。
  - 删除只在 HTTP 409 且正文根 `code` 精确为 `COURSE_NOT_EMPTY` 时展示非空课程专用提示。删除资格由后端判定。
- 班级列表与详情：Server pages -> `/api/proxy/classrooms*` -> `GET /api/classrooms*`。
  - 调用页面：`/teacher/classrooms*`。
  - 列表读取顶层分页，详情使用根对象。列表行和详情均读取 `id`、关联 `courseId` 和允许省略的正式 `course` 摘要。
- 班级创建/编辑：`CreateClassroomForm`、`EditClassroomForm` -> `/api/proxy/classrooms*` -> `POST/PATCH /api/classrooms*`。
  - 调用页面：`/teacher/classrooms*`。
  - 创建仅发送 `courseId/name`，允许本人归档课程。201 核对完整班级、所选课程、当前教师、班名、ACTIVE 和初始版本 0。资料 PATCH 仅发送班名原文及起点版本。
  - 班级编辑详情在 API 适配边界要求 `name` 为字符串，按服务端原文交给表单。
  - 编辑仅在 HTTP 400 的正文根 `message` 完整匹配后端归档文案时提示归档限制。
- 班级生命周期：`ClassroomLifecycleActions` -> `/api/proxy/classrooms/:id` -> `PATCH/DELETE /api/classrooms/:id`。
  - 调用页面：`/teacher/classrooms`。
  - 删除只在 HTTP 409 且正文根 `code` 精确为 `CLASSROOM_NOT_EMPTY` 时展示非空班级专用提示。Enrollment 历史由后端判定。
- 班级成员：`members/page.tsx`、`RemoveStudentButton` -> `/api/proxy/classrooms/:id/students*`。
  - 对应后端：`GET /api/classrooms/:id/students`、`POST /api/classrooms/:id/students/:uid/remove`。
  - 成员行读取 `id/name/email/studentNo/status/joinedAt/enrollmentVersion`，缺姓名用 email，损坏行导致列表加载失败。仅 ACTIVE 行可移出，归档班级同样可管理。只提交确认行的关系版本作为 `expectedVersion`，201 核对班级、教师和独立的班级版本，以及 `enrollment` 的目标学生 `userId`、REMOVED 和递增后的关系 `version`。关系缺失不能推断移出成功。

### 3.3 Teacher 任务 / 提交 / 反馈

- 任务模板列表：`/teacher/tasks/page.tsx` -> `/api/proxy/learning-tasks/tasks?...` -> `GET /api/learning-tasks/tasks`。
  - 列表读取顶层分页和每个 `items[]` 元素，详情和写回执读取根对象。完整模板均读取 `id`、作者 `createdBy` 和必填 `version`。版本只接受 0 至 `Number.MAX_SAFE_INTEGER` 的安全整数，不补缺省值，不从时间推算。课堂发布候选读取同一模板的版本。发布后的课堂实例独立使用自身版本，冻结的教学快照不另取版本。
  - 完整模板使用正式 `updatedAt/createdAt`。当前页按 `scope` 排序，`mine` 最近更新优先，`shared` 已发布优先，`all` 本人模板优先。排序职责见 [Component Map](./handoff-frontend-component-map.md#9-shared-lib--pure-modules)。编辑和显式刷新只采纳合法且未早于已接受版本的回执或详情。
  - 普通模板列表和课堂发布候选的 `description` 必须为字符串，适配时保留首尾空白、换行和缩进。
  - 注意：`scope/courseLabel/status/knowledgeModule/difficulty/page` 由 URL 驱动并透传后端。模板列表与课堂候选页忽略旧 URL 的 `stage`，筛选、分页和回跳链接不再携带它；后端参数合同见 [DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md#learning-tasks)。
  - 难度筛选与下述模板写入选项分开：字段名“任务难度”，选项为全部难度（UI `""`，请求省略）、基础 `easy`、进阶 `medium`、挑战 `hard`，复用共享三档目录；不提供未设置/其他筛选。`parseDifficultyFilter` 只接受准确单个标准值，非法 URL 值（含数组）按全部显示且不传后端，后续筛选及分页导航移除非法值；不据此清洗存储或展示值。模板 SSR、筛选控件及外层实际分页链接使用规范化难度，筛选变更回第1页，保留其他条件和 fromClassroomId，编辑 returnTo 保留当前列表条件；清空筛选包含难度并沿用既有 scope 重置规则。
- 任务模板创建：`CreateLearningTaskForm` -> `/api/proxy/learning-tasks/tasks` -> `POST /api/learning-tasks/tasks`。
  - 保存草稿与直接发布各发一次 POST，指定 `DRAFT` 或 `PUBLISHED`，不传版本。须收到 HTTP 201 的完整根对象，确认合法模板 ObjectId、当前教师 `createdBy`、请求状态和 `version: 0` 后才重置表单并刷新列表。ObjectId 比较忽略大小写。回执身份复查暂不可用时隐藏输入，待重新确认原账号及本人列表访问权限后恢复。结果未确认时保留输入，显式核对只读取列表，不自动重发。
  - 创建、编辑、模板详情及创建和更新回执要求描述含非空白内容，并保留合法描述原文。创建表单不发送 `aiContextRefs`，回执保留可投影的合法引用，该字段不参与创建成功确认。
- 任务模板编辑/生命周期：`EditLearningTaskForm` -> `/api/proxy/learning-tasks/tasks/:id*`。
  - 对应后端：`GET/PATCH /api/learning-tasks/tasks/:id`、`POST /publish`、`POST /archive`。
  - 教师模板列表、详情、写入回执与发布候选使用正式响应的可见性。可见性标签和编辑初值直接使用合法的 `PRIVATE | SHARED`。可见性值域见 [Backend DTO Task template](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family)。
  - 内容 PATCH 用 JSON 提交完整编辑起点的 `expectedVersion` 及有净变化的业务字段，不传状态或字段原值。没有净变化时不发请求。HTTP 200 回执须确认同一模板、作者、原状态、准确下一版本及实际提交字段的规范化结果。
  - 发布（`DRAFT → PUBLISHED`）和归档（`PUBLISHED → ARCHIVED`）分别确认，仅向对应 POST 提交 JSON `{ expectedVersion }`，版本取自确认时的已保存记录。HTTP 201 回执须确认同一模板、作者、目标状态及准确下一版本。存在修改或无效输入时须先保存或明确放弃，保存后不连发动作。
  - 可信回执整体成为新起点。同一访问者和模板的读取不允许版本倒退。有待保护输入时，较新记录触发核对，不自动合并。只有 HTTP 409 且根 `code` 为 `RECORD_VERSION_CONFLICT` 才按整条记录冲突处理。账号变化、权限或可见性拒绝、生命周期状态限制、字段及 ZIP 校验分别处理，见 [Backend API Learning Tasks](./handoff-backend-api-map.md#learning-tasks)。
  - 版本冲突或状态限制时，保留起点和输入，显式 GET 最新详情并复核访问、账号、目标、作者、状态和版本。网络异常、HTTP 5xx、成功状态或回执不符、身份暂不能确认时，保留待核对状态。独立读取不补判上次写入成功。可编辑时由教师选择采用最新记录或保留原稿供参考并基于最新记录重新编辑。已归档仅供查看和复制原稿。后续写入须主动发起，发布或归档须重新确认。
  - 仅在比较时，标题和知识模块移除 CR/LF 后 trim。描述将 CRLF 和单独 CR 视为 LF，除此之外逐字比较。可编辑的 notes 同样统一换行后按既有 trim 语义比较。描述真实改动仍发送输入原文，评阅文字仍按既有 trim 口径序列化，以 `{notes: …}` 或清空用的 `{}` 替换。未改 notes 时省略整个 `rubric`。未改的课程分类或可见性省略，从具体分类改为未分类发空串，对应后端移除持久化字段。
  - 教师模板详情和编辑回执校验描述、引用和分类，普通列表直接读取可选分类。正式响应的资料引用逐项投影 `archivePath` 和 `entryPaths`，手写 JSON 仍拒绝未知键。编辑仅在引用语义改变时发送完整数组，显式 `[]` 清空。省略 `rubric` 的保存以及发布、归档不因其 `notes` 类型否定成功。显式提交文字或清空则按原始回执的键和值精确核对，不靠展示 mapper 确认空对象。显式提交引用须与回包的完整有序数组相符，省略引用时采用回包中的最新合法引用。完整字段、验证与快照合同见 [Backend DTO ZIP 资料引用配置](./handoff-backend-dto-cheatsheet.md#zip-资料引用配置)。课堂公开接口及学生消费不补取教师模板资料。
  - `difficulty` 的写入 UI 有四种状态，由 `lib/learning-tasks/difficulty.ts` 维护。缺省及 `""` 对应未设置，`easy`、`medium`、`hard` 对应基础、进阶、挑战。创建未选时省略字段，选定时发送英文值。编辑未改难度时省略，明确清空发送 `difficulty:""`，编辑回执核对实际发送的难度。成功创建后重置难度，编辑成功按正式响应同步，失败保留草稿。后端写入约束见 [Task template DTO](./handoff-backend-dto-cheatsheet.md#task-template-dto--response-family)。
  - 当前模板从响应顶层读取可省略的 `difficulty`，保留三档或空串的原值及 raw 引用。表单只读、模板列表、发布选择及师生课堂详情复用同一套标签。师生课堂详情继续读取实例发布时冻结的原字符串，历史非标准字符串显示为未设置。难度只用于教学定位，不影响评阅标准或统计校正。
- 班级发布候选：`PublishClassroomTaskForm` -> `/api/proxy/classrooms/:id/publishable-task-templates`。
  - 对应后端：`GET /api/classrooms/:id/publishable-task-templates`。
  - 顶层分页 `{ items, total, page, limit }`。每项读取模板自身的 `id`、`version`、正式状态、教学原文、难度及可空 `publisher`。候选仅取后端返回的本人私有及可见共享已发布模板，保留课程分类优先的返回顺序。已布置到本班的模板由后端排除，撤回仍占用同班模板位置，物理删除后以新候选为准。
  - 候选 DTO 不提供 `rubric`、`aiContextRefs`，不能据此判断模板没有评阅标准或资料引用。评阅标准提示到模板详情核对。
  - 进行中班级首次 SSR 和加载更多使用同一规范化 `courseLabel`、`onlyMine`、`knowledgeModule`、`difficulty`，归档班级跳过候选读取。按去重前条数和正式分页判断能否继续，展示按模板 ID 去重。切换筛选后同步新结果的页码、总数和页大小，旧加载的成功、失败及结束处理均失效。加载失败可显式重试。
  - 选择绑定当时的模板 ID、版本和候选内容。筛选或翻页后原候选尚未加载时保留原选择和发布设置，不允许直接发布。同 ID 版本变化须核对并重新选择，即使内容相同也不自动换版。见 [Component Map](./handoff-frontend-component-map.md#5-teacher-交互组件)。
- 班级任务实例：`/teacher/classrooms/:id/tasks/page.tsx`、`lib/learning-tasks/classroom-task-publish.ts` 和 `lib/classroom-task-version.ts` -> `/api/proxy/classrooms/:id/tasks*`。
  - 对应后端：`GET/POST /api/classrooms/:classroomId/tasks`、`GET/PATCH/DELETE /api/classrooms/:classroomId/tasks/:classroomTaskId` 及 `PATCH /api/classrooms/:classroomId/tasks/:classroomTaskId/status`。
  - 列表各项、详情及 POST、PATCH 成功回执按完整实例读取。根 `id` 映射为 `classroomTaskId`，`version` 为实例自身版本，`classroomId`、`taskId` 为关联，`status` 为实例状态。核对正式日期、`settings`、`createdBy`、`taskPublisher` 及嵌套 `task`。列表核对班级，详情同时核对班级和实例。合法 ObjectId 比较忽略大小写，保留原值。列表摘要保留实例版本，看板、报表等局部投影不因此要求版本。
  - 教学内容、评阅标准和 `task.difficulty` 取发布快照，`task.status` 表示来源模板资产状态。后端选定快照后模板可能更新、归档或改变可见性，不据此否定可信发布回执或另查实时模板回填快照。普通详情仍展示归档模板状态。学生或教师可在提交详情主动申请 AI 反馈。
  - 发布 POST 只发送所选模板 `taskId`、取自该次选择的 `expectedTaskVersion`、明确的 `settings.allowLate` 和可选 ISO 截止 `dueAt`，不传教学内容、难度、AI 策略或新实例版本。要求 201、新实例 ID、目标班级及模板、`createdBy` 为本次教师、`ACTIVE`、实例版本 0、迟交值一致。截止按同一时刻核对，无截止时请求和回执均省略。班级版本不参与发布或实例写入。
  - 设置 PATCH 仅限 `ACTIVE`、`CLOSED`。以打开编辑器时的实例版本为 `expectedVersion`，另传有净变化的顶层 `dueAt`、`allowLate`。清空截止传 `null`，回执应省略截止。未修改本地分钟时省略截止并保留原始精度。非法日期或无净变化均不发送。后端匹配版本但设置无变化时允许返回原版本。
  - 状态 PATCH `/status` 仅传确认时的实例 `expectedVersion` 和目标 `status`。`ACTIVE` 与 `CLOSED` 可互转，均可撤回至终态 `RECALLED`。关闭与撤回均保留历史，撤回退出过程性评价。
  - 两种 PATCH 的实际变更均要求 200、同班同实例、模板关联及创建人不变、实例版本恰好加一。设置保存须保持原状态，核实所改值和未改设置。状态变更须达到目标状态并保持原设置。
  - 三种状态均可独立确认 DELETE，唯一 Query 为 `?expectedVersion=<确认时的实例版本>`，使用规范十进制，无 Body。要求 200 和 `{ ok: true, id, version }`，核对实例 ID 和删除前版本。仅删除返回 409 且根 `code=CLASSROOM_TASK_NOT_EMPTY` 时提示作品或 AI 作业引用，保留实例和发布提示。资格由后端判定，见 [Backend API](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)。
  - 仅 409 且根 `code=RECORD_VERSION_CONFLICT` 表示版本冲突，发布对应模板，设置、状态和删除对应实例。`PAGE_ACCOUNT_MISMATCH`、401/403、普通 409 独立处理。班级已归档、模板不再可发布、同班重复发布及不允许的状态动作可返回 400，资源不可见或已删除可返回 404。
  - 写入带预期账号头。版本冲突或结果未知保留原操作依据并暂停重发。网络中断、可能已受理的超时、5xx、非预期成功状态或无法核实的回执均不确认成功。显式核对验证原访问及账号，不带写入账号头。发布复读候选和任务列表后须重新选择，实例复读同班同实例详情后主动重新编辑或确认。核对失败可重试读取。候选消失、列表缺项、值或版本恰好吻合及详情 404 均不能补判成功。
  - 删除成功后按正式列表和总数刷新，越界时回到有效页，进行中班级同时刷新候选。撤回成功按回执更新保留的实例行。
  - 开放实例的迟交缺省和显式 `true` 同样允许迟交，显式 `false` 保留截止限制。教师窗口和学生表单使用同一规则，班级、实例状态和参与资格优先。非法设置走已有读取失败。
  - 课堂实例列表、详情及学生任务详情校验正式日期字符串 `publishedAt`。`dueAt` 省略表示无截止，看板和导出保留各自约定的 `null`。学生任务详情日期无效时，在显式重试取得合法响应前暂不展示提交表单。
  - 班级页面的 difficulty 只作用于待发布候选，已发布课堂任务请求不带该参数；已发布任务的分页链接保留规范化候选难度，避免翻页丢失候选条件。
- 课堂任务工作区名称：现有 Server `tasks/:classroomTaskId/layout.tsx` 经固定 SSR origin、请求内 Cookie/BFF 与 `no-store` 并行读取 `GET classrooms/:classroomId` 和 `GET classrooms/:classroomId/tasks/:classroomTaskId`，分别由 `toClassroomDetailResponse`、`toClassroomTask` 提取展示名称；任务标题沿用课堂实例正式投影，不另查当前模板。两项辅助读取各自有限超时、独立降级为明确占位，不替换 children 或子页主体错误处理。
- 课堂任务提交列表：`submissions/page.tsx` -> `/api/proxy/classrooms/:cid/tasks/:ctid/submissions`。
  - 对应后端：`GET /api/classrooms/:classroomId/tasks/:classroomTaskId/submissions`。
  - 只按 `classroomTaskId` 读取，使用根对象的 `items/total/page/limit`。行标识、作品详情和批阅链接使用作品 `id`，保留课堂导航参数。响应保留正式 `student.id`，行展示使用 `student.name/submittedAt/aiFeedbackStatus/feedbackCount/attemptNo`。分页或展示所需字段不合规时进入列表加载失败，合法空页、可空姓名及零反馈按原样使用。
- 师生作品详情、页内 AI 刷新与新增教师反馈的显式核对共用 `readSubmissionWithFeedback`，经 `/api/proxy/learning-tasks/submissions/:id/with-feedback` 读取同一服务端快照的 `detail` 和 `feedback` 数组。学生独立核对用 `GET /api/learning-tasks/submissions/:id`，与编辑成功回执一样从根对象读取完整详情。额外的 `data` 或 `submission` 不参与取值。公开形状见 [Backend DTO](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)。
  - 共用 mapper 分别读取作品 `version`、判定编辑资格时的实例 `classroomTaskVersion` 和内容 `contentRevision`。三者均须为非负安全整数，可为 0，不互推或另取实例版本。核验作品、学生、实例与任务的 ObjectId、尝试编号、非空白标题、完整源码和字符串 `content.submissionNote`（允许空串）。`language` 和 `content.language` 原值须一致。保留已有声明、正式 `submittedAt`、布尔 `isLate`、非负安全整数 `lateBySeconds`、最近修改、评阅时间、编辑资格和 AI 摘要。缺失必需字段或关联错误进入读取失败。列表行、历史尝试和反馈预览沿用各自投影。
  - Server 首开与错误页重试在数据读取后核对页面角色。页内读取后用 `users/me` 复核账号及角色。学生须为作品本人，教师按教师身份读取。教师返回课堂任务、返回作品列表及量规辅助读取均使用 URL query 的 `classroomId` 和详情的 `classroomTaskId`。学生返回导航沿用 URL query 上下文，导航参数不提供写入依据。
  - 独立 `GET /api/learning-tasks/submissions/:id/feedback` 返回裸数组，组合响应使用 `feedback` 数组。师生共用完整反馈适配，逐行校验 ID、作品关联、来源、严重级别、正文、建议、标签、可选评分及创建和更新时间。`TEACHER` 必须有合法 `createdBy` 及该条反馈自身的 `version`（非负安全整数，可为 0），`AI` 可省略作者，不要求版本。正文和建议保留原文，建议可缺省或为空串，显式 `null` 非法。空数组表示暂无反馈，任一坏行使整次读取失败。字段定义见 [Backend DTO Feedback](./handoff-backend-dto-cheatsheet.md#feedback-dto--response-family)。
  - 新增教师反馈 POST 仅以撰写起点确认的作品 `contentRevision` 作为 `expectedRevision`，同时发送 `source: "TEACHER"`、严重级别、正文及可选建议。INFO 或未选问题标签时省略 `tags`，WARN、ERROR 可提交具体标签。`201` 返回新反馈（版本 0）或等价已有反馈（原 ID、原创建时间、实际更新时间和版本，版本可大于 0）。`409 SUBMISSION_REVISION_CONFLICT` 须重新核对作品。评阅固定与等价判断见 [Backend Service Card 08](./handoff-backend-service-map.md#service-card-08)。
  - 本人历史反馈 PATCH 用打开编辑器时该反馈的 `version` 作为 `expectedVersion`，另发严重级别、正文、建议及问题标签中有净变化的字段。无变化不请求。未改正文即使仅含空白也原样保留，主动清空建议发 `suggestion: ""`。标签按集合比较，清空发 `tags: []`，只改标签不附带严重级别。改为 INFO 时省略 `tags`，服务端同次清空。两种反馈写入均不发送作品业务版本或课堂实例版本。
  - 即时与延迟回执均须匹配操作的成功状态（POST `201`、PATCH `200`）和完整教师反馈，核对本页作品、当前作者、反馈 ID、版本、正式时间及全部业务结果。建议缺省不同于空串，评分缺省不同于零分。标签按集合核对，缺省或空数组表示无标签。PATCH 还须匹配目标 ID 和原创建时间，版本恰好为编辑起点的下一版，未修改字段保持原值，改为 INFO 时确认标签已清空。
  - 写后身份暂不可确认时，在原访问内复核原教师、作品及对应反馈。已有可信回执时，复读版本不得低于回执，等版须核对业务结果，更高版本可有后续改动。原写入已成功与页面展示最新版本分别判断。回执丢失或无法核验时保留草稿并提供显式核对，仅凭复读的内容或版本吻合不能补判成功。
  - POST 命中由作品、来源、严重级别和正文组成的复合唯一键后，回查无匹配记录、作者不同或无法确认已有反馈与本次业务内容等价时，均可能返回同一公开冲突消息「已有反馈与本次内容不同，请核对反馈列表后再继续。」前端提示核对最新反馈列表，不进一步推断具体原因。PATCH 撞键时返回「该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。」前端提示核对已有反馈后修改当前反馈。两者均无专属公开 code，前端按写入操作、HTTP `409` 和响应根 `message` 完整匹配，保留草稿，不自动重发。
  - 历史反馈 PATCH 仅以 HTTP `409` 和根 `code=RECORD_VERSION_CONFLICT` 识别整条反馈版本冲突。保留编辑起点与原稿并暂停保存，独立读取同一作品的反馈列表，核对账号、作者及反馈身份。重新编辑从最新正式记录开始，不合并、不重发。对当前 INFO 添加问题标签的 `400` 是明确业务拒绝，其他 `409` 分别处理。
  - 新增反馈的非法标签提示只匹配 HTTP 400 的正文根 `message`，要求与后端公开文案完整相同。

- 教师提交页的可选评阅标准：在权威 detail/feedback 成功后，使用上下文 classroomId 与 detail 的权威 classroomTaskId 经 BFF 读取 `GET /api/classrooms/:classroomId/tasks/:classroomTaskId`，复用 `toClassroomTask`。响应班级、实例和模板身份均核对通过后展示实例投影 rubric。无上下文、读失败或不匹配时提示从任务详情核对，保留已保存作品和反馈表单。

### 3.4 Student 学习链路

- 学生看板：`student/dashboard/page.tsx` -> `/api/proxy/classrooms/mine/dashboard` -> `GET /api/classrooms/mine/dashboard`。
  - 看板使用顶层分页和各项内的 `classroom/tasks`。任务完成徽章取 `completionStatus` 的状态及来源，最新作品使用 `myLatestSubmission` 的作品 ID 和 AI 状态。无作品时 `myLatestSubmission` 为 null。
  - 历史及时间可见性分别取正式 `isHistorical` 与 `studentVisibilityStatus`。看板与任务详情共享完成徽章的状态及来源校验。无可采纳结论显示“暂无结论”，正式 `NO_FEEDBACK` 可同时有反馈记录。
- 加入班级：`JoinClassroomForm` -> `/api/proxy/classrooms/join` -> `POST /api/classrooms/join`。
  - 普通加入只提交规范化的 `joinCode`。仅 HTTP 409、根 `code=ENROLLMENT_REJOIN_REQUIRED`、有效 `classroomId` 和 `enrollmentVersion` 允许确认。原学生明确同意后提交原加入码、该班级 ID 和该关系版本作为 `expectedVersion`。旧确认冲突后须重新主动发起。
  - 201 核对 ACTIVE 班级、加入码、班级版本及当前学生的 ACTIVE 关系。首次关系版本为 0，已有关系可为非零；确认重新加入还须核对目标班级与关系版本递增。归档、不可见和账号变化分别处理，看板缺项不能推断先前结果。
- 学生任务详情：`student/classrooms/:cid/tasks/:ctid/page.tsx` -> `/api/proxy/classrooms/:cid/tasks/:ctid/my-task-detail`。
  - 对应后端：`GET /api/classrooms/:classroomId/tasks/:classroomTaskId/my-task-detail`。
  - 核对学生、班级、课堂实例及 `classroomTask.taskId` 与冻结内容 `task.id` 的关联。`classroomTask.version` 为必需的实例版本，缺失或非法时读取失败，暂停提交。`task`、`latest`、历史行及反馈预览无此要求。
  - `task.title` 须非空白，描述和知识模块按冻结快照原文展示。历史按 `createdAt` 倒序，使用正式尝试编号，不改变 `latest` 或 `completionStatus`。提交资格结合 `participationStatus` 的 `readOnly`、`canSubmit`、班级和实例状态及截止规则。已过截止时间且禁止迟交时不可提交，省略 `allowLate` 表示允许迟交。模板归档和冷却不改变参与状态。`canRequestAiFeedback` 仅用于提示，实际申请见 [AI Feedback 请求](#35-ai-feedback--报表--导出)。
  - 学生任务详情页默认开启 AI 反馈预览（`includeFeedbackItems` 为 `true`），将解析后的 `includeFeedbackItems` 和 `feedbackLimit` 显式传给后端。`my-task-detail` GET 省略 `includeFeedbackItems` 时默认关闭，仅字符串 `"true"` 启用。`feedbackLimit` 前后端均默认 `5`，页面档位为 `3`、`5`、`10`、`20`。参数合同见 [Backend DTO](./handoff-backend-dto-cheatsheet.md#my-task-detail--ai-feedback-summary-family)。每次提交只展示自己的精简 `submissions[i].feedbackItems` 中来源为 `AI` 的条目，展示严重级别、正文、可选建议及问题标签，保留服务端顺序与原文。开启时空数组表示零条，关闭时允许省略数组。历史行的 AI 状态按正式枚举展示。
  - 基础信息难度直接读取正式响应的 `viewModel.data.task.difficulty`，复用上述共享显示规则；沿用后端 task 投影，不查询实时模板补值。
- 学生提交：`SubmissionForm` -> `/api/proxy/classrooms/:cid/tasks/:ctid/submissions`。
  - 对应后端：`POST /api/classrooms/:classroomId/tasks/:classroomTaskId/submissions`。
  - 首提和后续尝试均以草稿起点的 `my-task-detail.classroomTask.version` 作为 `expectedClassroomTaskVersion`，另一个请求字段为完整 `content`（`codeText`、`language`、`submissionNote` 原文）。说明最多 20,000 个 Unicode 码点。创建不推进实例版本，不触发 AI 申请。
  - 只有 201 才核验响应根对象中的有效作品 ID、原学生、实例及任务、实际发送的完整内容、正安全整数 `attemptNo`、首次提交时间与迟交事实。作品版本及内容版本均为 0，最近修改时间、修改迟交标记和评阅时间均为 null，状态为 `SUBMITTED` 和 `NOT_REQUESTED`。不推算下一编号，不要求回执带实例版本或 AI 详情。确认后锁住表单，只导航到该作品。
  - 结果未知时，本页确认须主动复读原学生、班级、实例和任务的正式历史，按规范化的 ObjectId 集合与本页展示核对，顺序和大小写不限，双方真实空历史也可确认。历史不完整、读取失败或不一致时不可在本页确认。历史核对不能证明创建结果，也不能代替实例版本变化后的规则确认。
  - 最终资格由后端判定。区分班级归档、实例关闭或撤回、`403 LATE_SUBMISSION_NOT_ALLOWED` 和 `429 SUBMISSION_COOLDOWN_ACTIVE`。冷却提示沿用公开的冷却窗口与剩余等待时间，不自行设定窗口或自动重试。
- `student/submissions/:id/page.tsx` 走 [师生共用的作品与反馈组合读取](#33-teacher-任务--提交--反馈)。学生提交详情仅在处理中或已安排重试时发起状态驱动的组合刷新。
  - `EditSubmissionForm` 经同源 BFF 调用 `PATCH /api/learning-tasks/submissions/:id`。学生本人仍有资格的较早尝试也可编辑。请求只发 `expectedVersion`、`expectedClassroomTaskVersion` 和完整 `content`。前两项分别来自编辑起点同一份详情的 `version` 和 `classroomTaskVersion`。取消或无净变化不写入。仅比较时将 CRLF、CR 与 LF 视为等价。未改字段取起点原文，语言保留原值（含自定义值和纯空白），清空说明发空串。
  - 有净变化的 200 回执须与原作品、学生、课堂实例和任务一致，作品版本与内容版本各恰好加一。核验实际发送的内容、未变的尝试编号、首次提交时间与迟交事实、已有 AI 声明以及有效的修改时间和修改迟交标记。实例版本不得低于起点。受理后课堂规则可能变化，允许实例版本推进且已不可编辑。采用回执的完整详情和当前资格，保留已接纳的反馈，随后组合刷新。
  - 学生新建和编辑只按 HTTP 409 且根 `code=RECORD_VERSION_CONFLICT` 识别整条记录冲突。新建对应实例，编辑需复读后核对作品及实例。账号变化、权限拒绝、资源不可见和其他业务冲突分别处理。已进入评阅及作品状态无效按 409 根 `message` 完整匹配。PATCH 资格拒绝保留原稿，详情读取确认无权访问则结束原会话。
  - 版本变化、冲突或回执无法确认时保留编辑起点及原稿，暂停保存，显式复读本人作品。可编辑时由学生放弃原稿或从最新记录重新编辑，不合并旧输入。读取不补判此前写入成功，不重发请求。

### 3.5 AI Feedback / 报表 / 导出

- 师生在 `SubmissionAiReview` 主动申请 AI 反馈，`requestSubmissionAiFeedback` 经页面请求客户端调用 `/api/proxy/learning-tasks/submissions/:id/ai-feedback/request`。
  - `POST /api/learning-tasks/submissions/:submissionId/ai-feedback/request` 只发 `expectedRevision`，取实际展示并确认的已保存作品 `contentRevision`（可为 0）。请求不带未保存输入、作品业务版本、实例或反馈版本。须有完整可信详情、`aiFeedbackStatus=NOT_REQUESTED`、`aiReview.canRequest=true` 及当前写入许可。内容版本改变且仍有申请资格时，须先确认已查看新版，再主动申请。仅业务版本改变无需重新确认。
  - 仅 HTTP `200` 且精简回执匹配目标 `submissionId`、有效 `jobId` 和正式 `status`（`PENDING`、`RUNNING`、`SUCCEEDED`、`FAILED`、`DEAD`）才能确认已有 Job 并关闭申请入口。`aiFeedbackStatus` 不代替 `status`。已有 Job 幂等返回，不能推断新建、重新排队或已生成反馈。完整状态、摘要与 AI 反馈待[组合读取](#33-teacher-任务--提交--反馈)更新，不沿用申请前的资格或用量。
  - 师生共用 `lib/learning-tasks/ai-review.ts` 的 `toAiReview` 适配及 `SubmissionAiReview` 展示后端用量摘要。完整详情要求 12 项均存在，每项为非负安全整数或显式 `null`。合法零显示“0”，未知显示“未知”。公开字段、计算值含义和包含关系由 [Submission DTO](./handoff-backend-dto-cheatsheet.md#submission-request--response-family) 维护。
  - AI 申请的内容版本冲突按 HTTP `409` 和根 `code=SUBMISSION_REVISION_CONFLICT` 识别。账号变化、整条记录冲突及其他拒绝分别处理。申请被拒绝不等同于作品读取权限失效。首次固定评阅推进作品业务版本，内容版本不变。已固定但无 Job 时学生仍不能编辑，核对后按正式资格决定能否主动申请。
  - 显式刷新、轮询和页面恢复按当前访问、账号、作品及操作顺序接纳完整结果。作品、内容和实例版本分别不得倒退，首次评阅已固定后不能回到可编辑状态。同版本允许更新资格、AI 状态及反馈。普通详情与核对均在转换前校验 `failure`、`requestBlockReason`、`nextRetryAt` 及用量字段的可空合同。
  - 网络异常、超时、5xx、回执不符或写后身份暂不可确认时保留待核对状态。只有事后主动发起的完整组合读取通过目标及身份核验，并解除相应写入保护，才能据当前事实重新判断资格。单独恢复账号、普通刷新和自动轮询均不能解锁，核对不补判原请求成功、不自动重发。操作协调见 [Component Map](./handoff-frontend-component-map.md#7-student-交互组件)。
- 教师班级看板：`dashboard/page.tsx` 使用 `GET /api/classrooms/:classroomId/dashboard` 的 `classroom/summary/archiveSuggestion/tasks`。每行 AI 数据读取该行的 `aiFeedback`。合法空任务列表与零值按正式响应展示。`archiveSuggestion` 必须为对象并包含布尔 `suggested`，其余子字段可为 `null`。
- 班级周报：`weekly-report/page.tsx` -> `/api/proxy/classrooms/:id/weekly-report`。
  - 对应后端：`GET /api/classrooms/:classroomId/weekly-report`。
  - 读取正式 `classroom/window/generatedAt/progress/atRisk/aiHealth/topTags`。学生总数取 `progress.studentsCount`，零值和空榜按正式响应展示。保留 `24h` 链接和现有窗口选项。窗口和字段合同见 [Backend DTO](./handoff-backend-dto-cheatsheet.md#weekly-report)。
  - 周报计数使用非负安全整数，比例沿用后端的小数单位并按百分比展示。
- 课程总览：`courses/:courseId/overview/page.tsx` -> `/api/proxy/courses/:courseId/overview`。
  - 对应后端：`GET /api/courses/:courseId/overview`。
- 学习轨迹 / 课堂复盘 / AI 指标：三件套 Server pages -> `/api/proxy/classrooms/:cid/tasks/:ctid/{learning-trajectory,review-pack,ai-metrics}`。
  - 对应后端：三个课堂任务聚合接口。
  - 学习轨迹使用顶层课堂与实例 ID、`window/items/page/limit/total`。使用正式 `studentId` 作为学生行的标识，页面按正式 `student` 资料展示。正式 `studentName` 投影仍保留。无提交、空尝试明细和可空有符号趋势保留。尝试的全来源 `feedbackCount` 与 AI 专属 `feedbackSummary` 分开读取。
  - 课堂复盘和讲评摘要共用正式 `overview/commonIssues/examples/studentTiers`。复盘分布读取 `0/1/2/3plus`，提交率与 `overview.ai.successRate` 沿用后端的小数单位。`commonIssues` 仅含按标签出现次数统计的 `topTags` 和按反馈条数统计的 `topSeverities`。样例保留反馈与提交 ID、尝试次数、严重级别、来源、正文、可选建议、主标签、命中标签和全部标签。保留零值、空组与正式未知学生。
  - 复盘样例的 `message` 按原值读取，长度至少为 1，允许纯空白。卡片压缩和截断正文，处理后没有可见文字时在正文处显示「正文仅含空白字符」。`primaryTag` 是主标签，其他命中标签按 `matchedTags` 原序排除主标签后展示。`tags` 保留原反馈的全部标签。
  - 学习轨迹的尝试明细与课堂复盘的反馈示例均展示正式作品编号，已有条目的编号非法时进入加载失败。
  - AI 指标状态分布只使用 `summary.jobs` 的五项状态，`total` 用于总数。标签和错误分别来自 `feedback.topTags` 与 `errors`。保留零作业、`avgLatencyMs: null`、小数均值与空标签。反馈总数大于零时仍展示指标。
- 过程性评价 JSON：`process-assessment/page.tsx` -> `/api/proxy/classrooms/:id/process-assessment`。
  - 对应后端：`GET /api/classrooms/:classroomId/process-assessment`。
  - 学生行和分页从顶层 `items/page/limit/total` 读取。核对响应的 `classroomId/window`，班级比较使用 ObjectId 身份。页码接受有限正整数，limit 为 1～100，total 为非负安全整数。保留零分、短页及合法大页码空页。越界空页提供返回有效页的入口。
  - 评价直接使用正式 `generatedAt` 和 `rubric`。计数为非负安全整数，覆盖率与评价权重沿用后端的小数单位，得分沿用后端量表，反馈均值保留小数。
  - 页头名称辅助读取一次 `GET classrooms/:classroomId`，与现有加载并行，经 `toClassroomSummary` 核对请求班级后取名。辅助读取失败或响应错班时显示班名占位，已确认的成绩、分页和 CSV 继续可用。评价主体错班进入整页加载失败。
  - window 适配：前端接受 `term | 7d | 30d | all`，其中 `term` 仅用于旧链接兼容并可传给后端；`24h` 与其他未知或非法值统一通过现有 query parser 规范化为默认 `all`。JSON 与 CSV 共用同一解析后的 window。
  - `excludedTaskIds` 支持逗号分隔和重复参数，有效 ObjectId 转小写并按首次出现去重。候选选中状态、暂未加载的已选项、评价 JSON、分页和 CSV 使用同一身份。非法非空值沿用后端拒绝。前端直接消费后端任务维度指标（`iteratedTasksCount/aiRequestedTasksCount/aiSucceededTasksCount/avgWarnItems`）。
- 过程性评价 CSV：`process-assessment/page.tsx` -> `buildProxyPath("classrooms/:id/process-assessment.csv")`。
  - 对应后端：`GET /api/classrooms/:classroomId/process-assessment.csv`。
  - “下载全班 CSV”继续走 `/api/proxy/**`，固定传 `scope=all`，使用页面解析后的 `window` 和 `excludedTaskIds`，不携带页面 `page` 或 `limit`。
- AI 反馈介入成效分析主页使用 `/api/proxy/classrooms/:id/ai-learning-analytics/report`。根对象提供完整的 `overview`、`students`，两区分别复用独立概览和学生列表适配器。两区由服务端的同一上下文生成，用概览核对本次请求的班级、窗口和排除任务范围。班级 ID 按 ObjectId 比较。学生区使用请求中的页码、页大小和筛选构造查询。正式学生分页接受有限正整数页码和 1～100 的整数 `limit`。保留筛选前的 `activeStudentsTotal`、筛选后的 `total`、短页和越界空页。
  - 正常只发一次分析 GET，课堂任务候选独立读取。分析 URL 支持逗号分隔和重复的 `excludedTaskIds`；有效 ObjectId 转为小写并按首次出现去重，候选框、请求和返回链接使用同一身份。非法非空 ID 保留原有请求错误。参数作用范围及人数口径见 [Backend API Classrooms](./handoff-backend-api-map.md#classrooms) 与 [DTO Analytics](./handoff-backend-dto-cheatsheet.md#ai-learning-analytics)。
  - 组合请求失败时，仅在错误对象的 `status` 为数值 5xx，或错误是不带 `status` 属性的 `TypeError` 时，另发一次独立授权的 overview GET，只传 `window` 和 `excludedTaskIds`。概览通过正式形状和目标核对后显示，学生区保留读取错误。其余请求错误、畸形或错目标的 200 进入页面错误。其他公开错误行为见 [Route Map](./handoff-frontend-route-map.md#2-teacher-路由)。
- AI 反馈介入成效分析学生详情：`ai-learning-analytics/students/[studentId]/page.tsx` -> `/api/proxy/classrooms/:id/ai-learning-analytics/students/:studentId` -> `GET /api/classrooms/:classroomId/ai-learning-analytics/students/:studentId`。
  - 使用 `toAiLearningAnalyticsStudentDetailResponse`，核对路由班级、学生 ObjectId 和查询范围。后端请求只传 `window/excludedTaskIds`；`page/q/overallOutcome/engagementStatus` 仅用于恢复班级分析列表导航。详情读取失败保留返回班级分析和班级看板的入口。
  - 任务点直接读取后端行为标志、结论和比较警告。基线、比较及最新版本是正式对象或显式 `null`。已有端点校验作品 ID、尝试编号、版本和提交时间，链接使用对应 `submissionId` 及课堂上下文。
- 四类读取只消费正式根对象和 V1.2 投影，必需字段损坏进入对应加载失败。保留仍由后端正式发出的 `outcome`、`growthTrend`、`stable*Count`。前端显示后端方法学原文，保留显式 null、真实零、可重叠的证据计数以及带符号的细微负荷变化。公开形状与值域见 [Backend DTO Analytics](./handoff-backend-dto-cheatsheet.md#ai-learning-analytics)。
- 教学快照预检：`export/snapshot/page.tsx` -> `/api/proxy/classrooms/:id/export/snapshot`。
  - 对应后端：`GET /api/classrooms/:classroomId/export/snapshot`。
  - 身份取正式 `classroom.id`，窗口及字符串数组说明取顶层 `meta`，四组卡片读取顶层 `summary`。整体与 `statsByClassroomTask[]` 的 `commonIssues` 均只含 `topTags` 和 `topSeverities`。读取正式 `effectiveWindow`，保留空说明、关闭任务明细对应的空数组与原始快照 JSON。仅旧包装或损坏的必需响应进入预检加载失败。摘要内缺指标、真实零和空排行按各自语义显示。

## 4) 高风险调用边界

- 不绕过 `/api/proxy/**` 直连后端 origin；新增前端 API 调用优先使用 `client.ts` / `browser-client.ts`。
- 不在业务组件里重复实现 fetch 错误解析；展示层复用 `error-presenter.ts` 或现有错误态。
- 作品详情页的主体来自 `GET /api/learning-tasks/submissions/:id/with-feedback`。URL query 用于返回导航，教师端还可用其中的 `classroomId` 辅助读取实例评阅标准。
- 不在前端重算过程性评价评分、CSV 字段、Enrollment 权限或班级归属；这些由后端接口判定。
- 不在前端持久化 `excludedTaskIds`；过程性评价排除任务仅作为 URL 查询条件。
- AI 反馈介入成效分析同样不持久化 `excludedTaskIds`，且不得用当前学生分页结果重算班级摘要；所有可空反馈条目负荷、比率及均值必须保持 `number | null`，较新未比较的未知标记保持 null。
- 不用模板当前 `PUBLISHED/ARCHIVED` 状态阻断既有 classroomTask 的学生运行态；消费后端 `participationStatus`。
- 后端 debug/ops 与产品 AI request 保持独立调用边界；当前前端没有正式 debug/ops 调用链。

## 5) 维护规则

- 新增前端 API helper、BFF proxy 变化、页面真接口接入时，同步更新本文的 helper 地图与业务域调用地图。
- 后端接口契约变化时，先更新 Backend API / DTO Owner；仅当前端调用、请求/响应适配或集成边界变化时同步本文。
- 页面用途、完成度与导航交互变化更新 Route Map；不影响集成时本文保持 zero diff。
- 组件职责、按钮/菜单位置和展示标签变化更新 Component / Route Owner；本文只保留 API 对接相关边界。
- 若调用链无法从当前代码确认，本文应标注“需以当前代码核对”，不要补写猜测路径。
