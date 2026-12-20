# EduForge 前端测试与 Browser Evidence 治理手册

## 1. Scope / Owner

本文是 EduForge 前端项目级 Risk Classification、evidence hierarchy、Browser evidence、scripted / Agent-assisted / Human execution mode、Browser profile admission、Failure Attribution 与 Browser stop-loss 的 Owner。通用验收规则见[验收范围、证据选择与完成判定](../codex-rules.md#验收范围证据选择与完成判定强制)；本文不复制其完整规则。

Browser/test infrastructure 的通用复杂度治理由[实现与测试资产复杂度治理](../codex-rules.md#实现与测试资产复杂度治理强制)统一维护；本文只维护前端 / Browser 项目级准入、薄 micro-profile 与 stop-loss 规则，不复制其通用正文。

后端 Jest/HTTP E2E、测试数据库、fixture 与 cleanup 由 [Backend testing playbook](./handoff-backend-testing-playbook.md) 维护；当前页面与路由事实见 [Frontend route map](./handoff-frontend-route-map.md)，稳定 UI/UX 判断基线见 [Frontend design baseline](./handoff-frontend-design-baseline.md)。

本文维护证据职责和选择规则，不维护产品 Roadmap、逐轮执行日志、几百行测试文件清单或 deterministic CI 通过记录。

## 2. Current Test Baseline

当前 frontend 已使用现有 `@playwright/test` 作为标准 pure/static contracts runner，并保留 `lint`、`typecheck` 与 `build` 静态门禁。contracts 配置、目录、命令与首个 route-path contract 见第 4 节；该 runner 不启动 Browser。独立 Browser runner 与当前唯一 micro-profile 见第 7.3 节；Playwright dependency 本身不代表 Browser regression，当前可执行资产为：

> 当前 deterministic scripted Browser executable = 1 个 micro-profile：BFF Cookie Roundtrip & BrowserContext Isolation。

该 profile 仅证明 Cookie/Storage 的 Browser-native 合同，不表示产品 UI 已通过或失败，也不构成 UI golden path evidence。Agent-assisted / Human smoke 继续按本文治理，未执行的流程不得写成 passed evidence。

## 3. Risk Classification 与 Test Evidence Classes

先判断风险从哪里可达，再选择最低充分证据层：

| 风险分类 | 判定边界 |
|---|---|
| `ui_reachable` | 正常用户可通过当前真实产品 UI 产生的状态或风险；UI 可达不自动赋予 scripted Browser 资格 |
| `public_api_reachable` | UI 不一定提供入口，但正式公开 API 可以合法触达 |
| `legitimate_concurrency` | 正常并发、重复请求、竞态或客户端合法重试可能产生 |
| `internal_corruption_only` | 只有手工改 DB、破坏内部数据或绕过正式合同才能制造；不得据此自动扩张 Browser / E2E |
| `manual_or_real_device` | 需要真实设备、人类主观判断或无法稳定自动化的现实交互 |
| `general_gate` | lint、typecheck、build、static contract 等项目级质量门禁 |

风险分类只决定候选的真实来源，不取代下表的证据职责，也不要求每个风险逐层重复证明。

| 证据类别 | 当前资产 / 工具 | 当前证明语义 | 重复与缺口 | 是否扩张 |
|---|---|---|---|---|
| A. Pure / Static Contract | Playwright Test contracts runner 与 route-path spec（见第 4 节）；ESLint、Next typegen、TypeScript、Next build | 路径稳定性、动态段/查询编码，以及静态类型、import、路由/build 可生成性与 lint | 已有独立 contracts 目录；不证明运行时 Session、HTTP 或 UI | 按变更复用现有 runner，不为数量扩张 |
| B. Unit / Logic | 无独立 unit/component 套件，pure/static contract 归 A 类 | 展示格式化与 AI 状态逻辑已有 `ui-display`、`submission-ai-review` 合约 | 纯逻辑证据见第 4 节 | 按独立逻辑的实际变化复用现有 contracts runner |
| C. HTTP E2E / Integration | 前端无独立 HTTP suite；后端 Jest + Supertest E2E 是公开 API 主 Owner | 认证、DTO、角色/ownership、Submission/AI Feedback 与数据库终态 | 不重复搬到 Browser；BFF Cookie/Context 子事实由第 7.3 节提供专门证据 | API 风险优先补后端 HTTP E2E；仅 Browser-only 部分再升级 |
| D. Scripted Browser | 独立 Playwright Browser runner；1 个 BFF Cookie/Context micro-profile（见第 7.3 节） | 系统 Chrome 接受 Cookie、HttpOnly、自动发送及 Context Cookie/Storage 隔离 | 不验证 UI，不替代 HTTP E2E，不证明其他 Browser 合同 | 仅通过准入的独立 Browser-native 候选才扩张 |
| E. Agent-assisted Browser smoke | 本文定义治理；执行时使用 Agent 可控制的真实 Browser | 当前真实产品 UI 的客观可操作性、页面 wiring 与真实用户主流程 | 不是仓库内 CI asset；执行状态以当次报告为准，不能直接继承历史通过结论 | 按产品主链和实际变更选择少量场景，不固定全量矩阵 |
| F. Human smoke | 本文 + Frontend design baseline | 清晰度、认知负担、教学表达、视觉/UX 与真实教学判断 | 自动化不能替代；当前无统一签收记录 | 保留人工 Owner，不伪装成自动化 |

## 4. Pure / Static Contract

从 `frontend` 目录执行的当前真实命令：

```powershell
npm run test:contracts:list
npm run test:contracts
npm run lint
npm run typecheck
npm run build
```

- 标准 runner 为 Playwright Test，配置：`frontend/playwright.contracts.config.ts`；pure/static contracts 目录：`frontend/test/contracts`。先用 `test:contracts:list` 确认发现范围，再用 `test:contracts` 执行。
- 首个资产 `frontend/test/contracts/routes-paths.contract.spec.ts` 验证 `frontend/lib/routes/paths.ts` 的关键静态路径、动态段 URL-safe encoding、`tasksFromClassroom()` 的 classroomId 编码与 `status=PUBLISHED`，以及课堂任务 submissions 的双动态段编码。
- contracts 使用 `test` / `expect` 与被测纯模块或静态工具公共 API，不使用 Browser fixture，不启动 Browser 或服务，不连接网络/数据库，也不依赖环境变量；Browser evidence 仍须按本文既有最低充分规则另行资格审查。
- lint/typecheck/build 是代码变化后的静态门禁，不证明登录、Cookie、BFF、请求副作用或真实页面流程。
- 公开首页和案例详情复用既有路径合同与静态门禁：核对首页/登录/三个静态案例目标、入口无会话或业务数据依赖、登录链接禁用预取，以及构建将 `/` 与三个详情静态产出。首页 Server 外壳组合局部 Hero Client 边界，由同一选择状态联动左侧详情入口与受控预览；不能把静态产出等同于无客户端交互，不新增冻结案例文案、卡片数量或 JSX 结构的测试。内容源码复核承担初稿/修订/验收标准对应、FramePilot 固定输入与时间轴计算、PatchDock 预检能力边界及 OrbitPass 观察值转为预期的事实口径；静态通过不代替下方独立 HTTP、Agent-assisted 或人工证据。
- lint 配置由 [`frontend/eslint.config.mjs`](../../frontend/eslint.config.mjs) 维护：JavaScript recommended 为基础，TypeScript recommended 在 TS/TSX 范围覆盖相应核心规则；完整 Next Core Web Vitals 与官方 Hooks flat recommended 保留框架及 Hooks/Compiler 检查，现代 React 插件只显式启用迁移所需规则，`import-x` 与 `jsx-a11y-x` 承接现有职责。配置同时维护 TS、TSX、MJS 等文件的解析、globals 和生成产物忽略；具体版本以 package.json/锁文件为准，不引入 type-aware lint 或额外 resolver。
- TypeScript 承接仅限 TS/TSX：正式 typecheck 负责重复 JSX 属性、未定义 JSX 组件、字符串 ref、`this.isMounted()` 与 class render 无返回；MJS 仍由 ESLint 负责。自动 JSX runtime 下退役 `jsx-uses-react`，JSX 变量使用由 TypeScript ESLint scope/unused-vars 处理；现代组件命名检查不与旧 display-name 全域等价，也不新增 Context 命名要求。旧 no-deprecated 由现代拆分规则与 React 类型共同承担；no-unescaped-entities 作为旧 JSX 文本风格检查明确退役，不宣称 TypeScript 已覆盖。
- `eslint-config.contract.spec.ts` 通过 ESLint 公共 API 加载真实最终配置，以固定正反例断言代表性规则的 ruleId/severity，并检查 TS/TSX/MJS 覆盖与生成目录忽略；测试支持 MJS 只读取源码做静态 lint，不导入执行。
- 纯展示映射、序列化、资格判断等逻辑如果可以脱离 React/Browser 独立证明，应优先复用现有 contracts runner，不因假设未来需求新增依赖或并行 runner。
- 课程总览的 `course-overview.contract.spec.ts` 核对第 101 页等合法页码与每页最多 100 条的独立解析，也覆盖当前页百分比摘要。
- 教学快照预检的 `classroom-export-snapshot-query.contract.spec.ts` 核对正式页面使用的查询默认值、合法上限、明细开关和链接参数保留。`classroom-export-snapshot-summary.contract.spec.ts` 核对正式根响应、错层与旧包装拒绝，以及四组摘要的零值、缺失值和空榜。真实页面控件、导航及可见结果由第 8 节 Agent-assisted smoke 验证。
- 教师三件套的正式响应合约使用 `text-task-adapters`、`review-pack-student-groups` 和 `ui-display`。轨迹核对正式学生身份、趋势和反馈口径。复盘核对正式比率、分布、分组与建议。AI 指标核对正式状态、标签冲突和有反馈无标签的显示语义。`classroom-task-settings` 核对发布回执的目标课堂、模板、实例 ID 和实例 `ACTIVE` 状态，以及无截止、等价时区截止和迟交设置。课堂任务列表与详情必须提供合法模板状态，写回执可附带该字段。见 [Frontend API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈)。
- 课堂日期与课程分类的合约使用 `text-task-adapters`、`classroom-task-settings` 和 `course-edit`，区分完整响应、合法省略、允许 `null` 的报表投影及精简回执。学生任务详情的可见冒烟使用无库受控上游，对照正式无截止、畸形成功响应关闭提交入口、显式重试恢复。
- `ui-display.contract.spec.ts` 负责按领域划分的中文状态、问题类型/严重程度/预设反馈标签的“英文 value - 中文”双语及来源中文显示、空缺/非法/未知值、选项 value/顺序和输入不变、标签 helper 与 label 一致且无重复前缀，以及原始错误内部提取与最终业务 summary 的边界；复用公开消息适配验证版本冲突、迟交与冷却等提示保留，不证明 Browser 页面流程。
- `text-task-adapters.contract.spec.ts` 负责同次提交的详情与资格、精简创建回执、迟交字段和原文处理、净变化及显式核对后的基准推进。完整反馈合约核对组合数组与独立裸数组、逐条身份和正式字段、原文、合法缺省和坏行整体拒绝，也保留教师与 AI 的现行分组顺序及合法空数组。AI 展示版本与未知结果资格由 `submission-ai-review.contract.spec.ts` 负责，学生任务精简反馈预览由 `task-submission-feedback-preview.contract.spec.ts` 负责。真实页面的草稿、显式重读和写入次数由第 8 节 Agent-assisted smoke 验证。
- 作品组合读取可用 `npm.cmd run test:contracts:list -- text-task-adapters.contract.spec.ts submission-ai-review.contract.spec.ts teacher-feedback-edit.contract.spec.ts task-submission-feedback-preview.contract.spec.ts` 发现范围，再用 `test:contracts` 执行相同四个文件。合同覆盖组合载荷、读后身份校验、较新操作优先、结果未知门禁、历史编辑回执与课堂预览。第 8 节 Agent-assisted smoke 核对真实页面和原标签恢复。
- `course-edit.contract.spec.ts` 通过生产课程详情解析器和 `lib/course-edit.ts` 的 `buildCourseEditPatch` 验证单行控件 CR/LF 比较等价、name/term 的合法首尾空格与实际请求原文、必填校验、逐字段净变化请求及分类省略/清空，并区分非法输入与无净变化；expected 使用独立写定的样例，比较转换不得改变详情或提交值。真实输入框初值、按钮及 Enter 不发无变化请求、旧页面分别保存后保留另一字段与成功导航，由第 8 节 Agent-assisted Browser smoke 承担，不能由纯合同或直接 API 调用替代。
- `classroom-edit.contract.spec.ts` 通过编辑入口的正式详情解析与共用纯逻辑验证班名原文、单行控件 CR/LF 显示差异下的净变化、空白拒绝及仅含 name 的请求；expected 使用独立写定的样例。旧页面未改或改后还原时按钮禁用、Enter 零 PATCH、另一页保存的名称与首尾空格保留及成功导航，由第 8 节 Agent-assisted Browser smoke 承担。
- `task-ai-context-refs.contract.spec.ts` 负责教师模板引用适配、结构拒绝、路径/顺序保持、仅格式化不改变语义、PATCH 省略/清空与响应基准、明确作者及状态门禁；expected 来自任务约束与 Backend DTO，不读取 ZIP 或启动服务。
- `task-rubric.contract.spec.ts` 通过生产表单与展示调用的纯 helper 验证 notes-only 请求构造、创建空白省略与编辑清空、中文多行及首尾 trim、只读/列表填写状态和候选缺字段提示；expected 来自评阅标准文字合同，不证明真实表单连续保存、刷新或发布快照，这些事实由当次 Agent-assisted smoke 负责。
- `task-template-edit.contract.spec.ts` 负责控件换行比较下的逐字段净变化 PATCH、描述真实改动的原文与评阅文字的既有序列化，以及显式 rubric 回执键值的精确确认；同时验证发布成功后的草稿合并共用净变化判断，等价字段采用正式回执，真实改动保留草稿原文。expected 使用独立写定的样例，覆盖换行、缩进、末尾空行、原引用的缺省和显式空数组，以及未改 rubric 整体省略。真实控件改后还原时的请求、创建后重开、旧标签页分别保存、后台更换引用后成功同步，以及三个操作的可见冲突提示由第 8 节 Agent-assisted 验收承担。请求及回执合同见 [Frontend API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈)。
- 模板创建合约分别核对草稿与直接发布的响应身份和状态，浏览器核对错作者 201 的草稿、显式核对及写入次数。模板内容 5xx、班级编辑归档提示和新增教师反馈标签提示分别由模板编辑、班级编辑与教师反馈合约验证。
- `task-difficulty.contract.spec.ts` 通过生产表单和展示复用的纯 helper 验证四种难度状态、创建省略、编辑未变保留与显式清空、历史非标准字符串的显示和输入不变。页面与组件实际使用的解析函数和 buildQueryString 覆盖严格单值筛选、非法 URL 或数组回到全部、全部省略和参数编码。`task-template-edit.contract.spec.ts` 覆盖正式模板缺省与空串的编辑初值和实际提交难度的回执确认。`text-task-adapters.contract.spec.ts` 覆盖模板顶层合法难度和 raw 引用，以及师生正式 task 投影的冻结原值。HTTP 写入、查询与快照由 `classroom-text-task-contract.e2e-spec.ts` 验证，真实浏览器控件、导航竞争和视觉表现需要独立的浏览器证据。合约预期见 [Frontend API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈)。
- `classroom-task-settings.contract.spec.ts` 通过实际表单复用的纯 helper 验证按本地分钟比较截止、逐字段最小 PATCH、false 与明确清除的 null，以及无净变化和非法非空日期的区分；同时验证正式回执设置成为下次展开基准，包含 allowLate:false 和无截止时间，不用请求体补齐省略字段。expected 使用固定业务样例，不由生产转换函数生成；部分更新与普通 409 的权威合同见 [Backend API Classroom Tasks](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源)。暂缓列表刷新时成功后立即重开、迟到刷新保留新草稿及后续打开采用更新数据，由第 8 节 Agent-assisted Browser smoke 承担，纯合同不证明该页面时序或可见竞争提示。
- `ai-learning-analytics.contract.spec.ts` 覆盖四种正式 V1.2 响应、指标与版本、身份、窗口与排除范围、正式页码与 limit 边界，以及各失败场景的读取次数。`classroom-report-responses.contract.spec.ts` 覆盖过程性评价的正式字段和共用排除参数解析，包括大小写去重、首次出现顺序、非法非空值和空选择。过程性评价的勾选、分页与 CSV 请求使用第 8 节 Agent-assisted smoke 验证。按第 4 节先定向发现，再执行同范围合约。
- 课程、班级、成员、任务模板与候选、课堂任务、师生看板、周报和过程性评价的正式响应验收使用同一组对照：合法响应、正式值与旧值冲突、仅有旧包装或别名，以及端点允许的空、零、null 或精简投影。先用 `test:contracts:list` 核对相关合约，再执行相同范围。有正式分页的入口分别覆盖短页和越界空页，具体回末页逻辑沿用各页面合同。
- 过程性评价合约同时核对辅助班名正确、错班或读取失败时对已确认成绩的影响。
- 过程性评价和 AI 分析分页合约覆盖短页和越界空页。过程性评价继续核对班级和窗口。导出快照按自身的评价投影和上限验证。`course-edit.contract.spec.ts` 和 `classroom-edit.contract.spec.ts` 同时核对删除时的正式根错误码、状态及旧包装反例。
- 学生首次提交与显式历史核对由 `text-task-adapters.contract.spec.ts` 验证正式 ObjectId、乱序等价或空集合，以及缺失和非法行 ID。按次 AI 预览由 `task-submission-feedback-preview.contract.spec.ts` 验证关闭、合法空数组、相邻预览和教师正文隔离。
- 资源身份用含十六进制字母的混合大小写路径对照同一资源小写回执与另一合法 ID。迟交和学生状态验收覆盖各自正式的缺省、显式值与字段类型。课堂参与资格按服务端的正式开关验证开放入口。完整模板时间核对与候选精简投影分别验证。报表使用 0、0.75、1 核对比例单位，并以合法的 75 分核对正式评价分数。
- 文档-only 变化只做文档、链接、diff 与范围门禁，不机械运行 frontend build。
- 仅 lint 配置、开发依赖与静态 contract 变化时不为形式强制 build；应用源码变化后按影响执行，build 不替代 lint 验收。

设计命令时，对照仓库实际脚本和配置核实本文列出的 runner 与参数入口。执行前核验、discovery、定向执行、目标集合精确匹配及 `not_executed` 判定遵循[命令与运行环境核验](../codex-rules.md#命令与运行环境核验)，是否扩大回归遵循[最低充分证据](../codex-rules.md#最低充分证据)；本文只保留 EduForge 当前真实 runner 与命令入口。不得仅因“最终代码态”“为了保险”或追求形式完整而机械扩大完整测试套件。

## 5. Unit / Logic

当前前端的纯逻辑证据由第 4 节的 pure/static contracts 承担，包括展示格式化和 AI 状态转换。无独立 unit/component 套件。组件结构、文案或 selector 不应默认用脆弱快照重复维护。

## 6. HTTP E2E 与前端相关边界

- 登录、Session 创建/失效、角色/ownership、DTO、任务发布、Submission、Feedback、AI Feedback 请求与数据库终态，优先由 Backend testing playbook 中的 HTTP E2E 证明。
- “业务重要”不构成 Browser 升级理由。公开 API 可证明的合同，不在 Browser 再模拟请求矩阵。
- 前端 API helper/BFF 的静态 wiring 先由源码、typecheck/build 和 [Frontend API map](./handoff-frontend-api-map.md) 核对；只有真实 Browser origin、Cookie、credentials/CORS 或 Browser request behavior 无法由低层证明时，才进入 Browser 候选。
- 公开首页和案例可用已有 Next CLI 和独立空闲端口做一次性前端 HTTP 检查，临时将现有后端 origin 指向已确认无服务监听的本机地址；GET `/` 与三个详情应为 200、无登录重定向，metadata/正文与案例及链接匹配，未知案例地址应为 404。该证据不需要 backend、数据库、fixture、假后端或新增持久 runner，也不重新证明完整登录流程。

## 7. Scripted Browser Governance

### 7.1 准入

scripted deterministic Browser 只用于不可由 Pure/Unit/HTTP E2E 可靠证明的 Browser-native 语义，例如：

- Session Cookie 在真实 Browser 中的接收、持久化与隔离；
- 独立 BrowserContext 的身份/Cookie 隔离；
- navigation 或 reload 对登录态的 Browser lifecycle 影响；
- credentials、CORS、origin 与真实浏览器请求行为；
- BFF/Set-Cookie 必须经真实 Browser topology 才能证明的合同。

页面重要、流程短、selector 稳定、希望 CI 回归或属于黄金路径，都不单独赋予 scripted 资格。普通 API/DTO/业务分支、页面文案、组件层级、点击顺序和整条用户 workflow 不应 Browser 化。

Browser spec 的 expected contract 独立冻结与自证闭环防线遵循[独立判定依据](../codex-rules.md#独立判定依据)和[Browser 证据执行方式与专项自证防线](../codex-rules.md#browser-证据执行方式与专项自证防线)。current production code 可以用于 wiring、selector 与 integration discovery，但不得成为 expected behavior 的唯一事实来源。

### 7.2 Micro-profile

合格资产必须保持薄：

1. 一个 profile 聚焦一个 Browser-native 合同，只含 1–4 个紧密相关场景。
2. 使用最小合法前置，不把教师/学生完整业务主链塞入 scripted body。
3. 只断言 Browser 不可替代事实；服务端终态复用既有 HTTP E2E，必要时才增加最小 verifier。
4. 一个 profile 的完整证据闭环原则上保持同一 Git code state、同一最小前置、一次 Browser execution、确有必要时一次对应 verifier，以及一次精确 cleanup。
5. 不同 profile 的前置、执行、证据与 cleanup 相互独立；后续其他 profile 失败，不自动推翻已经完整闭环并通过的 profile。
6. 仅为合格合同增加必要资产；当前 micro-profile 使用 synthetic upstream，不需要 Browser DB、业务 fixture 或 test-only UI hook。

profile 不以 assertion 数量衡量完整性或覆盖率，只断言其明确负责的 Browser-native contract。若断言开始大量涉及 API 组合、数据库内部状态、普通 UI copy、内部 count 或其他非 Browser-native 事实，必须重新选择证据层并下沉到 Pure / Static、Unit / Logic、HTTP E2E、仅在未来真实需要时采用的 verifier，或 static gate；不得为增加 assertion 数量扩大 Browser profile。

Profile 内信息按用途区分：

- **Contract assertion**：该 profile 正式负责的合同；不满足时可以使 profile fail。
- **Diagnostic information**：仅用于排障、观察或定位；除非已经明确锁定为正式合同，不得因其与某次历史偶然值不同而使 profile fail。

readiness 轮询次数、request 事件数量、内部日志数量和 synthetic upstream 内部计数默认属于 diagnostic information，不自动升级为合同。

synthetic upstream、synthetic HTML 或 probe topology 可以证明明确声明的 Browser primitive / Browser runtime semantic，证据等级严格限于该合同；不得据此声称当前真实产品 UI、真实用户业务流程、真实 backend integration 或 production environment 已通过。

新增候选仍须先报告证据缺口与准入理由，再评估现有标准 Playwright 的配置与执行边界；runner 和依赖的存在不自动赋予资格，不得私建 Browser runner 或无故安装依赖。

scripted Browser 采用以下止损：

- 静态审计已经确认某 profile 的主要断言是 UI semantic 时，不必先让它失败若干轮；直接放弃 scripted 方案，转为 Agent-assisted、Human 或更合适的低层证据。
- 对真正合格的 non-UI scripted profile，测试资产自身只允许一次最低充分修复。
- 同一种 execution mode / asset 方案连续两轮主要因 `spec/test`、`fixture`、`support/runner`、`environment` 或 `tool_limitation` 失败时，禁止第三轮机械 patch / rerun；必须重新选择 evidence layer、execution mode 或 profile 设计。

该止损防止 scripted Browser 退化为 locator 维护、sleep / timeout 堆叠、testid 扩张或 UI 自动化泥潭；明确的 product contract violation 仍按产品问题处理，不能用模式切换掩盖。

### 7.3 Current Micro-profile

- 配置：`frontend/playwright.browser.config.ts`；spec：`frontend/test/browser/bff-cookie-isolation.browser.spec.ts`；合成上游：`frontend/test/browser/support/browser-probe-upstream.mjs`。与 `test/contracts` 物理分离，使用系统已安装的 Google Chrome Stable：`browserName: "chromium"` 表示浏览器引擎，`channel: "chrome"` 选择系统 Chrome；不硬编码安装路径，不回退到 Playwright Chromium。
- 安装项目依赖使用锁文件对应的 `npm ci`（Windows PowerShell 可用 `npm.cmd ci`）；当前 `@playwright/test` 不在 npm 安装时自动下载浏览器。此 profile 不执行 `playwright install`、`playwright install chromium` 或重新初始化 Playwright 脚手架，也不需要预先提供业务数据。Chrome 缺失时报告环境前置未满足，不自动安装或切换浏览器；不删除其他项目可能共用的 `ms-playwright` 缓存。仅运行 contracts 不需要 Chrome。
- Chrome 可独立自动更新，执行 Browser 验证时记录实际 Chrome 与 Playwright 版本；锁文件固定 npm 依赖，不固定系统 Chrome 版本。
- 此 profile 核对真实 Browser 接受 `Set-Cookie` 并存入 Context、HttpOnly 限制 `document.cookie` 访问、后续请求自动发送 Cookie，以及独立 Context 的 Cookie/Storage 隔离。代理转发和后端实际会话校验的证据分工见第 8 节的认证验收。
- 两个场景分别验证同一 Context 的 Cookie roundtrip，以及独立 Context A/B 的 Cookie、localStorage 与 sessionStorage 隔离。只导航到非 UI BFF route 并使用 Browser primitive，无 UI locator、表单、点击、视觉或业务页面断言。
- Topology：系统 Chrome → real Next.js frontend origin → `/api/proxy/*` BFF → Node 标准库 synthetic upstream `/api/*`。Playwright `webServer` 托管两个服务，使用 health/BFF echo 就绪检查，`reuseExistingServer: false`，退出时回收其创建的进程；不复用来源不明的已有服务。
- 默认 frontend `127.0.0.1:3100`、upstream `127.0.0.1:5100`；分别用 `EDUFORGE_BROWSER_FRONTEND_PORT`、`EDUFORGE_BROWSER_UPSTREAM_PORT` 覆盖。端口必须不同且专用，不允许 3000/5000；冲突时选择其他空闲端口，不终止已有进程。frontend 的 `FRONTEND_URL` 由 runner 显式设为 frontendOrigin，`FRONTEND_BACKEND_ORIGIN` 显式设为该 synthetic upstream，运行真实 Next dev/BFF，涉及同一 `.next` 的命令必须串行。
- 本 profile 不启动真实 backend、不连接任何数据库、不写磁盘业务数据。探针使用专用合成 Cookie `eduforge_browser_probe`，不使用真实 session Cookie；不需要 Browser acceptance DB、业务 fixture 或数据库 cleanup。

从 `frontend` 目录独立执行：

```powershell
npm run test:browser:list
npm run test:browser
```

先核对 discovery 仅包含该 micro-profile，再正式运行；contracts 继续使用第 4 节的独立命令。

## 8. Agent-assisted Browser Smoke

目标是证明当前真实产品流程在真实 Browser 中可操作。它使用预先冻结的业务目标，允许 Agent 适应不改变合同的布局或普通文案变化；结果只能记录为 `Agent-assisted Browser smoke`，不能写成 deterministic CI regression。

正式响应冒烟可用真实 Next 与本机内存上游串联师生页面。核对成员请求的实际目标、写回执待核对期间的请求次数、空看板、周报学生数、空评价和学生看板显式恢复。记录合成输入与实际页面结果，完成后关闭验收会话、标签和自有服务。该场景数据库用途为 `none`。

教师报表冒烟核对 AI 指标中的正式成功计数和空标签、快照拒绝旧包装后显式刷新恢复。矛盾发布回执保留原选择和待核对状态，记录刷新前后的实际 POST 次数。其他回执组合由无库合约覆盖。

收尾冒烟集中查看混合大小写路由及一次写后确认、师生逾期缺省下的提示和提交门禁、发布矛盾回执后的原选择和实际 POST 次数。记录合法输入与受控异常响应各自的页面表现，并将合约用例用于其余状态组合。

**本机浏览器与登录会话选择**

冒烟验收的独立登录会话由不同浏览器提供，按 Codex 内置浏览器、Chrome、Edge 的顺序选择；每个浏览器承担一个独立登录会话。

| 当次冒烟需要 | 默认选择与备用顺序 |
| --- | --- |
| 1 个会话 | 优先使用 Codex 内置浏览器；不可用时使用 Chrome，再不可用时使用 Edge。 |
| 2 个独立会话 | 默认使用 Codex 内置浏览器和 Chrome；其中一端不可用时，由 Edge 补位。 |
| 3 个独立会话 | 使用 Codex 内置浏览器、Chrome 和 Edge，各提供一个独立登录会话。 |
| 多个标签共享登录状态 | 在同一浏览器配置的普通窗口中打开多个标签页，适用于跨标签换号、旧页回执和同账号并发编辑等场景；使用 Chrome 或 Edge 时，这些标签必须位于本次验收新开的窗口内。 |

浏览器可用须同时满足 Codex 能控制、能访问验收站点。需要多个独立会话时，各浏览器分别登录同一验收站点，随后逐端刷新并核对当前账号和角色，再开始操作。

使用 Chrome 或 Edge 进行冒烟验收时，必须为本次验收新开浏览器窗口，不直接使用用户原有窗口。可以沿用已经运行的浏览器进程和默认 profile，不要求另建进程或 profile。验收完成、失败或中止后的收尾均须关闭本次新开的验收窗口；只关闭本次创建的窗口，不关闭用户原有窗口或结束已有浏览器进程。

新开窗口不代表新增独立登录会话。同一浏览器的多个窗口、标签、无痕窗口、profile 或 BrowserContext 均不作为本节独立会话组合的替代方案。可用浏览器数量不足时，对依赖缺失会话的验收场景如实记录 not_executed，并说明缺少的浏览器及原因，不得将共享登录状态的窗口计作独立会话。

当前路由支持的候选主链如下；每次只按任务影响和数据前置选择需要的链路：

| 候选链路 | 当前真实路由与目标 |
|---|---|
| 公开首页选择案例 | `/` 的 `1536×864`、`1280×720` 与 `390×844`：记录两个桌面的实际纵向溢出，核对顶部品牌、平台介绍、单案例预览、登录和备案可达。默认 OrbitPass，点击及 ARIA tabs 的左右/Home/End 键切换三案例后，左侧“查看协作案例”的链接目标与实际进入的详情均须匹配当前选择，焦点与所选状态一致，无自动轮播。窄屏先平台后预览，自然滚动、无页面横向溢出，不靠隐藏/裁剪/缩放达成一屏 |
| 公开案例独立阅读 | 当前预览的详情链接进入对应案例，返回首页及切换案例可用；点击切换、直接访问/刷新及浏览器后退时，核对分段导航仍为跨页链接，当前项的视觉强调与 aria-current 对应当前路径；核对三页类别首行一致、六步骤按序纵向展开（含 PatchDock 的 2、3 步）、展开后的代码采用统一深底浅字且键盘局部横滚可用；窄屏标题、时间轴与差异区可读，无页面横向溢出；共享布局不重复完整设备矩阵。公开阅读与手动切换无业务 API、登录预取或模型请求，不提交账号或访问真实业务服务 |
| 教师建课/班与发布 | `/login` → `/teacher/courses` 或 `/teacher/classrooms` → `/teacher/tasks` → `/teacher/classrooms/[classroomId]/tasks`；证明可创建/选择教学容器、创建或选择已发布模板并发布课堂任务 |
| 教师查看教学状态 | `/teacher/classrooms/[classroomId]/dashboard`，按任务需要进入 submissions、learning-trajectory、review-pack 或 AI metrics；证明当前状态与导航可理解、可操作 |
| 教师查看 AI 成效报表 | `/teacher/classrooms/[classroomId]/ai-learning-analytics`。在 APP 已生成组合响应后暂缓交付，期间由合成学生经正式入口入班，分别核对在途页面和刷新后的两区。另查受权概览降级时学生区错误与旧行退出。任务候选、身份与主分析请求分别计数 |
| 学生完成任务 | `/login` → `/student/dashboard` → `/student/classrooms/[classroomId]/tasks/[classroomTaskId]` → `/student/submissions/[submissionId]`；证明查看已发布任务、提交代码、查看/请求 AI Feedback，并在产品允许时再次提交 |
| 教师查看提交与反馈 | `/teacher/classrooms/[classroomId]/tasks/[classroomTaskId]/submissions` → `/teacher/submissions/[submissionId]`；证明教师能进入提交详情并查看或补充反馈 |

AI 学习成效分析响应验收可用真实 Next 和本机内存上游核对排除项 ObjectId 大小写归一、学生详情显示及错误导航、组合读取失败与独立概览降级。分别记录分析 GET 和任务候选 GET，数据库用途为 `none`。

这些是候选 smoke，不是每个任务都要全部执行，也不表示尚未执行的流程已通过。未来产品方向不得提前写成当前 smoke。

公开首页和详情在已有可用交互式 Browser 工具时执行上述 Agent-assisted 检查；不下载 Browser、不新增 scripted UI 测试或运行无关 Cookie profile。工具不可用时逐项记为 not_executed，列明未完成页面动作；案例验收标准不计入项目真实测试结果。

文本教学任务的真实前后端 smoke 由 Agent 操作实际师生页面：课堂发布、源码与独立说明保存/历史回读、权限内 AI 申请与实际 stub 反馈、教师人工反馈、学生修订，以及任务关闭后的只读访问。它补充真实页面 wiring、防重复入口、正常冷却、失败后的显式核对与恢复、批阅草稿保护和代表性 CSS viewport 的客观可操作性；不重复完整服务端攻击矩阵或 pure 精确乱序。合成账号、前置、受控 APP Processor 与 ADMIN 精确清理引用 [Backend testing playbook §6.2](./handoff-backend-testing-playbook.md#62-文本教学任务专用-smoke-支持)，不在此复制 fixture 字段。

该执行方式是 Agent-assisted interactive Browser smoke，不是 scripted UI golden path 或 CI 资产。实际命令、请求、截图、结果与资源收尾归当次报告；stub 不证明真实模型质量，教学可理解性与真实课堂效果仍由 Human/真实教学验证承担。

学生提交详情的异常响应恢复使用可见学生会话、真实 Next 和无库受控上游。页面由合法详情切换到畸形 200 后显示加载失败，页内重试取得合法响应后恢复原文和编辑入口。详情及精简提交回执的判定由 `text-task-adapters.contract.spec.ts` 负责，真实存储及公开 HTTP 行为由后端验收负责。

教师模板资料引用 UI 变更按实际影响选择 smoke：创建页无引用入口且请求省略引用；无引用模板编辑/只读栏目隐藏；有引用编辑会话在修改、非法输入、失败及清空保存/局部刷新后保持栏目，完整重载按持久值决定显示；未变更省略、正式 API 补引用后重新打开；只读仅显示完整分组文件列表；桌面/窄视口长文本滚动与编辑草稿保护。共享/归档权限、真实后端资源拒绝和学生公开页隐藏仅在对应边界受影响时复验。复用同一隔离基础及后端 §6.2 支持；不增加 scripted UI spec，不调用模型，不以历史后端通过代替当前页面证据。

认证安全验收按职责分层：`auth-security.contract.spec.ts` 直接调用生产纯 helper，证明可信 frontend origin、safe-next、密码码点/UTF-8 字节边界及稳定错误分类；不以源码字符串或实现返回值生成 expected。真实 SSR HTTP 使用一次性内存 upstream / 攻击观察端与独立 Next，经 `/teacher/account` 的 layout → role gate → `getMe` 触发，证明恶意 Host/forwarded 输入不改变 BFF 目标、请求内 Cookie 到达可信上游且不到攻击端，以及 3xx 不自动跟随。入口被 Next 拒绝不构成该证明；观察端须有无 Cookie 连通性正控。该探针不连接数据库，与 `.next` 写入及真实 APP 验收串行，结束后精确回收，不建立长期 runner。

四认证表单的 Agent-assisted smoke 使用 [Backend 窄认证 fixture](./handoff-backend-testing-playbook.md#窄认证-smoke-支持) 与受控 APP，核对 Login 的失败保留、成功清空与 next、Change 的正式改密和会话恢复、Forgot 通用成功与冷却、Reset 缺失/无效 token；少量代表性操作核对 pending 禁用和重复提交门禁。页面上的探针失败、Reset 成功/策略/普通 400/不确定结果可使用工具原生的精确临时拦截或延迟。受控响应只证明当前真实页面 UI，不证明真实 backend 重置成功或邮件送达；backend 凭据生命周期事实由后端既有 HTTP 证据承担。没有工具支持的具体交互、拦截或延迟逐项记 `not_executed`，归第二批前端交互验收，不能以纯合同/API/源码替代。实际执行和 cleanup 结果归任务报告。

换号后的业务写入由 `auth-security.contract.spec.ts` 核对页面账号请求头、缺少账号时的本地拦截、普通冲突和账号冲突的区分，以及成功回执到达后再次核对账号。该合约也直接调用生产 Next 代理 handler，以受控上游核对页面账号头转发、缺值处理、无关头剔除，以及登出清 Cookie 回执的传递。定向执行使用 `npm.cmd run test:contracts:list -- auth-security.contract.spec.ts` 确认发现范围，再用 `npm.cmd run test:contracts -- auth-security.contract.spec.ts` 实跑。请求到达 Nest 后的真实会话、路由权限和业务写入保护由后端 guard 测试和 HTTP E2E 覆盖。浏览器原生 Cookie 和 Context 合同见第 7.3 节。

师生顶栏退出的合同覆盖页面账号请求头、缺账号时停住及退出成功后直接使用回执。Browser 用同源双标签先建立一个旧页，再换号，核对旧页退出提示及另一标签仍已登录。正常退出另查首页和会话失效。

`teacher-feedback-edit.contract.spec.ts` 覆盖字段级预期原文、换行比较和冲突核对，以及完整 POST/PATCH 回执确认、原始 POST 省略字段、后续合法并发修改、纯空白正文的非正文编辑和同毫秒复读。真实 Next 页面使用可见教师会话核对待确认回执、草稿保留、显式读取和写请求次数。同字段冲突与不同字段保存可沿用同一教师双标签验收。

正式页面按 Agent-assisted Browser smoke 验证教师创建、学生提交或入班，并以同账号多标签正常保存作对照。使用隔离的 Browser APP 和合成账号，填写前刷新核对身份。在同一网页登录上下文保留原标签，另一标签换号后从旧标签提交，记录页面提示、浏览器与 APP 请求数、原草稿结束及独立回读的资源归属。若工具能精确延迟一次真实成功回执，可在 APP 接受原账号写入后换号，验证原响应不会驱动新账号页面。迟到登出回执另行记录。证据、未执行场景及精确清理由当次报告记载。

## 9. Human Smoke

Human smoke 保留以下唯一职责：

- 页面信息层级是否清晰，学生完成任务的认知负担是否过高；
- AI Feedback 的教学表达是否合适、是否可能造成误解；
- 教师是否能快速理解看板、Submission、Feedback 与 Review 类界面并形成教学判断；
- 页面是否符合 Frontend design baseline 的一致性、可读性与克制改动原则；
- 真实教学流程是否合理，以及必须由实际教师/学生判断的体验。
- 公开工程案例是否有吸引力、协作与验收叙事是否易懂且贴合教学，以及青绿视觉是否符合预期；这类签收由用户审阅，客观页面现象与教学理解、视觉判断分开报告。

自动化或 Agent 可以收集客观现象，不能把主观体验、教学专业判断或真实使用合理性伪装成自动化通过。

Human smoke 有独立证据职责，不是 scripted Browser 或 Agent-assisted Browser 执行失败后的默认降级或兜底。若 Agent-assisted 因工具或执行环境不可用，而客观 UI flow 确由人实际完成，可以记录为 `human manual evidence`，但必须准确标记实际执行方式；除非对应自动化层确实执行并完成，不得报告为 `Agent-assisted passed` 或 `scripted Browser passed`。

## 10. Database / Fixture Coordination

- 后端已建立独立 Browser acceptance database foundation 与受控 backend launcher，和普通 HTTP E2E database 实现 database-level isolation；用途与配置见 [Backend testing playbook](./handoff-backend-testing-playbook.md)。文本教学任务已有薄专用准备、只读核验、受控消费与 cleanup 入口，见后端手册 §6.2；与 Browser 工具、HTTP APP backend 分进程执行。
- FT-02 BFF Cookie/Context micro-profile 的数据库用途仍为 `none`，只使用内存 synthetic upstream 和独立 BrowserContext，不启动 backend、不连接 DB，也不需要业务 fixture、verifier 或数据库 cleanup。
- 任何写入型 Agent-assisted/Human smoke 在执行前必须明确环境、实际 database、合成账号/数据 ownership 与 cleanup；不得复用来源不明的服务或账号，也不得与可能清理 `eduforge_test` 的 E2E 并行。
- 后续写入型 Browser acceptance 资产须在现有 DB foundation 上单独建立明确的 fixture、ownership 与 cleanup 合同；namespace 不能替代数据库用途隔离。

## 11. Test Selection Rules

推荐证据选择顺序：

> Pure / Static → Unit / Logic → HTTP E2E → Scripted Browser micro-profile → Agent-assisted Browser smoke → Human smoke

这不是逐层全部执行。先使用第 3 节分类确认风险来源，再用紧凑的 Q1/Q2/Q3 选择主证据：

1. **Q1：不用真实 Browser 能可靠证明吗？**能则使用 Pure/Static、Unit/Logic 或 HTTP E2E 等更低层证据；HTTP 可以证明的合同，不因业务重要升级成 Browser。不能才进入 Browser evidence 判断。
2. **Q2：Browser 要证明 Browser-native semantic 还是 UI semantic？**BrowserContext、Cookie、HttpOnly、Storage、origin、CORS / credentials、browser lifecycle 与浏览器原生网络行为，可以评估 scripted deterministic micro-profile；页面流程、可见内容、按钮交互、locator 与用户任务完成路径属于 UI semantic，默认 Agent-assisted。
3. **Q3：是否需要主观判断、教学合理性、UX 质量、真实设备体验或专业人员判断？**需要则由 Human smoke / Human verification 承担。

同一风险只设一个主证据 Owner，其他层只补不可替代边界；scripted Browser 只证明 Browser-native semantic，当前真实产品 UI 的客观语义默认 Agent-assisted，Human 保留主观、教学与真实设备职责。

**Happy Path First：**证据实施顺序为：先证明正常主链可用；再补高价值 defensive / non-UI Browser 风险；再补少量代表性 recovery；最后处理工作包收口型证据。Happy Path 尚未稳定时，不持续扩大低频异常状态矩阵。该顺序是通用治理，不在本文提前定义未来业务流程。

**Failure Attribution：**测试失败不自动等于产品失败；先归因，再决定修改 production code、test/spec、fixture、runner/support、environment 或 execution mode。

| 归因 | 语义 |
|---|---|
| `product` | 稳定复现且违反已冻结的正式产品合同 |
| `spec/test` | 测试合同、断言、选择器或测试实现错误、过时或不充分 |
| `fixture` | 测试前置数据、账号、namespace 或生命周期不满足既定测试合同 |
| `support/runner` | 测试支撑、进程编排、等待方式、runner 配置或资源回收问题 |
| `environment` | 端口、构建产物、配置、依赖服务、权限或执行环境不正确 / 不可用 |
| `tool_limitation` | 当前工具或 execution mode 无法可靠产生、观察或证明目标事实 |
| `not_executed` | 目标测试没有形成一次有效执行，不能记为 passed 或 failed product evidence |

`spec/test`、`fixture`、`support/runner`、`environment` 或 `tool_limitation` 失败，不自动等于 production code / product failure，也不等于 Browser evidence passed。目标测试未实际执行时按正式治理记录 `not_executed`；因环境、权限、工具或其他明确条件无法继续时，在执行报告中说明具体阻断原因。若 Browser-only 合同没有形成可信 Browser evidence，即使未发现产品 bug，也必须准确报告“Browser 验证未闭环”或等价事实，不能报告 Browser passed。

测试基础设施故障不得自动推翻在当前仍适用代码态上已经形成、完整精确且仍有效的既有证据；但其他已有证据也不得替代当前目标明确要求的 Browser-only evidence。

## 12. Explicit Non-goals

- 不追求 scripted Browser 数量、Playwright 覆盖率或 UI golden path CI。
- 不把 Browser 当作普通 API、DTO、权限、并发或数据库终态测试的替代品。
- 不批量新增前端 unit/component snapshot，不安装依赖，不建设私有 runner。
- 不把尚未实现的未来产品流程写成当前设计或 smoke 事实。
- 不在本文保存逐轮测试日志、截图清单或 release notes。

## 13. Current Known Gaps

None currently recorded.
