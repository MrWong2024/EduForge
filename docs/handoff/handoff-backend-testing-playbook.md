# EduForge 后端测试治理手册

## 1. 适用范围与职责分工

本手册维护 EduForge 后端测试入口、证据能力、实际命令、进程与数据库用途映射、专项前提、夹具清理与失败恢复，以及 Browser 验收所需的后端支持。

工程决策和执行要求见[共同规则](../codex-rules.md)，HTTP 证据与资源管理见[后端 E2E 规范](../e2e-testing.md)，账号、权限和索引治理见[数据库规范](../database-conventions.md)。项目配置以 [Backend Config Matrix](./handoff-backend-config-matrix.md) 为准。前端测试、Browser 证据选择和页面验收见 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md)。

仅在上述项目事实变化或说明存在实质失真、遗漏时同步。单个测试文件的增改不自动触发更新。

## 2. 当前测试分层与证据选择

按[独立判定依据](../codex-rules.md#独立判定依据)、[可达性与防御边界](../codex-rules.md#可达性与防御边界)和[最低充分证据](../codex-rules.md#最低充分证据)确定预期、测试入口及扩大验收的范围。同一合同可分层验证不同机制，例如单测核对错误分流，HTTP 核对真实拒绝和数据库终态，页面核对请求发起与草稿保留。

| 要证明的事实 | 项目入口与证据范围 |
|---|---|
| 静态约束与编译 | ESLint 检查规则，TypeScript 检查完整项目类型，Nest 构建验证可编译性。覆盖范围见[静态检查与单测](#41-静态检查与单元测试)。 |
| 局部规则、Service、Controller 或脚本 | Jest + ts-jest 运行 `src/`、`scripts/` 单测，覆盖纯函数、调用参数、业务分支及受控失败。 |
| 整条记录公共版本合同 | `record-version.spec.ts`、`all-exceptions.filter.spec.ts` 核对版本边界、条件片段与错误投影。`test/record-version-contract.e2e-spec.ts` 在隔离 Nest 模块中通过 Supertest 和正式 `configureApp` 验证参数绑定、真实校验管线及异常过滤器，不覆盖业务路由、Guard 或数据库并发写入。 |
| 正式 HTTP API | `test/` 中使用 Supertest 经过实际 Nest 入口的套件，可验证路由、会话、Guard、Pipe、DTO、资源权限、回执与独立 MongoDB 回读。以[实际执行的机制](../e2e-testing.md#1-适用范围与证据边界)为限。 |
| 真实数据库集成 | `test/sync-indexes.e2e-spec.ts` 用 MongoDB 和正式 CLI，不启动 HTTP 应用。`test/` 路径、`*.e2e-spec.ts` 文件名和 `test:e2e` runner 均不能单独证明 HTTP 链路。 |
| 确定性非 UI Browser | 前端 [FT-02](./handoff-frontend-testing-playbook.md#5-非-ui-浏览器脚本验收) 用真实 Next、BrowserContext 和内存合成上游验证 BFF、Cookie 与浏览器隔离，不启动后端、不连库。 |
| 页面操作与人工判断 | [Agent-assisted Browser smoke](./handoff-frontend-testing-playbook.md#6-真实页面与人工验收) 验证实际页面操作和跨层接入，教学质量等主观结论由人工判断。脚本准入见 [Browser 验收方式与证据要求](../codex-rules.md#browser-验收方式与证据要求)。 |

## 3. 运行环境与数据库隔离

按[数据库用途与环境隔离](../codex-rules.md#数据库用途与环境隔离)判断每个进程实际连接的目标。Jest、Playwright、脚本名、`NODE_ENV` 和文件后缀都不能代替用途核验。开发、迁移、运维和真实数据操作按共同规则区分 `development` 与 `production_or_operations`，后者也涵盖非生产环境的相应操作。

| 进程 | 用途与职责 |
|---|---|
| 静态检查、离线单测、离线脚本回归、公共版本隔离 HTTP 测试、Browser runner | `none`。不连库，Browser runner 不持有 MongoDB URI。 |
| 普通 HTTP E2E 与真实数据库集成 | `standard_test`，使用 `backend/.env.test`，目标 `eduforge_test`。 |
| Browser 后端、文本任务 `process-ai` | `browser_acceptance`，分别是监听 HTTP 的 APP 和不监听的独立 APP 上下文。 |
| 文本 `prepare/inspect/cleanup/replace`、窄认证 `prepare/inspect/cleanup` | `browser_acceptance`，各次调用为独立 ADMIN 进程，不加载 AppModule。 |

两种实库用途分库、分进程、分配置。Browser 只从 `backend/.env.browser-acceptance` 取用途和单一 `MONGO_URI`，目标 `eduforge_browser_test`。当前[独立本机账号例外](../database-conventions.md#25-用户明确授权的独立本机环境例外)和连接映射见[配置矩阵](./handoff-backend-config-matrix.md#1-数据库连接串与索引治理)。共用账号、配置键或 URI 仍须分开 APP 与管理操作。

### 3.1 配置加载

- 在独立 shell 启动，清除继承的主库、管理、Browser 连接和用途变量，隔离邮件、AI、调试与故障开关。普通实库验收显式设置 `NODE_ENV=test` 和 `EDUFORGE_DATABASE_PURPOSE=standard_test`。普通解析器在 test 下可缺省用途，[索引集成](#sync-indexes-定向验收)明确拒绝缺省或继承连接。
- 普通 AppModule 在 test 下依次读取 `.env.test`、`.env`，须排除通用文件和 shell 残值干扰。使用 `test/helpers/auth-test-environment.ts` 的套件在导入 AppModule 前暂存并清除受管配置，核对 `.env.test` 中的环境与用途，只取目标连接，设置 stub、Worker 关闭和邮件 log，拦截 `ConfigModule.forRoot` 使其忽略环境文件，结束后恢复。
- `src/config/database-purpose.spec.ts` 离线验证用途、URI、库名及 Browser 启动门禁。运行时覆写按[实际读取时点](../e2e-testing.md#22-配置注入与运行时覆写)判断。

### 3.2 实际连接核验

连接前核对任务允许的用途、URI 声明和目标库。连接后逐条读取实际库名并逐字比对，未通过不得写入或清理。本机使用单节点副本集 `rs0`，URI 声明 `replicaSet=rs0`，唯一公布成员为 `localhost:27017`，须为可写 PRIMARY。按专项检查回环节点、选中地址、`authenticatedUsers` 和 `authenticatedUserRoles`。本机认证 helper 要求身份和角色各唯一且均为 `root@admin`，不得仅凭 URI 推断。

按套件核对默认连接、命名课堂事务连接和独立回读连接。`submission-edit` 和 `classroom-text-task-contract` 用关闭自动建集合与索引的 `openAuthTestConnection` 覆盖默认连接。课堂 AI 学习分析及百炼上下文保留应用默认连接，不可将独立回读连接的禁建设置外推到应用。`test/helpers/assert-report-snapshot-e2e-connections.ts` 还核对三条连接各自使用不同 MongoClient、定时 Worker 关闭、命名连接可提交只读快照。涉及事务交错时先确认要求的事务可提交。Browser 启动核验见[专用后端](#71-专用后端启动与就绪核验)。

<a name="4-真实命令"></a>

## 4. 测试命令与执行前提

本章命令在仓库的 `backend/` 目录运行，使用已安装的本地依赖。实库执行前先核对[运行环境](#3-运行环境与数据库隔离)、[操作授权](#44-写入清理及索引操作前提)及对应[专项前提](#5-专项测试资产与验收入口)。

### 4.1 静态检查与单元测试

| PowerShell 入口 | 实际范围 |
|---|---|
| `npm.cmd run lint` | ESLint 检查 `src/`、`test/`、`scripts/` 下的 TypeScript。相同范围的 `lint:fix` 会写文件。 |
| `npm.cmd run typecheck` | `tsconfig.typecheck.json` 覆盖上述三处，不生成编译产物或增量缓存。[全量类型检查门禁](../codex-rules.md#typescript-全量类型检查门禁)按共同规则执行。 |
| `npm.cmd run build` | Nest 构建，`tsconfig.build.json` 排除 `test/` 和 `**/*spec.ts`。 |
| `npm.cmd run test -- --runInBand` | 普通 Jest 的 `rootDir` 是 `backend/`，发现 `src/`、`scripts/` 下的 `*.spec.ts`。`test:cov` 仅收集 `src/` 下的 TypeScript 和 JavaScript，输出至仓库根目录的 `.local/deliverables/coverage/`。`test:watch` 不用于正式验收。 |

`test:e2e` 通过 `node --experimental-vm-modules` 启动本地 Jest，使用 `test/jest-e2e.json`，根目录为 `backend/test/`，发现 `*.e2e-spec.ts`。无需另设 `NODE_OPTIONS`。

### 4.2 定向测试

两个示例各用一个干净的 PowerShell 进程，均从 `backend/` 执行。用 `--silent` 去掉 npm 的脚本标题，只有发现成功且唯一绝对路径与目标一致才执行。离线示例不加载真实环境文件，不继承数据库、邮件或模型凭据。

```powershell
$ErrorActionPreference = 'Stop'
$env:NODE_ENV = 'test'
$file = './src/modules/users/password.utils.spec.ts'
$target = (Resolve-Path -LiteralPath $file).Path
$found = @(npm.cmd --silent run test -- --listTests --runInBand --runTestsByPath $file)
if ($LASTEXITCODE -ne 0 -or $found.Count -ne 1 -or $found[0] -cne $target) {
    throw 'Unit discovery failed or mismatched'
}
npm.cmd run test -- --runInBand --runTestsByPath $file
if ($LASTEXITCODE -ne 0) { throw 'Unit failed' }
```

定向或全量验收中的 `./test/record-version-contract.e2e-spec.ts` 均用 `test:e2e` 按显式路径发现并在独立离线进程执行。设置 `NODE_ENV=test`，数据库用途为 `none`，不加载 AppModule、真实环境文件或 `standard_test` 连接配置。

实库示例会执行[认证集合与 Session 索引准备](#51-认证与凭据生命周期)。先确认具备对应权限且无其他认证写入者。

```powershell
$ErrorActionPreference = 'Stop'
Remove-Item Env:MONGO_URI, Env:MONGO_ADMIN_URI, Env:BROWSER_ACCEPTANCE_APP_MONGO_URI, Env:BROWSER_ACCEPTANCE_ADMIN_MONGO_URI -ErrorAction SilentlyContinue
$env:NODE_ENV = 'test'
$env:EDUFORGE_DATABASE_PURPOSE = 'standard_test'
$file = './test/users-me.e2e-spec.ts'
$target = (Resolve-Path -LiteralPath $file).Path
$found = @(npm.cmd --silent run test:e2e -- --listTests --runInBand --runTestsByPath $file)
if ($LASTEXITCODE -ne 0 -or $found.Count -ne 1 -or $found[0] -cne $target) {
    throw 'E2E discovery failed or mismatched'
}
npm.cmd run test:e2e -- --runInBand --runTestsByPath $file
if ($LASTEXITCODE -ne 0) { throw 'E2E failed' }
```

选择多个文件时按同一显式路径集合发现并逐一核对，不得漏项或多项。`--listTests` 只发现文件。需要按标题筛选时，在正式执行参数末尾追加 `-t '标题正则'`，核对实际执行的用例名及数量。故障轮按[故障注入表](#62-故障注入与恢复)判读非零退出。

### 4.3 全量及跨套件执行

确需全量 E2E 时，在普通测试环境先用 `npm.cmd --silent run test:e2e -- --listTests --runInBand` 发现完整集合，核对后按专项分组，用相同 runner 和显式路径执行，逐组核对执行结果。`--runInBand` 仅在一次 Jest 运行内串行，不能提供进程隔离。

共享认证集合的实库套件串行执行。认证实库组与 `sync-indexes` 集成分别启动 Jest，后者单独整文件运行。课程与班级生命周期、教学资源写入、课堂文本合同、提交冷却、作品编辑、报表快照与读取交错、学习分析、百炼上下文及定时 Worker 停机等已有独立运行要求的专项，逐文件发现并在独立进程串行执行。逐项等待进程退出和资源收尾，避免全库 Job 消费、屏障和夹具相互干扰。故障轮与正常轮分开，满足共同运行条件的套件可以组合。

### 4.4 写入、清理及索引操作前提

产生本轮数据的后端 E2E 须在执行前分别确认写入与精确清理授权，长期保留 namespace 不豁免本轮清理。按套件、夹具及应用初始化的实际行为，另核对建集合、建索引、替换、重建和删除范围。普通数据写入授权不包含索引删除等管理操作，已有明确授权可沿用。不得为满足空库、已有索引或独占前提而清库、删除外来数据或扩大管理范围。

### 4.5 执行结果判定

按[命令与运行环境核验](../codex-rules.md#命令与运行环境核验)和[验收责任与完成判定](../codex-rules.md#验收责任与完成判定)逐项报告。未启动或因命令错误未实际执行的目标检查（如文件发现失败后的正式测试）记 `not_executed`。已运行的环境或权限门禁记录实际拒绝，按是否为预期拒绝判定。实际断言失败保留失败结果，已派发但终态无据的操作记 `unknown` 并先核实。后续阻断不覆盖已完成项。

## 5. 专项测试资产与验收入口

按[定向测试](#42-定向测试)选择文件，按[夹具与恢复](#6-夹具资源清理与失败恢复)收尾。下列 E2E 短名对应 `backend/test/<短名>.e2e-spec.ts`，单测列出文件名或相对 `backend/` 的路径。接口、字段与业务不变量分别查 [API Map](./handoff-backend-api-map.md)、[DTO Cheatsheet](./handoff-backend-dto-cheatsheet.md) 和 [Service Map](./handoff-backend-service-map.md)。

### 5.1 认证与凭据生命周期

- 离线用 `password.utils.spec.ts` 核对 Unicode 码点、原文与 trim、UTF-8 字节及 bcrypt 前拒绝。到 `configuration.spec.ts` 和 `auth.controller.spec.ts` 查 Cookie Secure 的布尔来源与消费，到 `all-exceptions.filter.spec.ts` 查公开错误码白名单和 5xx 脱敏。`users.service.spec.ts` 验资料写前校验、条件未命中复核和改密版本边界，`session.service.spec.ts` 验会话准入，`password-reset.service.spec.ts` 验占位失败、时钟倒退和邮件失败的影响范围，`auth-index-initialization.spec.ts` 用 Nest 初始化验证两个认证服务不主动建索引。
- 实库 `auth-security`、`users-me`、`users-change-password` 走正式 `configureApp`、Cookie 解析、会话与角色守卫、全局校验和过滤器。按[认证合同](../auth-baseline.md)核对令牌哈希存储、有效会话上限、凭据版本、换号拒绝与处理器未执行、资料更新、登出清 Cookie 和旧会话失效。`users-me` 核对公开版本、PATCH 必填版本、无净变化、非法版本及上限，利用写入屏障与独立回读验证同版竞争、值改回原样后的旧版拒绝和资料与导入双向交错。
- `auth-security` 与 `users-change-password` 通过真实写入屏障及独立回读核对并发登录、改密迁入的会话额度及 `User.coordinationSeq`，区分先行改密、迁入回滚与正常提交。`auth-security` 验证申请占位不推进业务版本、重置单次消费、资料与改密或重置的交错，以及旧凭据清理边界，导入轮换见[用户导入](#import-users-定向离线回归)。不证明真实邮件送达。
- 三套均在启动应用前使用 `test/helpers/auth-session-indexes.ts`。同样调用 `prepareAuthSessionIndexes` 的还有 `teaching-resource-write-contract`、`classroom-report-task-status`、`process-assessment-csv-security` 和 `classroom-task-submission-cooldown`。先独占认证集合，核实无在途认证操作，`users`、`sessions`、`passwordresettokens` 均无文档。
- 只用正式 SessionSchema 和现有 sync-indexes CLI 预览、按授权限定执行、实际回读。可补建会话集合及必要索引，唯一允许删除的旧项为 `token_1`，键恰为 `{ token: 1 }`、`unique: true`，仅允许 `v/key/name/unique/ns` 元数据。其他删改即停。核对旧项消失、`tokenHash_1` 唯一及计划验收结果。收尾核对三类自有数据零残留。
- `auth-security` 与 `users-change-password` 使用三连接快照检查，前者还在默认连接执行 Session 快照聚合。`users-me` 逐条检查默认、命名事务、独立回读和导入连接，不据此声称执行了同一快照探针。

### 5.2 课程、班级与成员关系

`course-lifecycle`、`classroom-lifecycle` 在 Course 或 Classroom 实际写入后暂停事务，核对删课与建班、删班与入班或发布的两种提交顺序，比较双回执和独立回读。核对建班的 `Course.coordinationSeq` 和入班、发布共用的 `Classroom.coordinationSeq`，确认纯协调不改变父记录 `__v` 及 `updatedAt`，回滚不留下计数。协调后仍用原业务版本编辑。两套均核对完整回执、Body 与 DELETE Query 绑定、无变化、权限、版本上限及异常。通过真实写入屏障和独立回读核对同版同值、不同目标、不同字段竞争、归档与资料互斥、编辑与删除双向竞争、重复删除及事务重试时保留原始版本。前者用已有 `joinCode` 唯一索引制造真实碰撞，验证换码重试。后者核对发布资格交错、模板选定后归档与父班级归档的区别、真实事务重试复用原快照、同班同模板并发发布的 `201/400` 和协调计数、历史关系对删除的限制，以及首次入班、确认、同版本移出和普通重复入班与移出的交错。以真实写冲突、事务重试、双方回执和独立回读验证关系唯一、旧版本拒绝与失败协调回滚。

两套关闭自动建集合和索引，写前核对默认、命名事务及独立连接与事务提交能力。删班套件还要求已有 `classrooms`、`classroomtasks`、`courses`、`enrollments`、`sessions`、`tasks`、`users`。通过专属课程或班级回查丢失回执的子记录。

`enrollments.authority-and-legacy` 连续核对首次加入、移出、本人确认、旧名单与旧确认拒绝、班级版本隔离及历史统计。`enrollment-only.regression` 核对教学权限、成员历史、版本上限及损坏版本。`classroom-students` 查请求校验、身份、名册分页与排序、移出过滤、成员版本和敏感字段。`all-exceptions.filter.spec.ts` 核对确认字段成组投影及其他异常隔离。`classroom-dashboard` 在 ACTIVE 资格读取后交错移出，核对班级和任务详情的授权与投影。`classrooms.service.spec.ts`、`classroom-tasks.service.spec.ts` 补充核对成员资格与投影是否共用同一活动 session、换码次数上限、哪些错误禁止重放，以及事务重试是否复用带 ZIP 引用的发布快照。

### 5.3 任务模板、课堂发布与教学资源

- `learning-tasks` 查模板范围、版本传参、权限、版本边界及异常、筛选分页、退役查询和路由拒绝、师生发布提交与反馈。它和 `submission-edit` 使用既有用户、会话、课程、班级、成员、模板、课堂任务、作品、反馈及 Job 集合，不能依赖启动时补建。
- `teaching-resource-write-contract` 用操作起点版本比较课程、班级、模板的写入回执、详情 GET 和独立 Mongo 终态。非法资料和状态用合法版本核对拒绝原因。模板覆盖净变化、原文、分类省略与清空、有序引用和自由结构量规字面值。通过屏障交错同版 PATCH、发布与归档，核对同字段、不同字段和相同新值均只有一次实际编辑成功，失败方整笔拒绝。以状态和版本区分竞争结果，核对首次发布时间、更新时间及版本增量。
- `classroom-text-task-contract` 查候选模板自身版本、共享及私有可见性、分类优先和分页前过滤、难度四状态及师生投影。在服务端选定快照前交错内容变化、改后复原、转私有及归档，区分版本冲突和独立资格拒绝，核对未读 ZIP、实例零新增及班级未写入。以不相等的模板和实例版本核对发布、读写回执与独立 Mongo 回读。编辑及归档源模板后核对实例的冻结内容、量规、资料引用和运行资格，公开实例隐藏内部引用和模板版本。`classroom-student-task-detail` 对照发布回执核对 `classroomTask.version`，嵌套 `task` 不附版本。`task-difficulty-validation.spec.ts` 用 DTO 与内存模型验省略和非法值。资料竞争与请求内容见 [ZIP 专项](#zip-资料证据与夹具)。
- `classroom-task-deadline` 核对发布及两种 PATCH 的 Body、删除 Query 的版本绑定、权限与版本异常，以及无截止、显式清空、恰好截止、迟交和纪元时间。作品 POST 另查关联版本严格校验、拒绝其他版本字段、鉴权与页面账号、持久化版本损坏及最大实例版本不递增。异常夹具不扩展[当前数据契约](../database-conventions.md#当前数据契约与存量对齐)。
- `classroom-report-task-status` 核对设置净变化、缺省与显式值、无变化不写、关闭、重开和撤回。通过真实条件更新屏障交错同版同值、同字段和不同字段修改、设置与状态双向竞争及改后复原。对照双方回执和独立回读，核对状态拒绝与版本冲突分流、每次实际写入仅递增一次及失败方无写入。`classroom-tasks.service.spec.ts` 补充核对原子条件、无变化等待后的版本复查、未命中分流和删除的同一 session。

### 5.4 作品提交、编辑与反馈

实库套件按文件独立进程串行执行，分别核验[实际连接](#32-实际连接核验)、事务及所需索引。先确定合成账号、班级、实例和学生范围，覆盖无回执作品及关联反馈、Job。待并发请求和事务收尾后按归属清理并独立回读。仅在隔离夹具中构造损坏、上限及历史状态。合法请求从发布回执、正式 GET 或前次成功回执显式传递操作起点版本。不得从数据库取最新值补齐、自动刷新或统一写死。负向用例保留其他合法参数，单独核实拒绝原因。

- `classroom-text-task-contract` 与 `submission-edit` 用可区分的模板、实例、作品和内容版本对照正式提交、模板下师生列表、独立与组合详情、编辑回执及独立 Mongo 回读。核实版本归属和内部字段不外露。
- `submission-edit` 核对 PATCH 必填 `expectedVersion` 和 `expectedClassroomTaskVersion`，拒绝单用或混用 `expectedRevision`。首提作品业务版本与内容版本从 `(0, 0)` 开始，两次实际修改依次为 `(1, 1)`、`(2, 2)`，首次评阅为 `(3, 2)`，继续评阅保持 `(3, 2)`。另用两个版本不同的历史夹具验证分别递增。对照原文净变化、缺省说明、无变化零写入、独立上限、首次提交事实及较早尝试可编辑且不影响新尝试冷却。
- 同版作品交错修改相同目标、不同字段和不同内容，并覆盖改后复原，核实旧版均返回 `409 RECORD_VERSION_CONFLICT`。交错课堂规则变化、成员变化、跨截止重取与教师延期，区分已受理编辑和重新受理仍须匹配原实例版本。覆盖亚秒迟交。对照两次 PATCH 的迟到回执、再次 GET 和独立回读，回执依赖异常或超时核实回滚及在途请求收尾。
- 教师新增反馈和师生申请 AI 仍提交 `expectedRevision`。在真实条件写入前后交错学生保存与两种评阅，学生保存先成功则旧内容评阅返回 `409 SUBMISSION_REVISION_CONFLICT`，评阅先成功则保存按已进入评阅阻断。核实同内容并发评阅只固定一次，重复评阅保留首次时间、`updatedAt` 及两个版本，反馈插入或 Job 创建失败后显式续行且不开放编辑。
- `submission-edit` 核对教师反馈 PATCH 的 Body 必填 `expectedVersion`、旧请求及空 PATCH 拒绝、原文净变化、建议与评分缺省、标签集合等价及无变化零写入。覆盖 INFO 先校验再清空、当前 INFO 省略严重级别添加有效标签的 `400`、非法标签拒绝，以及版本上限、异常版本、作者和必要时间。
- 在真实条件更新前交错同版同字段、不同字段、相同目标值、组合修改及 INFO 与标签的双向竞争，核对仅获胜方写入，旧版整笔返回 `409 RECORD_VERSION_CONFLICT`。覆盖改后复原、无变化与实际修改交错、两条反馈独立修改、组合读取与修改交错、合法连续保存的迟到回执和回执丢失后用原版本重试。对照正式回执、GET 与独立 Mongo 回读，核实反馈内容和版本对应，反馈编辑不改变作品、课堂实例或 Job。
- 运行前须有 `(submissionId, source, severity, message)` 有序升序唯一索引，且旧五字段索引已退役。核对真实 E11000 键、同键并发创建、无标签与 INFO 等价重试、编辑后等价创建返回原 ID 及实际非零版本、撞键后回查无匹配记录和不同反馈编辑撞键。区分创建冲突、编辑撞键和版本冲突。
- `learning-tasks` 核对授权、目标及路径错误、师生读取的教师与 AI 反馈版本差异。`classroom-text-task-contract` 用合法反馈版本核实非法课堂关联仍拒绝写入。`learning-tasks.service.spec.ts` 补充原子条件、无变化复核与未命中分流，`all-exceptions.filter.spec.ts` 核对版本冲突去除查询串、旧错误码及内部创建冲突码不公开。

`classroom-task-submission-cooldown` 查同一学生与实例下正冷却并发单次受理及等待字段、零冷却独立编号、跨作用域隔离、窗口后重投及归档交错。区分 `submittedAt` 与 `createdAt`，查时间异常拒写、禁止迟交 403，以及课堂实例删除、撤回、关闭或设置与提交竞争的回执和终态。教师先改设置仍允许提交时旧请求返回 `409 RECORD_VERSION_CONFLICT`，优先于冷却。按新规则允许迟交时，用正式复读的实例版本重新提交并核对迟交事实。核对跨截止边界的快照重取、编号冲突后重试及三轮耗尽后复核均保留原实例版本。事务删除对照实际 ID 与删除前版本，核对修改和删除的先后次序、重复删除、作品或独立 Job 引用引起的 `409 CLASSROOM_TASK_NOT_EMPTY` 和回滚。独立回读核对 `ClassroomTask.coordinationSeq` 仅累计已提交的协调写，编号碰撞重试不多计，纯协调保留业务版本及时间戳，学生提交前取得的教师编辑版本继续有效。事务提交前注入回执读取失败时核对 HTTP 500、仅尝试一次、作品零新增及父实例不变。按学生与课堂实例找回无回执的提交。`learning-tasks.service.spec.ts` 补充目标编号冲突、三轮耗尽和无关 E11000 分流。

**仅冷却套件的索引准备。** 完成[认证前置](#51-认证与凭据生命周期)后，`prepareSubmissionIndex` 先对照 SubmissionSchema 核对现有 `(classroomTaskId, studentId, attemptNo)` 有序升序唯一索引及仅覆盖 ObjectId 课堂实例的部分过滤条件。已有合规定义时直接复用。仅缺失时逐一检查目标库中所有 `type=collection` 的集合，任一有文档即拒绝补建，单独确认 `submissions` 为空不够。全部为空且复查仍缺失，才按授权精确补建并回读。构建中、定义冲突或状态不明均停止，创建报错后即使读到索引仍报告未确认。不得擅自删除、替换、清库或全模型同步。该准备不证明生产索引状态。

### 5.5 报表、看板与学习分析

读取交错按套件在真实查询返回后暂停交付，完成并独立核实并发写入，再放行，对照在途响应和下一次读取。按[连接门禁](#32-实际连接核验)关闭定时消费，涉及手动处理时另查 Job 归属。

| 入口 | 重点证据 |
|---|---|
| `classroom-export-snapshot`、`classroom-process-assessment`、`classroom-report-task-status` | 迟交和发布对汇总、逐任务和内嵌评分的影响，Job 与首条反馈原子完成时的 JSON/CSV 读取，撤回、关闭、手工排除、时间窗和分母。 |
| `process-assessment-csv-security` | 从正式资料更新到教师导出，对照数据库原值、JSON 投影、CSV 安全编码与越权拒绝。完整转义、BOM、列序和评分矩阵见 `process-assessment.service.spec.ts`，不证明表格软件行为。 |
| `classroom-weekly-report`、`course-overview`、`classroom-review-pack` | 作品读空后经正式入口提交并申请评阅，回读唯一作品、待处理 Job 和空反馈。区分历史成员 Job、跨班排序分页、原子完成后的分组、跨标签样例排序、限额及去重。 |
| `classroom-task-submissions` 的 `50` 组 | 旧 Job 读取后原子提交成功状态和首条反馈，核对作品列表、轨迹、学生详情、看板和组合详情的同一读取时点。成员移出前后的列表过滤、总数及仍在班对照见 `classroom-dashboard`。 |
| `classroom-learning-trajectory`、`classroom-student-task-detail` | 最新尝试趋势、旧作迟到反馈归属、教师反馈优先及历史预览上限。模板统计与共性问题的读取交错用 `classroom-text-task-contract`。 |
| `classroom-dashboard`、`classroom-dashboard-isolation`、`classrooms.ai-metrics` | 教师端发布、迟交、移出与归档建议，学生端最新尝试、历史过滤、同毫秒排序及可见班级分页，跨班隔离。指标用受控 Processor 结算，对照时间窗、均值、无标签和多标签计数，并与复盘包对照来源范围。教师 INFO 计入混合反馈总量和严重程度，不进入问题标签或典型样例。带标签教师问题反馈进入混合统计，排除在 AI 专属指标之外。核对无标签 AI ERROR 参与严重程度及学生分组，且不进入标签样例。 |
| `classroom-ai-learning-analytics` | 正式提交、编辑与手动申请后的组合读取、授权、筛选分页和只读副作用。以业务版本与内容版本不同的作品复核内容形成时间和配对，核实无变化编辑与单纯评阅固定不制造新内容。用正式候选选择结果构造自有反馈，独立回读并对照问题负荷、过程性评价及风险等级。完成夹具不证明模型实际生成行为。`ai-learning-analytics.service.spec.ts` 用手算时间线核对[配对、缺证及空值聚合](./handoff-backend-service-map.md#service-card-08i)。 |

### 5.6 AI Job、Worker 与 Provider

`ai-feedback-job.service.spec.ts`、`ai-feedback-processor.service.spec.ts`、`ai-feedback-worker.service.spec.ts` 与 `src/lib/classroom-task-transaction.spec.ts` 离线覆盖只读状态映射、认领与各次条件写的版本、请求预算、回执丢失与核对失败、停机时在途认领和手动批次收尾。用驱动及事务替身核对回滚和重试均使用事务前版本，不重放 Provider、预留或用量。提交未确认时须核对同一认领及预期成功版本，不能确认时不补写失败。实际完成合同见 [Service Card 13](./handoff-backend-service-map.md#service-card-13)。

**全库消费须独占。** 在启用定时消费或调用全局 Processor 前排除其他生产者和消费者，核实全库 PENDING、FAILED、RUNNING 与本轮作品的归属。遇外来任务即停，不能代为处理或清除。各套件的检查时点不同，预查不提供锁。`classroom-text-task-contract` 先验非终态为空，消费前按自有作品复查。`classroom-learning-loop` 用自建外来对照验证零调用、状态及 attempts 不变，再清除对照，处理一个自有 Job 并独立核对反馈和教师标签。

| E2E 入口 | 实际走过的机制 |
|---|---|
| `learning-tasks.ai-feedback.trigger-policy` | 提交和同次编辑不自动入队。师生并发申请在真实插入前会合，核对 `submissionId` 唯一键冲突和回查，只创建一个 `__v=0` 的 Job，重复申请不重置记录，旧内容版本仍被拒绝。直调 Processor 后独立回读作品、课堂实例、模板和已有教师反馈。 |
| `learning-tasks.ai-feedback.ops`、`learning-tasks.ai-feedback.ops.debug-off` | 分组验证正式 Debug/Ops 路由开关、角色、关闭时 404 和手动 process-once。手动入口的 stub 处理按新建、认领、记录 Provider、成功逐步回读 `__v`。定时组验证 stub Worker 从 PENDING 到成功、详情与反馈、作品业务版本与内容版本保持，与手工批次的认领互斥，及 `app.close()` 等待已认领项、下一项仍待处理。不能外推为宿主强停结果。 |
| `learning-tasks.ai-feedback.guards` | 本机 HTTP 替身和并发 `processOnce` 验证执行槽、条数上限及本地限流后的失败与延后。用自有候选核对非法或耗尽版本、锁与调度过滤，验证同一 Job 仅一次认领、不同 Job 的版本进度独立，以及各状态重复申请保持原记录。队列及在途数归零后再清除限流状态。 |
| `learning-tasks.ai-feedback.bailian-context` | 正式提交后携实际 `expectedRevision` 手动申请。关闭定时 Worker，使用本地 HTTP 百炼替身，直接调用 Processor，另有用例手动触发一次 Worker 的 `tick(1)`。对照反馈 GET 和独立回读，核实全量候选选择、同键保留、INFO 去标签、WARN 和 ERROR 保留具体标签或无标签。独立回读认领、Provider、预留、用量与终态的连续版本，对照相同 Provider 和未知用量时版本及时间不变。覆盖退避后重新认领、切换 Provider、稀疏及第三笔预留、历史终态、账本失配。事务内外对照 Job 与反馈的可见性、回滚后收尾和新增 AI 反馈初始版本。用受控版本变化核对失效认领，在真实预留和用量写后模拟回执丢失，核对预留、外呼次数与终态。这些故障注入不代表实际线上重入或网络故障。 |

Guards 和百炼上下文在首次加载 AppModule 前设置本地 Provider 及专项开关。Guards 关闭 Debug，百炼上下文设置 `AI_FEEDBACK_DEBUG_ENABLED=true`，核对已记账 Job 的诊断列表不返回内部版本和请求账本，并确认邮件使用 log。Ops 在编译后、`app.init()` 前通过 ConfigService 设置 Worker 布尔开关、间隔和批量，`onModuleInit()` 据此启动定时器。Debug Guard 在请求时读取字符串开关。详情组装会重新读取 Worker 配置，初始化后为摘要场景覆写该值不会启动定时器。主链路不依赖开启 Debug/Ops。

### 5.7 ZIP 资料及本地诊断

#### ZIP 资料证据与夹具

- `ai-context-reader.service.spec.ts` 使用真实 yauzl 和 `test/fixtures/ai-context/` 固定 ZIP，以已知正文核对多文件顺序、路径与 realpath、编码、CRC、声明和实际字节上限及关闭。两个现有第 14 章教材包只读核验。异常及替换仅作用于测试自有临时副本，通过实例限定读取根，结束后精确移除。真实教材按[资料资源约定](./handoff-backend-config-matrix.md#7-zip-资料资源)保留原路径，不覆盖已引用的包。
- `ai-context-ref.dto.spec.ts` 验嵌套白名单与空值，`ai-request-budget.spec.ts` 验完整 messages 预算和等于上限的边界。[教学资源写入专项](#53-任务模板课堂发布与教学资源)在无净变化 PATCH 的真实 ZIP 校验后交错普通编辑或归档，核对旧请求按版本或独立状态拒绝。百炼上下文专项核对生效引用、保存省略与清空，校验期间替换引用后，旧版模板 PATCH 或草稿发布整笔拒绝。课堂发布在选定快照并校验 ZIP 后交错替换，核对首次发布沿用原内容与引用，随后按旧版本向另一班发布则拒绝且不再校验 ZIP。核对冻结快照、量规原文、多包内容进入实际本机 HTTP 请求，资料消失或超限时保留已保存作品，按失败阶段核对预留和调用数。

#### AI 反馈指令、文本收敛与本地诊断

`ai-feedback.prompt.spec.ts` 核对合成示例的问题标签、量规、来源声明、参考材料与作品分区和不可执行指令。`openai-compatible-feedback-provider.base.spec.ts` 用 fake fetch 验全部条目的协议校验、归一化和全量交付。`feedback-normalizer.spec.ts` 和 `default-stub-ai-feedback.provider.spec.ts` 核对各严重程度的标签处理，`feedback-item-compactor.spec.ts` 验原文及分段保护、同文胜出条目、同级稳定顺序、问题与 INFO 互斥、标签及最终条数上限。真实 Provider 调用须有实际请求和响应证据，质量判断还需人工结合最终反馈复核。上述替身均不能证明真实模型表现。

`ai-feedback-request-body-dumper.spec.ts`、Provider 与 Processor 单测按同一文件名前缀关联请求、响应和候选选择诊断。逐字节比对发送 body，不保存凭据头。响应对照 `response.text()`，核对全量校验、归一化、认领复核后的选择输入及限量输出。输出仅为持久化前候选。区分合法空结果与未到达阶段，核对环境门禁、预检或预留拒绝不落盘、并发不覆盖、诊断失败不改变请求次数和业务结果。只写并清理仓库 `.local/deliverables/` 下本轮创建的 `.tmp-ai-request-tests-` 或 `.tmp-ai-processor-diagnostics-` 前缀目录，不读取或删除已有真实留存。见[实际发送边界请求体留存](./handoff-backend-config-matrix.md#实际发送边界请求体留存)。

### 5.8 用户导入与索引同步

#### import-users 定向离线回归

`scripts/import-users-csv.spec.ts` 核对 CSV 语法、引用换行、物理行及表头。`scripts/import-users.spec.ts` 以合成配置、网络连接前生效的替身和隔离 CLI 子进程核对配置优先级、库名门禁、预览零写入、版本上限、状态及凭据轮换、异常回执拒绝、双类撤销、统计、脱敏与关闭。用途为 `none`，移除自有临时目录并收回子进程。

[产品导入 CLI](./handoff-backend-config-matrix.md#import-users-独立导入-cli) 的 `--dry-run` 可读取真实目标库。`auth-security` 用经门禁的独立连接运行正式 `importUsers/createMongooseStore`，实查状态保留、异常角色拒绝、版本条件更新和撤销终态，结束后关闭连接。`users-me` 使用正式 Store 验证创建初始版本、跳过、两类版本推进和条件写入竞争，独立核对真实预览前后的三类认证数据、集合元数据及索引。该证据覆盖导入逻辑和 Store，不验证真实运维 CLI 的连接配置。

#### sync-indexes 定向验收

[正式同步合同](./handoff-backend-config-matrix.md#sync-indexes-普通索引同步)由配置矩阵维护。两组分进程。

- **离线。** `scripts/sync-indexes.spec.ts` 用网络阻断、合成元数据、BSON、Schema 克隆与受控时钟验证预览、授权、逐项执行和首错停止、末尾验收、退出码、capped 拒绝、UUID 漂移、超时及未确认写入。历史 partial 等价与原始定义漂移仅用于运维识别，不恢复旧业务格式。
- **实库。** `test/sync-indexes.e2e-spec.ts` 使用[实库定向示例](#42-定向测试)的环境与 runner，单独整文件运行。现有旧索引退役用例依赖首例创建并登记的集合，单独用 `-t` 选择该例会在归属检查处失败。
- **连接。** 必须显式设置 test 和 `standard_test`，示例清除的四个连接变量即使为空串也不能继承。仅取 `.env.test` 中的 `MONGO_URI`，核对可选环境与用途声明。要求单个回环 seed 和 `replicaSet=rs0`，拒绝 `directConnection=true` 和 `w=0`。驱动发现前另作直连探针。准备、正式 CLI 和清理均核对实际库名、选中地址、唯一公布成员、可写 PRIMARY 和实际身份角色。同端口的本机 seed 与公布地址可用不同回环别名。
- **范围。** 使用唯一 `sync_indexes_e2e_<无连字符UUID>_` 前缀和名称白名单，开始时专属集合不得已存在。以 Session、Submission、AiFeedbackJob 正式 Schema 克隆验证缺项补建、唯一及 TTL、实例部分唯一、重复空计划、重复合成哈希造成的部分完成及其余模型验收、重建后的 UUID。仅在专属集合创建历史 Submission 索引，核对预览零写、未授权拒绝、获授权后仅删目标并保留其他索引原始定义。不得操作普通业务集合。证据不覆盖生产拓扑、约束空窗、并发写入、复制延迟或真实网络超时。
- **收尾。** `beforeAll` 和各用例分别限 60 秒，Jest 外层 90 秒。停止后不再派发测试写入。`afterAll` 独立总预算 80 秒，在途收束最多 10 秒，报告和关闭各预留 10 秒。仅当已收束、无未确认写、实际目标及集合名与 UUID 归属一致时才可删除。查询归属前及查明归属后、派发删除前均复核期限。超期不再发起删除，删除未确认即停并保留登记，核查残留和连接关闭结果。

## 6. 夹具、资源清理与失败恢复

### 6.1 归属、操作期限与收尾

HTTP E2E 由各 spec 管理 Nest 应用、连接、`request.agent` 会话、合成数据、本地替身和临时文件，复用 `test/helpers/` 下的现有助手。账号与诊断材料遵循[凭据保护与测试账号](../codex-rules.md#凭据保护与测试账号)。仅使用脚本约定的合成应用账号及凭据状态，失配时按对应入口恢复。

1. **写前登记。** 直接夹具预分配 ID 或记录专属邮箱。正式 HTTP 创建须先有可找回记录的唯一字段组合或专属父资源，收到回执后先登记服务端 ID，再断言其他字段。丢失回执时按这些条件回查关联记录。
2. **收束在途操作。** 正常结束或遇到可处理的失败时，均停止相关调度、释放屏障、等待所有已派发请求及 Worker 处理结束。`run-concurrent-operations.ts` 等待后传播首个原错。`run-fixture-steps.ts` 收齐各步骤结果，单错原样抛出，多错用 AggregateError 保留操作名及原错。离线顺序回归见 `src/lib/run-fixture-steps.spec.ts`。
3. **清理与复核。** 按依赖先清子记录，再清父资源及认证关联。`cleanup-fixture-rows.ts` 先查准确 ID，按 ID 和原归属条件删除并回读。明确失败后继续可独立完成且归属已知的步骤。按[E2E 零残留口径](../e2e-testing.md#52-零残留与失败恢复)区分独占空库恢复零文档与共享库只核实本轮零残留。关闭自有替身、应用和连接，等待所有关闭分支结束后恢复环境，精确移除自有临时文件。
4. **未确认操作。** 超时、断连、进程中断或写关注错误不能证明服务端已取消。停止相关写入及后续删除，等驱动调用收尾，保留本轮 ID、关联条件和未确认项。先只读核实进程、连接、在途操作及实际残留，再按授权恢复，不盲目重跑。不得用兜底成功掩盖原错。

| 适用入口 | 影响判定的期限 |
|---|---|
| `auth-test-writes.ts`、`delete-fixture-rows.ts` | 直接写默认 10 秒，定向删除默认 5 秒。写入可能已派发且结果未确认时，`auth-test-writes.ts` 阻止经该助手向同一 Db 继续写入，另用 5 秒预算按命令标记只读核对 `currentOp` 及目标余量，保留 ID。共享截止时间只传剩余量。 |
| `src/lib/mongo-command.ts` | 原生命令合并写关注，操作级 w、journal 优先，拒绝 w=0。确认期限取已有正值与剩余预算的较小值。 |
| `openAuthTestConnection` | 关闭自动建集合及索引。启用 `budgetModelReads` 时，受支持的 find、findOne、countDocuments 与只读聚合在派发前设置 10 秒信号，选服及排队计入，保留较短服务端上限。已发 getMore 仍可能稍后结束。普通模型写入和 distinct 受选服 5 秒、排队及 socket 各 10 秒等阶段上限约束，不能视为统一总期限。命名事务连接使用独立专池及事务期限。 |
| CSV、过程性评分、AI 指标与导入 Store | CSV 直接操作的 10 秒预算保留 5 秒服务端上限。评分与指标的注入连接按读取预算处理。认证套件的独立导入 Store 查用户、条件写、删旧会话及作废旧令牌均有 5 秒服务端上限，只有受支持的读取叠加模型读取信号。 |

### 6.2 故障注入与恢复

按[定向示例](#42-定向测试)替换目标文件。每个值和标题筛选各用独立 `standard_test` 进程，只设对应故障变量，文件发现匹配后在正式命令追加表中 `-t` 参数。各轮均预期 Jest **非零退出并报告指定原错**。核实屏障放行、在途操作归零、替身恢复和清理时点，独立回读自有业务与认证残留，保护其他归属的对照记录。正常回归前取消全部故障变量，另起进程逐文件完整执行。

| 环境变量与值 | E2E 短名及 `-t` 正则 | 预期与特殊恢复 |
|---|---|---|
| `AUTH_SECURITY_E2E_FORCE_COMPANION_FAILURE=1` | `auth-security` · `version-scoped` | 改密延迟清理期间伴随操作失败，两项派发均结束后再清理。 |
| `AUTH_SECURITY_E2E_FORCE_RESET_COMPANION_FAILURE=1` | `auth-security` · `allows.only.one.consumer` | 重置写入后触发伴随失败，放行并等两个请求结束。 |
| `SUBMISSION_EDIT_E2E_FORCE_COMPANION_FAILURE=1` | `submission-edit` · 分别用 `allows.only.one.student.save` 和 `resolves.a.real.concurrent.edit` | 提交后暂停回执，伴随失败后等请求收尾。前者双保存一例，后者编辑与教师反馈、AI 申请竞争两例。 |
| `USERS_CHANGE_PASSWORD_E2E_FORCE_MIGRATION_TIMEOUT=1` | `users-change-password` · `trims.a.promoted.password-change.session` | 客户端 ECONNABORTED 时服务端迁入仍在途，释放屏障并等迁入与处理器结束。 |
| `LEARNING_TASKS_E2E_FORCE_FIRST_DELETE_FAILURE` 取 `1` 或 `external` | `learning-tasks` · `teacher.creates.task` | 首项删除派发前拒绝。兜底前核实故意未删的反馈和异归属合成对照各一条，其余自有记录为零。`1` 由套件清除两条并复核。`external` 跳过内部兜底，保留两条准确 ID，等 Jest 退出后另用独立 `standard_test` 进程逐条核对归属和反馈内容，仅清这两条并回读。 |
| `LEARNING_TASKS_E2E_FORCE_RESIDUAL_READ_FAILURE=1` | `learning-tasks` · `teacher.creates.task` | 首项计数拒绝、另一回读暂停。放行前不得兜底或关闭，等回读结束并核实原错后再兜底、复核，关闭应用和独立连接。 |
| `CLASSROOM_LEARNING_LOOP_E2E_FORCE_ASSERTION_FAILURE` 取 `classroom`、`classroom-task` 或 `submission` | `classroom-learning-loop` · `teacher.publishes.task` | 分别在登记真实 ID 后触发 joinCode、taskId 或 attemptNo 断言失败。待写入收束后按回执 ID 与专属归属独立确认零残留。 |

### Browser 夹具超时与恢复记录

两条 Smoke CLI 使用 `scripts/browser-smoke-deadline.ts` 的 120 秒单调总截止。ADMIN 操作取自身预算和剩余量的较小值，认证索引游标各批共用操作期限，文本 HTTP 单次最多 15 秒。正常返回或抛错时通过 `finally` 等待连接或上下文关闭。正常超时错误和 watchdog 硬退出均可能返回 124，后者尝试报告 `sideEffects: "unknown"`，不保证执行 `finally`。不能据此认定写入已取消或清理已完成。

恢复记录位于仓库根目录的 `.local/deliverables/`。文本任务的 `browser-text-task-smoke/<namespace>.json` 保存 namespace、端口和资源 ID，窄认证的 `browser-auth-smoke/<namespace>.json` 保存 namespace 与两个 User ID。不持久化 Cookie、令牌或基础设施凭据。中断或结果不明时保留记录，核实实际状态，确认对应资源收尾后才移除。不得整体清空留存目录。

## 7. Browser 后端验收支持

### 7.1 专用后端启动与就绪核验

此处使用真实 `browser_acceptance` 数据库，与前端 FT-02 的合成上游分开。先确认端口空闲、无其他运行单元占用相同 `.next` 目录或冲突的数据库资源。后端、Next、夹具和 Browser runner 分进程，使用隔离的干净 shell，不继承数据库连接、凭据或其他用途配置。确认启动可能涉及的集合和索引操作已获授权。

**文本任务先启动两端再准备。窄认证先按[窄认证流程](#窄认证-smoke-支持)停写并准备，再启动服务。** 在 `backend/` 独立 PowerShell 前台启动后端。

```powershell
$env:BACKEND_PORT = '5100'
npm.cmd run start:browser-test
```

`scripts/start-browser-test-backend.ts` 通过 `src/config/browser-acceptance-environment.ts` 解析专属文件，在加载 AppModule 前注入并校验用途和 URI，固定 test、stub、Worker 关闭和邮件 log，不叠加普通环境文件。监听前核实默认及命名事务连接的实际库名、本机单节点 `rs0` 可写 PRIMARY、认证用户及角色包含 `root@admin`，在命名连接提交只读快照。夹具 CLI 另要求身份及角色各唯一。

核对启动摘要中 `databaseName` 和 `transactionDatabaseName` 均为 `eduforge_browser_test`、`transactionProbe=committed`，实际监听 `127.0.0.1:5100`。另用 `Invoke-WebRequest -Uri 'http://127.0.0.1:5100/api' -TimeoutSec 10` 确认 200。只验启动健康时停止自建运行单元并确认端口释放。写入型验收还须按对应流程清理并核对[恢复记录](#browser-夹具超时与恢复记录)。

### 7.2 文本教学任务专用 Smoke 支持

前端普通 `npm run dev` 固定 3000，后端未显式设置 `BACKEND_PORT` 时可回落到 5000。文本脚本要求两个不同的 1025–65535 整数端口，均避开 3000 和 5000。配合[专用后端](#71-专用后端启动与就绪核验)，在 `frontend/` 另一独立 PowerShell 使用已安装的 Next CLI。

```powershell
$env:FRONTEND_URL = 'http://127.0.0.1:3100'
$env:FRONTEND_BACKEND_ORIGIN = 'http://127.0.0.1:5100'
.\node_modules\.bin\next.cmd dev --hostname 127.0.0.1 --port 3100
```

换端口时同步修改两端监听、健康检查、两个 origin 和 `prepare` 参数。确认两端已就绪，逐一核对 Next 监听、SSR 可信站点 `FRONTEND_URL`、BFF 实际上游 `FRONTEND_BACKEND_ORIGIN` 与后端监听。依[前端 API 约定](./handoff-frontend-api-map.md#1-前端-api-调用强制口径)核实 SSR 经该站点的 `/api/proxy/**` 到目标后端 `/api/**`。后端同名 `FRONTEND_URL` 不会传给 Next。脚本只向前端端口发送 HTTP 请求，`--backend-port` 的校验与登记无法证明代理实际指向。

在 `backend/` 调用 `scripts/browser-text-task-smoke.ts`，帮助入口为 `npm.cmd run browser:text-smoke -- --help`。各阶段分别执行，先将 `$ns` 设为本轮唯一且符合 `^b1-2-[a-z0-9-]{4,64}$` 的值。处理前将 `$jobId` 设为已核实的目标 Job ID。

| 阶段 | PowerShell 命令 |
|---|---|
| 就绪并核对转发后准备 | `npm.cmd run browser:text-smoke -- prepare --namespace $ns --frontend-port 3100 --backend-port 5100` |
| 核验起点 | `npm.cmd run browser:text-smoke -- inspect --namespace $ns --prepared` |
| 只读核对资源、作品版本及 Job 与反馈 | `npm.cmd run browser:text-smoke -- inspect --namespace $ns` |
| 页面申请后独占处理 | `npm.cmd run browser:text-smoke -- process-ai --namespace $ns --job-id $jobId --confirm-exclusive $ns` |
| 停写并等待在途处理后清理 | `npm.cmd run browser:text-smoke -- cleanup --namespace $ns --confirm-namespace $ns` |
| 仅在明确授权替换时 | `npm.cmd run browser:text-smoke -- replace --namespace $ns --confirm-namespace $ns` |

- **起点。** `prepare` 先登记 ID，以 UserSchema 和密码 helper 建两名合成师生。登录、建课、建班、四个已发布私有模板、入班和按各自预期账号 ID 登出均走 Next 同源 BFF。`inspect --prepared` 核对固定合成凭据及初始数据，失配不手工修补。课堂发布、作品提交、AI 申请和教师反馈留给真实页面。
- **消费。** `process-ai` 通过环境门禁后动态导入 AppModule，建立不监听的独立 APP 上下文。核对实际连接、用途、Provider 为 stub、Worker 和 Debug 关闭。沿 Job → Submission → ClassroomTask 核实班级、模板及师生归属。全库 PENDING/FAILED/RUNNING 只能有目标一条，且为 PENDING、`budgetVersion=1`、`attempts=0`。排除其他生产者和消费者，查询及确认参数不提供锁。只调用一次真实 `AiFeedbackProcessor.processOnce(1)`，回读目标成功及实际 stub 反馈，关闭上下文。不启用长期 Worker、Debug HTTP 或真实模型。
- **恢复。** 自有 Job 仍 RUNNING 时拒绝清理。按 ID 和关联核实归属，依次清理 Feedback → Job → Submission → ClassroomTask → Task → Enrollment → Classroom → Course → Session、PasswordResetToken → User，核对业务和认证零残留。旧模板标题只用于识别清理目标。`cleanup` 保留记录，结果明确时可重复清理。`replace` 先清理并核实旧残留，移除旧记录后沿用记录中的端口重新准备，须事先核实两端仍对应。最终确认收尾后移除本轮记录并停止自建服务。

### 窄认证 Smoke 支持

在 `backend/` 使用独立 ADMIN 进程，`$ns` 设为本轮唯一且符合 `^auth-batch2-[a-z0-9-]{4,64}$` 的值。只准备账号，不创建课程或任务。

| 阶段 | PowerShell 命令 |
|---|---|
| APP 和其他认证写入者均已停止 | `node -r ts-node/register -r tsconfig-paths/register ./scripts/browser-auth-smoke.ts prepare --namespace $ns` |
| 只读核验 | `node -r ts-node/register -r tsconfig-paths/register ./scripts/browser-auth-smoke.ts inspect --namespace $ns` |
| 验收结束并停止自建 Next、APP 后 | `node -r ts-node/register -r tsconfig-paths/register ./scripts/browser-auth-smoke.ts cleanup --namespace $ns` |

1. `prepare` 不覆盖已有记录或同名账号。核对 users、sessions、passwordresettokens 均空且无在途认证操作。按授权盘点并补齐 SessionSchema 的 `userId` 普通索引、`tokenHash` 唯一索引和 `expiresAt` TTL 索引（`expireAfterSeconds=0`），保留 `_id_`，只允许删除精确定义为 `{ token: 1 }`、`unique: true` 的旧 `token_1`。变更前复核，未知定义或漂移即停，完成后回读。仅建 active 合成师生各一名，随后启动验收所需服务。
2. `inspect` 核对 ID、namespace 邮箱、角色、账号和凭据状态（`initial/changed/other`）。确定的部分准备失败按已核实归属清理，写入未确认时保留记录先核实。
3. 停服后复查在途操作及账号、重置令牌归属。按 Session → ResetToken → User 精确清理，读回零残留后脚本移除记录。合法改密或状态变化不要求恢复初始密码或版本，归属不符即停，不删除合法索引。

`scripts/browser-text-task-smoke.spec.ts` 和 `scripts/browser-auth-smoke.spec.ts` 离线覆盖门禁、归属、凭据与清理选择，后者还核对原生 User 插入命令的 `__v=0`、索引漂移、部分准备及改密后清理。真实数据库终态和页面操作另取证。
