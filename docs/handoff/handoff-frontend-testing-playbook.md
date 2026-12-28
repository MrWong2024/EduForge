# EduForge 前端测试与 Browser Evidence 治理手册

## 1. 适用范围与职责分工

本手册维护 EduForge 前端测试资产、执行入口、环境前提、证据范围及可复用的专项验收方法。工程决策与验收要求见[共同规则](../codex-rules.md)，服务端与客户端分工、代理和编辑原则见[前端架构](../frontend-architecture.md)，会话合同见[认证基线](../auth-baseline.md)。

按 [Route Map](./handoff-frontend-route-map.md) 定位页面，按 [Component Map](./handoff-frontend-component-map.md) 核对组件和状态归属，按 [API Map](./handoff-frontend-api-map.md) 核对请求、响应适配与恢复，按 [Design Baseline](./handoff-frontend-design-baseline.md) 判断交互和布局。后端 HTTP、数据库连接、夹具与精确清理由 [Backend Testing Playbook](./handoff-backend-testing-playbook.md) 维护。

仅在测试能力、入口、前提、证据职责或长期适用的验收方法变化，或说明有实质失真、遗漏时同步。新增测试文件、增加断言或完成一次验收不自动触发更新。实际执行结果归当次报告。

## 2. 当前测试分层与证据选择

依据[可达性与防御边界](../codex-rules.md#可达性与防御边界)、[独立判定依据](../codex-rules.md#独立判定依据)和[最低充分证据](../codex-rules.md#最低充分证据)选择入口。同一风险可用不同证据验证不同机制，无须按表逐层执行。断言与替身见[测试资产与断言](../codex-rules.md#测试资产与断言)，脚本适用范围见 [Browser 验收方式与证据要求](../codex-rules.md#browser-验收方式与证据要求)。

| 需要证明的事实 | 现有入口 | 证据边界 |
|---|---|---|
| 规则、类型与构建 | [ESLint、TypeScript、Next build](#3-静态检查与无浏览器合约测试) | 分别检查规则、类型、生产构建及路由产出，不证明运行时行为。 |
| 请求、适配与状态转换 | Playwright Test 无浏览器合约 | 可控制异步完成顺序并核对调用次数，页面实际发出的请求另查。 |
| 组件输出 | 同一合约入口的 React 静态渲染 | 核对指定输入生成的标记，不涉及水合、交互或视觉布局。 |
| 代理转发 | 进程内直接调用 BFF Handler，替换 `fetch` | 核对传参和返回值，未经过 Next HTTP 服务。 |
| 实际路由、SSR 及代理接入 | [一次性 Next HTTP 检查](#4-http-与跨层接入验收) | 可连接受控上游，按实际经过的链路判定。 |
| 身份、权限、业务拒绝及写入结果 | Nest HTTP E2E 与独立回读 | 验证正式后端入口，页面接入和浏览器行为另查。 |
| Cookie 和存储隔离 | [FT-02](#5-非-ui-浏览器脚本验收) | 系统 Chrome、真实 Next、合成上游，仅核对浏览器运行时行为。 |
| 可见操作、请求与页面恢复 | [Agent-assisted 真实页面验收](#6-真实页面与人工验收) | 记录实际操作、上游及可见结果，受控回包只证明相应前端处理。 |
| 人工判断或指定操作 | 人工实测 | 覆盖教学、专业、体验及真实设备判断，也可核验客观页面行为。 |

## 3. 静态检查与无浏览器合约测试

### 命令与执行前提

从 `frontend/` 使用现有依赖执行。按改动影响和任务要求选择命令。纯文档调整通常只核对文字、引用和差异。

| PowerShell 命令 | 实际作用 |
|---|---|
| `npm.cmd run lint` | `eslint .` 按 [`eslint.config.mjs`](../../frontend/eslint.config.mjs) 检查 JS、JSX、MJS、CJS、TS、TSX、MTS、CTS，忽略 `.next/`、`out/`、`build/` 及 `next-env.d.ts`。用于核对受影响的代码规则和配置。 |
| `npm.cmd run typecheck` | `next typegen && tsc --noEmit`。按 [`tsconfig.json`](../../frontend/tsconfig.json) 检查源文件、测试和配置中的 TS/TSX、`next-env.d.ts`、`.next/types/` 和 `.next/dev/types/` 下的 TS，排除 `node_modules`。涉及类型检查输入或解析变化时遵循[全量类型检查门禁](../codex-rules.md#typescript-全量类型检查门禁)。 |
| `npm.cmd run build` | `next build`。需要确认生产编译、路由生成或预渲染结果时使用，不能替代全量类型检查。 |
| `npm.cmd run test:contracts:list` | 列出 [`playwright.contracts.config.ts`](../../frontend/playwright.contracts.config.ts) 在 `test/contracts/` 下发现的文件与用例。 |
| `npm.cmd run test:contracts` | 使用同一配置执行合约，单 worker、无重试。与[浏览器脚本](#5-非-ui-浏览器脚本验收)的配置、目录和输出分开。 |

`typegen` 会写入 `.next`，TypeScript 启用了增量检查。执行前按[资源冲突与收尾](#资源冲突与收尾)核对占用。

定向核对评阅标准时，先执行 `npm.cmd run test:contracts:list -- task-rubric.contract.spec.ts`。核对退出码为 0，且仅命中该文件中构造请求、空白处理、读取摘要和连续保存的预定用例。发现失败或范围不符即停。匹配后另行执行 `npm.cmd run test:contracts -- task-rubric.contract.spec.ts`，按实际执行的用例和结果判定。

### 合约能力与专项入口

当前合约不启动浏览器、Next 服务或真实业务服务，不连接数据库。局部逻辑、组件静态输出和进程内代理共用上述 runner。下表短名对应 `test/contracts/<短名>.contract.spec.ts`。

| 领域 | 代表性入口及核对方法 |
|---|---|
| 路由、认证与页面账号 | `routes-paths` 直接断言 `/login`、`/teacher`、`/student/dashboard`，检查单段与双段编码、`tasksFromClassroom` 的班级查询编码与 `status=PUBLISHED`、模板列表 `returnTo` 安全回退和上下文保留。`auth-security` 查可信 origin、合法 `next`、角色、密码边界、页面账号绑定及迟到回执。 |
| 记录版本与传递 | `record-version` 查非负安全整数、零值和上限、删除查询与回执、409 根错误码，以及完整记录与只读摘要的区别。`version-transport` 查数字版本、原始查询串、账号头、状态码、重新加入确认字段和显式核对读取的账号复查，并验证派发前拦截、写后身份复查与布局暂停交错、恢复回调失效及同一边界内的多笔待核对保护。 |
| 课程与班级 | `course-edit`、`classroom-edit` 对照原文、控件换行、净变化与起点版本、写后回执。`course-edit` 另查核对读取交错及重建编辑起点。`classroom-creation-courses` 查跨页补选、账号归属和目标缺失时不擅自替选。`teacher-resource-lifecycle` 查创建、归档、恢复、删除的请求、目标与版本，区分非空拒绝、旧版本和结果未知。 |
| 成员关系 | `teacher-list-pagination` 查末页恢复、名册行和逐成员结果。`classroom-member-removal` 对照行内 `enrollmentVersion`、回执中的班级版本和关系版本，查旧名册与未确认结果的处理。`join-classroom-form` 查入班码转换、空输入零请求、普通加入、重新加入确认依据、请求及回执。 |
| 模板管理 | `task-template-edit` 查完整模板版本、创建回执、净变化、清空及整份草稿保护。`task-template-version` 用受控响应核对保存、发布和归档的页面账号、请求、状态码、回执、版本竞争及迟到读取，区分状态拒绝和版本冲突。`task-difficulty`、`task-ai-context-refs` 查筛选、作者、原文和引用顺序。 |
| 课堂发布 | `task-template-edit`、`text-task-adapters` 查候选与完整实例各自的版本来源、教学原文及冻结快照。`classroom-task-publish` 查选择时的模板版本、筛选和跨页重复项、迟到读取、`expectedTaskVersion`、201 新实例版本 0、独立拒绝及写后账号恢复。 |
| 课堂实例管理 | `classroom-task-settings` 查截止精度、迟交缺省、净变化、正式回执、重开基准及删除提示隔离。`classroom-task-version` 查设置和状态 PATCH、删除 Query 的实例版本，核对下一版本与删除前版本，覆盖旧确认、竞争顺序、错误分流、迟到回执、详情核对及不同实例在同一页面账号下的独立恢复。 |
| 作品、反馈与 AI 申请 | `text-task-adapters` 查原文、净变化、课堂资格、历史身份和师生共用详情。`submission-version` 查新建与同次编辑的版本来源、请求、回执、竞争顺序和恢复。`submission-ai-review` 查组合读取、迟到结果及 AI 申请资格，`teacher-feedback-edit` 查反馈归属和撰写起点的内容版本，`task-submission-feedback-preview` 查按次预览。 |
| 看板、轨迹与复盘 | `dashboard-response` 查师生投影、空页及学生参与资格。`text-task-adapters`、`review-pack-student-groups` 分别核对学习轨迹与复盘分组。`course-overview` 区分页码、页大小和当前页摘要。 |
| 报表与学习分析 | `classroom-report-responses` 查周报、过程性评价及辅助班名失败。`classroom-export-snapshot-query`、`classroom-export-snapshot-summary` 核对查询参数保留与正式摘要。`ai-learning-analytics` 查组合读取、筛选分页、可降级条件及调用次数。区分合法零值、空集合、未知值和缺失必需字段。 |
| 展示与工具 | `ui-display` 查状态、反馈标签、公开错误摘要、AI 指标及有反馈无标签的显示语义。`eslint-config` 用 ESLint 公共 API 核对实际配置的规则标识、严重级别及忽略范围，只静态检查探针 MJS 源码。 |

- `auth-security` 通过 `NextRequest` 直接调用生产 BFF 的 GET、POST，核对页面账号头、缺值、无关头剔除及退出清 Cookie 回执。`version-transport` 从页面请求客户端经 `NextRequest` 调用同一 BFF 的 PATCH、POST、DELETE。两者临时设置 `FRONTEND_BACKEND_ORIGIN` 并替换 `fetch`，结束后恢复两者。`classroom-task-settings` 临时设置并恢复 `TZ` 来核对本地时间。
- `classroom-task-settings`、`review-pack-student-groups`、`task-submission-feedback-preview` 用 `renderToStaticMarkup` 分别验证课堂实例标签、复盘分组卡和按次反馈预览。项目没有独立组件测试套件。
- `routes-paths` 未直接断言首页和三个公开案例路径。按页面源码、构建产出、[公开页面 HTTP](#公开首页与案例)或实际导航核实。
- `task-rubric.contract.spec.ts` 验证评阅标准 helper 对多行文字的处理、创建时空白省略、编辑时显式清空、摘要和连续保存基准。发布候选 DTO 不提供 `rubric`，无法据此判断模板是否填写。`PublishClassroomTaskForm` 提示用户到模板详情核对。该合约未直接断言此提示，按组件源码或页面验证。

## 4. HTTP 与跨层接入验收

[进程内合约](#合约能力与专项入口)可查 Handler 的转发逻辑。需要验证 HTTP 路由、SSR 目标或实际代理链路时，使用独立 Next 进程做一次性检查。前端没有独立 HTTP 测试套件。

### 公开首页与案例

在 `frontend/` 选择专用空闲端口，核对 `.next` 无冲突。下例要求 3200 空闲，且已确认本机 5200 无服务监听。换端口时同步调整 origin 与监听参数。

```powershell
$env:FRONTEND_URL = 'http://127.0.0.1:3200'
$env:FRONTEND_BACKEND_ORIGIN = 'http://127.0.0.1:5200'
.\node_modules\.bin\next.cmd dev --hostname 127.0.0.1 --port 3200
```

核对 Next 实际监听和就绪状态，用有界超时、关闭自动重定向的 HTTP 客户端逐一 GET `/`、`/cases/orbitpass`、`/cases/framepilot`、`/cases/patchdock`。检查初始响应为 200、无登录跳转，metadata、正文及链接与对应页面匹配，未知案例地址返回 404。此项无需后端、上游替身或业务数据。客户端切换和键盘操作见[页面验收](#按影响选择页面入口)。

### SSR 可信目标与 Cookie 转发

按 [API Map 的调用合同](./handoff-frontend-api-map.md#1-前端-api-调用强制口径)为本次 Next 进程显式设置两个地址。`FRONTEND_URL` 是 SSR 可达的可信 Next 站点，`FRONTEND_BACKEND_ORIGIN` 是 BFF 的上游。后端同名配置不会传给 Next。

1. 使用独立 Next、本机内存上游和单独的非可信目标观察端。先用不带 Cookie 的请求确认观察端可达。各验收请求使用可区分的合成标记，记录目标和匹配结果，避免记录 Cookie 内容。
2. 请求 `/teacher/account`，确认教师 layout 的角色检查经 `getMe` 实际到达可信站点的 `/api/proxy/users/me`，再经 HTTP BFF 到上游 `/api/users/me`。对照不同请求和入站 Host、转发头，核对目标保持可信、只转发本次请求的 Cookie、观察端未收到转发。仅在 Next 入口被拒绝不能证明转发安全。
3. 令受控上游返回指向观察端的 3xx，核实 BFF 与 SSR 均不自动跟随，SSR 按非成功处理。区分内部响应与最终页面状态。浏览器接受和自动携带 Cookie 的行为由 [FT-02](#5-非-ui-浏览器脚本验收) 核对。

### 后端 HTTP 证据

对客户端开放的正式 API 包括受保护接口。即使页面无法构造，也要考虑正式入口可收到的非法输入、越权请求和合法并发。按 [E2E 规范](../e2e-testing.md#1-适用范围与证据边界)和[后端专项入口](./handoff-backend-testing-playbook.md#5-专项测试资产与验收入口)复用仍适用的真实 Nest HTTP 证据，核对认证、Guard、DTO、业务拒绝、并发结果及独立持久化回读。增加正式调用路径或改变后端合同时重新核对相应风险。缩减页面验收前确认后端合同和副作用已有充分证据。

课堂发布、实例管理及学生新建和编辑作品可用真实 Next SSR、同源 BFF 和受控内存上游检查页面请求、回执接纳与恢复。后端授权、发布快照、唯一性、原子版本竞争、学生提交与删除引用保护须对照后端 `classroom-text-task-contract`、`classroom-task-deadline`、`classroom-task-submission-cooldown`、`classroom-student-task-detail`、`submission-edit`、`learning-tasks.ai-feedback.bailian-context` 等 HTTP E2E 及持久化证据。

## 5. 非 UI 浏览器脚本验收

**FT-02 BFF Cookie Roundtrip & BrowserContext Isolation** 从 `frontend/` 使用 [`playwright.browser.config.ts`](../../frontend/playwright.browser.config.ts) 和 [`test/browser/bff-cookie-isolation.browser.spec.ts`](../../frontend/test/browser/bff-cookie-isolation.browser.spec.ts)。系统 Google Chrome Stable 通过真实 Next dev 的同源 BFF 访问 [`test/browser/support/browser-probe-upstream.mjs`](../../frontend/test/browser/support/browser-probe-upstream.mjs) 提供的 Node 内存上游。配置以 `browserName: "chromium"` 指定引擎，以 `channel: "chrome"` 选择系统 Chrome，无头运行，单 worker、无重试。

| 服务 | 默认监听与覆盖变量 | Playwright 就绪检查 |
|---|---|---|
| Node 合成上游 | `127.0.0.1:5100`，`EDUFORGE_BROWSER_UPSTREAM_PORT` | `/health`，10 秒 |
| Next | `127.0.0.1:3100`，`EDUFORGE_BROWSER_FRONTEND_PORT` | `/api/proxy/__browser_probe__/cookie/echo`，120 秒 |

两端口须为不同的空闲专用端口，只接受十进制数字，范围 1024–65535，排除 3000 和 5000。`webServer` 分别托管两项服务，均设 `reuseExistingServer: false`，为 Next 注入本站 `FRONTEND_URL` 和合成上游 `FRONTEND_BACKEND_ORIGIN`。启动前核对[资源冲突](#资源冲突与收尾)，退出后确认自建服务已回收。

在 `frontend/` 先用 `npm.cmd run test:browser:list` 确认发现成功且只命中上述文件的以下两例，再执行 `npm.cmd run test:browser`。记录实际 Chrome 和 Playwright 版本。缺少系统 Chrome 时按[工具与依赖授权](../codex-rules.md#工具选用与依赖变更授权)处理，不自动安装或切换运行时。

1. **同一 Context 往返。** 导航到探针的 set 路由，核对 Context 存入 `eduforge_browser_probe` 且标记 HttpOnly，`document.cookie` 读不到该探针，后续 echo 请求自动携带它。
2. **独立 Context 隔离。** A 写入探针 Cookie、localStorage 和 sessionStorage 后，B 的 echo 无 Cookie，两种存储初值均为 null。B 写入另一组值后，分别读回 A、B 各自的 Cookie 与存储值。

FT-02 用途为 `none`，不启动真实后端，不使用业务凭据或夹具。探针 Cookie 不能证明真实登录会话、后端授权、产品页面交互、完整业务流程或教学效果。

## 6. 真实页面与人工验收

### 本机浏览器与登录会话选择

按场景需要的独立登录会话数分配浏览器。每端须可由 Codex 控制、能访问同一验收站点。登录后逐端刷新，分别确认实际账号和角色，再开展操作。

| 独立登录会话 | 浏览器组合 |
|---|---|
| 1 个 | 优先 Codex 内置浏览器，其次 Chrome，再次 Edge。 |
| 2 个 | 默认 Codex 内置浏览器和 Chrome，其中一端不可用时由 Edge 补位。 |
| 3 个 | Codex 内置浏览器、Chrome、Edge 各一个。 |

同一浏览器的多个窗口、标签、无痕窗口、profile 或 BrowserContext 均不能替代上述组合。FT-02 的 Context 仅用于验证原生隔离。跨标签换号、旧页回执和同账号并发编辑需要共享登录状态，在同一浏览器配置的普通窗口内使用多个标签。

Chrome 或 Edge 冒烟必须新开本轮专用窗口，确认控制工具连接到该窗口，所有验收标签均在其中操作。可沿用已有进程和默认 profile。完成、失败或中止时均关闭并核实本轮新开的窗口已关闭，保留用户原有窗口及浏览器进程。浏览器不足时，仅将依赖缺失会话且确实未执行的场景记为 `not_executed`，说明缺少哪一端及原因。

### 按影响选择页面入口

以下为候选操作，按任务影响及数据前提选取。使用真实 Next 和受控内存上游时，按实际输入核对前端表现。验证真实写入及跨端闭环时使用[隔离验收环境](#验收环境与进程职责)。

| 入口 | 有独立价值的页面检查 |
|---|---|
| 公开首页与案例 | 在 `/` 点击或用左右键、Home、End 切换，核对焦点、选中态、预览和两处详情入口同步，进入的案例与选择一致。详情页直接进入、切换、刷新和后退，核对跨页链接及 `aria-current`，展开代码并用键盘局部横滚。阅读与切换期间检查无业务、模型请求或登录预取。 |
| 认证与账号 | `/login` 查登录拒绝后保留输入、成功后立即清空密码、身份确认后按安全 `next` 或角色跳转。探针失败时查提示与显式恢复。师生账户页查改密和会话恢复。`/forgot-password` 查通用成功提示与冷却，`/reset-password` 查缺失或无效令牌。另查正常退出回首页及原会话失效。 |
| 教师课程与班级 | `/teacher/courses` 建课，带课程进入 `/teacher/classrooms`，核对跨页选课、缺项恢复、建班目标及创建回执。编辑检查初值、改后还原、按 Enter 不发无变化 PATCH、保存后再打开。列表检查归档、恢复、两种状态下的删除与取消，以及筛选、末页恢复和焦点。 |
| 成员关系 | 在 `/teacher/classrooms/[classroomId]/members` 查在班行移出、归档班级成员管理、逐人结果与分页刷新。在 `/student/classrooms/join` 对照首次、重复加入和确认重新加入，检查取消或 Esc 保留输入且不追加请求，改码后原确认失效。 |
| 模板创建 | 从 `/teacher/tasks` 分别创建草稿和直接发布，各发一次无版本 POST，核对初始版本 0。编辑并重开，核对难度、评阅标准和列表回跳。 |
| 课堂发布与实例管理 | 在 `/teacher/classrooms/[classroomId]/tasks` 切换及清空筛选、追加和重试，核对本人及共享候选、评阅标准提示、发布回执和详情链接。连续修改设置、关闭、恢复、撤回，对照每次版本、历史及提交窗口。检查删除末页后筛选、草稿、有效页、焦点和候选恢复。同名实例按完整 ID 区分。归档班级保留管理，重新开放仍不能提交。 |
| 模板保存与生命周期 | 在 `/teacher/tasks/[taskId]/edit` 核对有净变化或未完成输入时禁止发布及归档。放弃修改时取消或 Esc 保留原稿，确认后恢复整份起点且不写入。保存后立即再编辑或单独确认发布、归档，核对采用新回执版本，旧确认失效后不自动继续。 |
| 模板资料引用 | 创建页无入口且请求省略引用。在 `/teacher/tasks/[taskId]/edit` 对照无引用隐藏、已有引用修改、非法输入和保存失败。未改时省略，清空后原会话局部刷新保留栏目，完整重载按持久值显示。经正式 API 补引用后重开，核对只读分组文件列表、长文本滚动和编辑草稿。 |
| 学生入班与作品 | 从 `/student/classrooms/join` 入班，经 `/student/dashboard` 查看历史筛选和分页，进入 `/student/classrooms/[classroomId]/tasks/[classroomTaskId]`。核对阅读、迟交与提交资格、首次提交、按次预览及详情导航。在 `/student/submissions/[submissionId]` 修订同次作品，按资格申请 AI 并查看反馈。 |
| 教师批阅 | 从课堂任务的 `submissions` 列表进入 `/teacher/submissions/[submissionId]`，核对作品版本、创建反馈、编辑本人历史反馈、保存后的正文与建议，以及返回原课堂的目标。 |
| 看板与报表 | 在班级 `dashboard` 和周报对照空状态、人数和历史范围。在任务下查学习轨迹、复盘分组及 AI 指标的成功数与空标签。过程性评价对照排除项、分页与 CSV 请求，教学快照预检对照窗口、明细开关和摘要。 |
| AI 学习成效分析 | 在班级 `ai-learning-analytics` 核对筛选、清空、排除项、分页和学生详情返回。分别计数身份、任务候选与分析请求。组合读取暂不可用时核对授权范围内的概览降级、学生区错误和旧行退出。使用真实 APP 时可暂缓交付已生成的组合响应，期间让合成学生经正式入口入班，对照在途页面和刷新后的概览与学生区。 |

**文本教学任务闭环。** 用真实前后端和合成师生完成课堂发布、源码与独立说明保存、历史回读、权限内 AI 申请、受控处理及实际 stub 反馈、教师批阅、允许的修订和任务关闭后只读访问。同次编辑须在仍有编辑资格时验证，另查冷却及批阅草稿保护。stub 结果不证明真实模型质量。

按[响应式基线](./handoff-frontend-design-baseline.md#61-响应式与设备兼容基线)核对实际 CSS viewport、页面与局部溢出、操作可达性及尺寸变化时的草稿。按[公开入口基线](./handoff-frontend-design-baseline.md#62-公开入口与演示材料)在 100% 缩放下记录代表性桌面纵向溢出，窄屏或放大时检查自然滚动。分别记录 viewport、页面缩放和真实设备实测。

### 跨请求、异常与恢复验收

异常回执须有独立前端合同依据，或其触发条件在实际链路中可达。延迟真实响应时只改变交付时机，区分 APP 受理、响应交付和页面接纳。构造响应时记录替换环节，只据此判断前端处理，不能推断后端会产生该异常、写入成功或数据库终态。

- **跨标签换号。** 在原标签填写教师创建表单、学生入班码或提交草稿，另一标签切换账号。分别从旧页写入和退出，核对账号冲突提示、旧编辑会话结束、另一标签仍登录，以及浏览器和 APP 各自收到的请求数。用同账号多标签正常操作作对照。
- **迟到成功。** 在 APP 接受原账号写入后暂缓交付真实成功回执，换号后再放行。核对写后 `users/me` 返回的身份及原页面访问是否仍有效，确认旧回执没有驱动新账号页面，独立回读资源归属。账号暂不可确认时检查输入保留及暂停写入。退出成功直接使用回执，迟到退出单独观察，不套用业务写后的账号复查。
- **布局暂停与写后复查。** 在同路径刷新未完成时发起写入，先让布局身份读取暂态失败，再放行成功回执。确认写后独立 `users/me` 已返回原账号时布局仍在保护内容。恢复原账号后从页面入口核对正式记录，检查读取失败可重试、原稿保留、没有自动重发或补判成功，并验证下一次主动操作。分别记录布局读取、写入、独立探针和核对读取的顺序。
- **重复操作与拒绝。** 在请求等待期间重复点击或按 Enter，核对输入保护、禁用状态和实际写请求数。分别检查明确拒绝后的纠正入口、冲突后的核对及未确认写入的恢复，刷新、读取和核对不得自动重放写请求。
- **课程与班级。** 同账号双标签修改同一记录的不同字段，检查后提交者仍带原版本，冲突后保留草稿并暂停保存。显式核对先失败再成功，对照草稿与最新详情，主动重新编辑后以整条最新记录为起点，旧草稿仅供参照。另查归档后编辑受限、旧删除确认被拒、刷新后重新确认及非空拒绝。
- **任务模板。** 双标签交错保存、发布或归档，核对不同字段或相同目标值也拒绝旧版本。对照 409 版本冲突与归档后的 400 状态拒绝。显式核对先失败再成功，比较完整评阅结构、最新资料引用和未完成的 JSON 原文。分别检查放弃原稿和按最新记录重新编辑，后者保留可复制原稿，不自动合并。外部归档后只读，迟到读取不得覆盖已核对的版本或新稿。
- **课堂发布。** 一页选中候选，同账号另一页编辑并保存该模板。原页尚未获知变化时提交原版本应收到冲突，已读到新版时禁止直接发布。检查截止与迟交保留，核对后重新选择，区分重复发布、失去资格及版本冲突。回执丢失后候选消失或出现同模板实例均不能补判成功。
- **课堂实例。** 同账号双标签交错保存不同设置，另查相同目标值和改后复原。设置先成功时旧关闭或删除确认不能作用于新版，已读到新版本则旧确认失效。关闭先成功时旧设置冲突，核对后按 CLOSED 完整记录重开，不自动合并。撤回先成功可优先返回 400，删除先成功可返回 404。学生提交不推进实例版本，但删除可被非空拒绝。分别记录双方版本、请求次序、响应和独立回读。
- **课堂操作恢复。** 编辑、确认、在途或待核对时检查同一实例的竞争动作受限，另一实例仍可独立处理。同页两实例交错写入时，交换回执顺序，确认一方写后身份复查暂态失败不阻塞另一方派发或接纳回执。两方均待核对时分别核对、解除，不能互相解锁或要求整页重开。分别对发布和设置验证布局暂停与写后复查交错，核对失败后显式重读。另查离开重入、换号、列表暂态失败、跨页待处理行和删除后重新发布，新实例不继承旧状态。
- **移出与重新加入。** 打开移出确认后让同一学生被移出再加入，核对同名、同 ID 的新在班关系不受旧确认影响。刷新名册后须重新确认。学生双标签取得同一重新加入确认，一页先成功，另一页冲突后保留加入码，不循环提交。分别记录普通和确认 POST 的字段及次数。
- **结果未知。** 对照已受理但回执丢失与回执无法核验，检查编辑、删除、移出及加入暂停重复提交，保留目标或输入并提供核对入口。复读值相同、目标消失、成员不在当前页或看板未列出班级均不足以判定原请求结果。
- **回执与读取。** 将大小写等价的 ObjectId 与另一合法 ID 对照。对错作者的模板创建回执或错目标的保存回执，检查草稿保留与显式核对。课堂发布回执与所选目标或设置矛盾时，检查原选择和提示，对照列表刷新前后 POST 数，确认刷新只读。暂缓设置保存后的列表刷新，立即重开应采用回执，迟到列表不覆盖新草稿。学生任务或作品详情从合法响应切到畸形 200，检查错误提示和入口收起，显式重试后恢复。受控密码重置或登录探针结果不证明真实凭据变化或邮件送达。
- **学生新建。** 首提和后续尝试分别核对草稿起点的实例版本、完整输入、单次 POST、初始作品及内容版本和成功导航。暂缓回执检查防重复，另查冷却和禁止迟交。形成草稿后让教师调整设置、改后复原或关闭任务，分别观察旧请求冲突和刷新先读到新版。保留可复制原稿，恢复资格后需明确确认最新规则，下一次主动提交才使用新版本。
- **创建结果未知。** 分别中断已受理的响应和交付不完整回执。核对原学生在同一任务下的历史 ID 集合，覆盖复读失败后重试、双方真实空历史和核对期间实例版本变化。历史确认不替代规则确认，不以相似记录推断成功。写后身份暂停时核实原账号恢复后可继续核对，核对和恢复不新增尝试。
- **同次编辑。** 在仍可编辑的较早尝试验证无变化和取消零写入、仅改源码、清空说明及再次编辑。核对完整内容、作品和课堂实例两个起点版本、首次提交事实及独立回读。同账号双标签修改不同字段，后保存者仍以旧版请求并收到冲突。显式复读先失败再成功，分别验证放弃原稿和按最新作品重新编辑，后者保留原稿供复制，不自动合并。另查实例单独变更及编辑受理后实例关闭，后者按成功回执转为只读。
- **编辑恢复与评阅。** 对照丢失回执、异常版本、迟到读取、新稿及离开后重新进入，核对和取消不重发或补判成功。分别检查写后身份暂停、换号、保存资格拒绝及详情读取拒绝。先固定评阅时即使内容版本不变、尚无反馈或 Job，也不能保存。AI 申请使用已展示的内容版本，有未保存修改时先确认评阅已保存作品。申请未确认须事后显式刷新完整详情，自动轮询不能解锁。
- **教师反馈。** 新增草稿绑定开始批阅时的作品内容版本。用同一教师双标签分别编辑同一条历史反馈的相同和不同字段，核对冲突保留、不同字段保存及独立复读结果。暂缓交付保存前发起的读取，检查同毫秒旧结果不会覆盖已接纳的反馈或推进另一份草稿。

### 人工验收

客观页面操作默认由可控浏览器中的 Agent 执行，也可在工具不可用时由人工实测。教学表达、认知负担、视觉体验、教学合理性、专业判断、真实设备及任务指定的人工操作由人工验收。按实际方式记录结果，人工实测不计作 Agent 执行，两者均不计作脚本回归。

## 7. 验收环境、资源清理与失败处理

### 验收环境与进程职责

按[进程实际用途](../codex-rules.md#数据库用途与环境隔离)区分环境。Browser 工具和 Next 不持有 MongoDB URI。连接映射见[配置矩阵](./handoff-backend-config-matrix.md#1-数据库连接串与索引治理)，连接前声明和连接后实际库名、身份及拓扑核验见[后端运行环境](./handoff-backend-testing-playbook.md#3-运行环境与数据库隔离)。

| 验收方式 | 进程、用途和目标 |
|---|---|
| 静态检查、无浏览器合约 | `none` |
| 一次性 Next HTTP、受控内存上游与观察端 | `none` |
| FT-02 或仅用 Next 和内存上游的页面冒烟 | 各进程均为 `none`，无真实 APP 或数据库写入证据。 |
| 真实前后端页面验收 | Browser 和 Next 为 `none`。HTTP APP、独立 APP Processor 和 ADMIN 夹具进程按职责分开，实际连库者为 `browser_acceptance`，使用 `eduforge_browser_test`。 |
| 普通后端实库 HTTP E2E | 连库进程为 `standard_test`，使用 `eduforge_test`。 |

写入前分别确认写入与精确清理授权，掌握本轮合成账号、资源 ID 或丢失回执时仍可找回记录的归属条件。按[凭据与测试账号约定](../codex-rules.md#凭据保护与测试账号)核验起点。启动、核查和清理命令按以下两条流程选择。

- [文本教学任务专用 Smoke 支持](./handoff-backend-testing-playbook.md#72-文本教学任务专用-smoke-支持)要求先启动专用后端和 Next，核实两端就绪、SSR 地址及 BFF 实际上游，再由 ADMIN 准备夹具。页面申请后由独立 APP 上下文独占处理已核实的目标 Job。停写并等在途操作结束后按归属清理，再停自建服务。
- [窄认证 Smoke 支持](./handoff-backend-testing-playbook.md#窄认证-smoke-支持)要求先停止相关 APP 及其他认证写入，满足认证集合和限定索引准备条件后由 ADMIN 准备账号，再启动服务。验收结束先停自建应用，再精确清理。

### 资源冲突与收尾

涉及同一 `.next` 的 typegen、build、dev 和其他冲突操作串行。FT-02 和文本任务夹具默认端口均为 3100/5100，启动前核对端口、服务归属及上游，禁止误接已有服务。普通 E2E 与 Browser 验收按实际共享的端口、数据库资源、夹具、独占 Job 消费和专项进程要求判断能否并行，仅凭库名不同不足以确认安全。

按各流程的依赖顺序收回自有标签、[验收窗口](#本机浏览器与登录会话选择)、临时服务、合成账号、夹具及临时资源，核实残留。写入或清理结果不明时保留[恢复记录](./handoff-backend-testing-playbook.md#browser-夹具超时与恢复记录)，先只读核实进程、在途操作、资源归属和终态，不盲目重放或扩大删除范围。

### 执行状态与问题归因

按[命令与运行环境核验](../codex-rules.md#命令与运行环境核验)和[验收责任与完成判定](../codex-rules.md#验收责任与完成判定)区分执行状态、结果、原因和结论。目标检查未启动或未实际执行记 `not_executed`。已启动但缺少可靠结果记 `unknown`。已执行失败保留实际失败及原因。

工具、测试、夹具、命令或环境问题不自动归为产品缺陷。可靠证据足以证明违反正式合同时，即使是偶发并发问题也可认定，无须反复复现。复用仍适用的独立证据。缺少必要浏览器证据时说明未验证的具体行为及原因，该项验收未闭环。
