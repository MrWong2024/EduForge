# 前端组件/模块职责地图（Component Map）

## 1) Scope / Owner

目标：让新会话快速知道“改哪里、不要改哪里”。文件路径以 `frontend/` 为基准，当前源码是最高事实源。

- 本文维护 component/module 的位置、responsibility、必要的 local state/composition、可复用行为与 non-responsibility/modification boundary。
- API helper、BFF、backend endpoint、request/response adaptation 与 integration boundary 由 [Frontend API Map](./handoff-frontend-api-map.md) 维护；本文只标明这些模块的修改落点，不维护接口清单、DTO 字段或 HTTP error matrix。
- route inventory、页面用途和 implementation state 由 [Route Map](./handoff-frontend-route-map.md) 维护；稳定 UX/视觉原则见 [Design Baseline](./handoff-frontend-design-baseline.md)，testing evidence 见 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md)。
- 组件中的动作可用性只描述其真实责任边界，不复制完整业务状态机或后端权限合同；前端不能伪造后端授权。

## 2) Shell 层（页面外壳与导航）

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| TeacherShell | `components/layout/TeacherShell.tsx` | 教师端顶栏、主导航、登出与账户入口的组合；窄屏按组换行，短入口保持整词、账户摘要允许收缩截断；不要在业务页重复教师导航 |
| StudentShell | `components/layout/StudentShell.tsx` | 学生端顶栏、主导航、登出与账户入口的组合；窄屏按组换行，短入口保持整词、账户摘要允许收缩截断；不要在业务页重复学生导航 |
| Teacher Gate | `app/teacher/layout.tsx` | 统一调用教师 role gate 并承载角色不匹配 UI；成功时用 `gate.me.id` 建立教师业务页面的账号边界 |
| Student Gate | `app/student/layout.tsx` | 统一调用学生 role gate 并承载角色不匹配 UI；成功时用 `gate.me.id` 建立学生业务页面的账号边界 |
| PageAccountBoundary | `components/layout/PageAccountBoundary.tsx` | 固定当前业务子树的已确认账号。作品详情、学生课堂任务详情、教师课程、班级和模板编辑页、班级成员页、教师课堂任务列表及模板创建所在列表的布局身份暂态不可读时，仅在原标签内存保留该路径的业务子树，由页面隐藏业务内容并暂停操作。恢复展示须确认同一访问者。明确拒绝、换号或离开原路径结束暂存会话。已成功写入的身份核对在发起操作的页面访问内提示并限制再次写入。同路径客户端刷新延续该访问，离开再返回建立新的访问。建班、模板创建及模板编辑表单、课堂发布表单和每个课堂任务实例的内层边界均受页面账号与访问保护，按各自挂载周期管理写后核对 |
| LogoutButton | `components/auth/LogoutButton.tsx` | 师生 Shell 以服务端页面账号绑定顶栏退出，并单独处理退出回执。账号缺失或不匹配时提示重新打开页面，成功后回首页 |

## 3) Shared Blocks

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| PageHeader | `components/blocks/PageHeader.tsx` | 页面标题、描述与 actions 插槽的共享骨架 |
| EmptyState | `components/blocks/EmptyState.tsx` | 空态展示与动作插槽；页面提供业务含义，不各自复制视觉结构 |
| ErrorState | `components/blocks/ErrorState.tsx` | 错误态与默认展示文案；不改变后端错误语义 |
| RefreshButton | `components/blocks/RefreshButton.tsx` | 复用 router.refresh 的显式刷新入口，不持久化草稿、不轮询 |
| Tabs | `components/blocks/Tabs.tsx` | 任务工作区 tab 导航展示；不在三件套页面重复实现 |
| FloatingMoreMenu | `components/blocks/FloatingMoreMenu.tsx` | 生命周期“更多”菜单的共享浮层基础：Portal 定位、视口边界与外部点击/Esc/滚动关闭；业务组件拥有菜单开关与具体动作，不在业务层复制浮层机制 |
| ConfirmDialog | `components/blocks/ConfirmDialog.tsx` | 使用原生 `<dialog>` 和 `showModal()` 关联标题、说明及确认/取消按钮，默认聚焦取消。取消和 Esc 关闭，点击遮罩不触发确认。调用方提供对象名称、业务请求与结果状态。用于教师端课程和班级的归档、恢复、删除，任务模板的发布和归档，成员移出、学生重新加入班级，以及课堂任务的关闭、恢复提交、撤回和删除 |

## 4) Auth / Account

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| LoginFrame | `app/(auth)/login/page.tsx` | 登录页各状态共享的 EduForge · 智炼品牌与返回首页入口；承载会话探针和既有角色分流，错误只展示安全摘要，不输出开发环境原始 Detail |
| LoginForm | `components/auth/LoginForm.tsx` | 登录输入、同步提交门禁与 pending 禁用、safe-next 优先于 role-home 的导航；POST 成功立即清空密码，独立确认当前用户后仅在原登录页仍有效时导航和刷新，并保持锁定；探针失败提示状态确认失败，提供刷新核对或返回登录，不自动重放登录 |
| ForgotPasswordForm | `components/auth/ForgotPasswordForm.tsx` | 邮箱输入、空值校验、同步提交门禁与 pending 禁用；成功保留邮箱并显示通用请求已提交提示，60 秒冷却同时约束 handler；不推断邮箱状态或承诺邮件送达，冷却不替代后端安全边界 |
| ResetPasswordForm | `components/auth/ResetPasswordForm.tsx` | 消费链接 token、新密码与确认校验、同步提交门禁与 pending 禁用；成功清空密码并保持锁定完成态，提供返回登录；缺少 token 时只提供申请入口，不发请求或持久化 token |
| AccountPageContent | `components/account/AccountPageContent.tsx` | 教师/学生账户页共享组合：资料卡、改密表单与调用方提供的返回入口；登录态加载留在页面 |
| AccountProfileCard | `components/account/AccountProfileCard.tsx` | 只读展示当前用户身份资料；不提供资料编辑 |
| ChangePasswordForm | `components/account/ChangePasswordForm.tsx` | 当前/新/确认密码校验、同步提交门禁与 pending 禁用，成功清空密码；失败保留输入，凭据变化和结果不确定分别提供核实入口，不自动重试；会话策略由后端处理 |
| AccountNavEntry | `components/account/AccountNavEntry.tsx` | Shell 内当前用户身份摘要与账户入口；目标路径由调用方提供 |

## 4.1) Public Entry

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| PublicHomePage | `app/page.tsx` | 静态首页入口及 metadata，组合 PublicHome；不读取会话、Cookie、headers 或业务/模型数据，访问投影见 Route Map |
| PublicHome | `components/public/PublicHome.tsx` | Server Component 负责仅含品牌与登录入口的首页 header、footer 与 main 外壳，组合 PublicHomeHero；登录 Link 关闭预取，不读取会话或业务数据 |
| PublicHomeHero | `components/public/PublicHomeHero.tsx` | 局部 Client 边界承载平台大标题/介绍、教学特色和案例预览；拥有唯一 activeIndex，默认 OrbitPass，将左侧“查看协作案例”的详情 Link 与受控 PublicCasePreview 绑定同一案例数据，不自动轮播 |
| PublicCasePreview | `components/public/PublicCasePreview.tsx` | 接受 activeIndex/onSelect 的受控案例预览，导出 publicCasePreviews 供 Hero 复用；内部只保留键盘焦点 refs，维护 ARIA tabs 与左右/Home/End 键，展示简短片段/人的审查及对应静态详情链接，无业务或模型请求 |
| CasesLayout | `app/cases/layout.tsx` | 三个详情共用的 Server 容器、返回首页/登录导航与页脚，组合 PublicCaseNav 承载案例切换；登录禁预取，小型文字说明外部开发验证与 EduForge 教学承载边界，不读取会话或业务数据 |
| PublicCaseNav | `components/public/PublicCaseNav.tsx` | 由跨页 Link 组成的局部 Client 分段导航，以 usePathname 与 paths 中的静态案例目标精确匹配当前项，提供当前页视觉与 aria-current 语义；不持有独立选择状态，不读取会话或业务数据，视觉语言遵循 Design Baseline |
| Case Pages | `app/cases/orbitpass/page.tsx`、`app/cases/framepilot/page.tsx`、`app/cases/patchdock/page.tsx` | 明确静态页面各自提供 metadata 并组合对应正文，不设置索引、动态 slug 分派或内容管理层；路由清单由 Route Map 维护 |
| PublicCaseHeader | `components/public/PublicCaseHeader.tsx` | 三个案例详情共享的 Server 标题卡，固定案例类别首行，按调用方内容展示唯一 h1、简介和关键词；不拥有案例正文或交互状态，统一外观由 Design Baseline 维护 |
| PublicCaseStep | `components/public/PublicCaseStep.tsx` | 三个详情共用的纵向步骤容器，维护步骤序号、h2 与正文层级，内容由各案例传入 |
| PublicCaseCodeBlock | `components/public/PublicCaseCodeBlock.tsx` | 三个详情共用的代码、伪代码与文件树展示，保留文字标签、键盘焦点及局部横向滚动，不执行代码 |
| OrbitPassCase | `components/public/OrbitPassCase.tsx` | 独立详情正文的预约规则、初稿缺陷、人的审查、修订方案、验收标准及说明参考/教学反馈；原观察记录改为输入、触发、预期与依据，保留原预约合同，不执行预约或测试 |
| FramePilotCase | `components/public/FramePilotCase.tsx` | 独立详情的字幕裁切/重排/重复片段时间映射、固定输入对应的静态双时间轴与验收标准；不解码视频、生成字幕或实现播放器 |
| PatchDockCase | `components/public/PatchDockCase.tsx` | 独立详情的文件快照补丁预检、文件树/diff 对照、验收标准与教学追问；只说明预检结论，不应用补丁、操作文件或执行命令 |

三个正文组件就近维护材料，复用共享标题、步骤和代码展示组件，各有一个 h1，按任务约束、AI 初稿、人的审查、修订方案、验证场景与验收标准、独立说明与教学反馈组织；原生 details/summary 只用于阅读，长代码/表格局部滚动，无案例 API、模型调用或通用案例引擎。外观与事实呈现原则见 [Design Baseline](./handoff-frontend-design-baseline.md#62-公开入口与演示材料)。初稿与修订材料默认收起，验收场景与独立说明默认展开，四类材料均可由阅读者通过原生展开控件切换。

## 5) Teacher 交互组件

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| CreateCourseForm | `components/teacher/CreateCourseForm.tsx` | 建课表单在原页面仍有效时执行成功导航及所需刷新。提交期间锁住课程代码、名称、学期和分类，失败保留原输入。回执未确认时沿用创建结果核对，保留输入并暂停提交，教师核对列表且明确确认后可继续。成功后防止旧表单重复发送。课程分类复用共享候选，学期示例不自动成为输入值 |
| CourseLifecycleActions | `components/teacher/CourseLifecycleActions.tsx` | 把课程列表行映射为归档、恢复和删除目标，菜单、确认和回执处理由 TeacherLifecycleActions 共享。空课程删除条件由后端判定 |
| TeacherLifecycleActions | `components/teacher/TeacherLifecycleActions.tsx` | 组合 FloatingMoreMenu 和 ConfirmDialog。打开确认时固定动作、记录、所有者与当时的整条记录版本，取消不写入。提交后锁定本行，区分版本冲突、非空删除拒绝、目标不可见和结果未知。需要核对时提供刷新列表入口，后续操作须重新主动确认 |
| TeacherLifecycleList | `components/teacher/TeacherLifecycleList.tsx` | 按课程或班级保留在途请求与未确认结果。TeacherLifecycleListSummary 在行离开当前视图后保留核对入口并承接原行焦点。TeacherLifecycleRow 结合已见行版本和已确认的写入结果阻止旧列表恢复过期操作。页面提供有效页链接时执行同路由替换，保留结果提示 |
| EditCourseForm | `components/teacher/EditCourseForm.tsx` | 课程代码、名称、学期和分类输入及草稿对照，分类未改省略、明确清空发送空串。与 EditClassroomForm 共用 TeacherRecordEdit，确认保存后返回课程总览 |
| TeacherRecordEdit | `components/teacher/TeacherRecordEdit.tsx` | 按教师及目标维护编辑起点、版本和草稿。只提交有净变化的业务字段与起点版本，刷新不替换草稿或升级版本。版本冲突、归档限制或保存结果未知时保留草稿并暂停保存。显式读取同一账号及目标的最新内容供对照，失败可重试，不凭内容相同认定保存成功。用户明确放弃或重新编辑时才以可编辑的最新记录建立新起点，重新编辑可查看原稿，不自动合并或重发。确认成功只在原访问内导航及刷新 |
| CourseOverviewPage | `app/teacher/courses/[courseId]/overview/page.tsx` | 服务端加载、窗口/排序/分页及只读班级明细组合；页面摘要只汇总当前页，指标字段适配与含义遵循 API Owner，不把分页摘要当全课程统计 |
| CreateClassroomForm | `components/teacher/CreateClassroomForm.tsx` | 管理建班选课、班名和提交。提交期间锁住所属课程和班级名称，候选加载结果不替换已提交的选择。结果不明时保留输入，需前往班级列表核对并显式确认后才可再次主动建班。首屏、后续课程和按 ID 补读依据响应的 `createdBy` 核对归属，再投影为候选并按 ID 去重。新首屏替换旧候选，过期响应不改变选项。原选择缺席时只核对该课程，确认归属后保留选择。空页、未能确认归属的 404 和普通读取失败分别反馈，保留班名和可用草稿。成功导航及所需刷新只作用于仍有效的原表单。固定课程入口与通用入口的表单各自拥有草稿和成功回执核对门禁。同一教师在原标签按同一入口筛选、翻页或重试时延续该门禁。班级或课程列表暂时不可用时暂停创建和结果确认，班名、课程选择与核对状态保留于原表单内存。两份列表恢复并重新确认所选课程后，仍需显式核对。明确拒绝或切换入口时结束旧表单会话。名称示例不自动成为输入值，班级列表由页面加载 |
| EditClassroomForm | `components/teacher/EditClassroomForm.tsx` | 编辑班级名称并展示草稿对照，按单行控件去除 CR/LF 后的基准判断净变化，合法原文提交。确认保存后返回看板。所属课程、状态与加入码只读，生命周期动作归 ClassroomLifecycleActions |
| ClassroomLifecycleActions | `components/teacher/ClassroomLifecycleActions.tsx` | 把班级列表行映射为归档、恢复和删除目标，复用 TeacherLifecycleActions 并保留列表视图。删除限制由后端判定，不混入基础编辑表单 |
| CreateLearningTaskForm | `components/teacher/CreateLearningTaskForm.tsx` | 模板内容、课程分类、可见性、可选任务难度及单一“评阅标准（可选）”多行文字输入。描述仅检查非空白并按输入原文发出。difficulty/rubric 请求构造复用各自纯 helper。描述和评阅标准默认均为10行且可纵向调整。草稿或直接发布各一次 POST，省略版本和资料引用。两个创建动作共用同步提交锁，结果不明时保留全部输入，前往我的模板核对并显式确认后可再主动创建。写后身份暂不可确认时隐藏输入，复核本人列表访问与账号。确认 201、模板 ID、创建者、目标状态和初始版本 0 后重置该次表单并允许继续填写，后续列表暂态失败及重试保留新稿；布局身份暂不可确认时隐藏表单和列表，同一教师确认后恢复 |
| EditLearningTaskPageContent | `components/teacher/EditLearningTaskPageContent.tsx` | 将模板详情和当前教师的确认结果交给编辑器。同一身份和模板的必需读取暂不可用时，仅在本标签内保留编辑会话，隐藏模板和操作并提供页内重试。重新确认后恢复草稿。明确拒绝、更换访问者或切换模板时结束会话。当前核对已确认换号或角色不符时，即使详情暂态失败也结束旧会话，换回原账号后从已保存内容开始。迟到的旧核对不作用于新会话 |
| EditLearningTaskForm | `components/teacher/EditLearningTaskForm.tsx` | 描述和“评阅标准（可选）”默认均为10行，编辑态可纵向调整，只读长文本可滚动。以已确认完整记录为编辑起点，净变化或未完成输入须先保存或确认放弃。保存、发布、归档、放弃和核对共用门禁，生命周期另行确认并绑定原访问及版本。可信回执整体更新起点。较新读取遇草稿、版本冲突、状态限制或结果未知时暂停写入，核对详情和原教师，暂态失败隐藏并可重试。引用栏显示后清空保存及局部刷新仍保留，完整重开按正式记录决定。保留列表返回上下文。请求见 [API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈) |
| TaskTemplateReview | `components/teacher/TaskTemplateReview.tsx` | 展示原稿和最新完整记录，覆盖评阅结构、引用原文及按包分组的最新引用。可确认放弃原稿或从最新记录重新编辑并保留可复制原稿，均不自动合并或重放。外部归档后只读并保留原稿 |
| TaskAiContextRefs | `components/teacher/TaskAiContextRefs.tsx` | 普通多行引用 JSON 编辑、就近结构错误与格式化；只读时有引用才按包展示全部路径，无 JSON/复制控件或空配置占位；不渲染路径链接/HTML，不读 ZIP，不进入学生或课堂实例页 |
| ai-context-refs | `lib/learning-tasks/ai-context-refs.ts` | 引用基本结构解析、稳定格式化、语义差异与局部作者编辑判断；保持路径及数组顺序，不复制后端 ZIP 安全校验 |
| TeacherLearningTasksPage | `app/teacher/tasks/page.tsx` | 模板列表 SSR 参数解析与数据加载，负责常规分页链接、页码及总数和当前展示数量摘要；根据可信总数纠正越界页，保留列表和来源班级上下文；难度复用共享筛选解析并传给 LearningTaskFilters，不在页面过滤已分页结果 |
| LearningTaskFilters | `components/teacher/LearningTaskFilters.tsx` | 模板视图/筛选（含难度）的 URL 状态、列表展示与编辑/查看入口；负责空页“返回上一页”及“清空筛选”，清空及活动筛选判断包含难度，导航中的连续筛选以最近选择的组合构造 URL，页面提交或浏览器前进后退后按当前 URL 恢复控件；“评阅标准”列复用纯 helper 显示文字已填写/未填写，“分类”单元格内复用共享难度显示；桌面五列、窄屏纵向条目，无需横向滚动；保留列表返回上下文，筛选后回首屏；复用共享可见性和排序模块，不在当前页伪造完整候选或发起发布/归档 |
| ClassroomTasksPage | `app/teacher/classrooms/[classroomId]/tasks/page.tsx` | SSR 核对教师、班级及列表归属。进行中班级按 URL 条件取候选首页，归档班级保留历史和管理入口，跳过候选和发布表单，模板导航进入普通模板列表。发布表单独立使用 `FormPageAccountBoundary`，实例的局部恢复由各行管理。按正式总数提供有效页地址和列表标题焦点目标 |
| PublishClassroomTaskForm | `components/teacher/PublishClassroomTaskForm.tsx` | 筛选和清空重置分页，追加失败可重试同一页。按去重前条数和分页决定能否继续，按模板 ID 去重，过期读取不覆盖新结果。选中时固定 ID、版本和候选内容，展示发布者、原文、难度和评阅标准核对提示。筛选刷新或原选择未加载时禁止发布，取完仍缺失才清除普通选择。版本变化须重新选择。发布期间锁住筛选、候选、截止和迟交。沿用共享课程分类和难度显示，不创建或编辑模板，不提供 AI 策略选择 |
| 课堂发布与核对 | `lib/learning-tasks/classroom-task-publish.ts` + PublishClassroomTaskForm | 按原选择版本提交，核实正式回执，刷新列表和候选。成功清空选择，保留截止和迟交，以回执展示实例 ID、版本、设置和详情链接。编辑下一笔草稿不清除上次提示，下一次请求通过校验并锁定后清除。版本冲突或结果未知保留原输入，显式核对候选及列表后主动重选，不自动重发 |
| ClassroomTaskListInteractions / TaskListSession | `components/teacher/ClassroomTaskListInteractions.tsx` | 在原教师和班级访问内共享发布回执，按完整实例 ID 隔离删除在途状态和提示。删除成功、404 或结果未知只清除对应发布提示，非空拒绝保留。列表越界时同页替换，保留筛选、发布草稿和焦点。布局身份或列表暂态不可读时隐藏业务子树并暂停操作，同账号恢复后可继续核对。拒绝访问或换号终止旧会话 |
| ClassroomTaskTable / ClassroomTaskRow | `components/teacher/ClassroomTaskTable.tsx` | 表格按实例 ID 接纳列表、详情和回执，不回退版本或恢复已删除行，换页保留待处理行。每行以规范化的完整实例 ID 为 key，由独立的 `FormPageAccountBoundary` 包住 `ClassroomTaskRow`。同一实例的设置、状态和删除共用写后保护，须先保存或放弃设置，在途及待核对期间不能改用其他动作写入。不同实例的局部核对与解除互不阻塞。删除行消失时由列表标题承接行内焦点 |
| 实例写入与核对 | `lib/classroom-task-version.ts` + ClassroomTaskRow | 固定编辑或确认时的实例、模板关联、源状态、版本和动作。接纳新版后保留原稿，旧确认失效。写入按原版本校验请求和回执，重开采用已确认的新记录。冲突、结果未知或写后身份暂不可确认时提供详情核对，失败可重试。对照原稿与最新事实，主动放弃或以最新整条记录重新编辑，不自动合并。状态和删除须重新发起并确认 |
| TeacherTaskDetailPage | `app/teacher/classrooms/[classroomId]/tasks/[classroomTaskId]/page.tsx` | 加载课堂任务正式投影，基础信息展示难度并组合共享 rubric；难度显示复用共享 helper，字段读源见 API Map |
| ClassroomTaskLifecycleActions | `components/teacher/ClassroomTaskLifecycleActions.tsx` | 展示状态及可用动作，通过 ConfirmDialog 核对动作、实例 ID 和版本，交由对应行提交。归档班级对 CLOSED 显示「重新开放任务」，确认和成功提示均说明归档期间学生仍不能提交。RECALLED 仅保留删除动作 |
| EditClassroomTaskForm | `components/teacher/EditClassroomTaskForm.tsx` + `lib/classroom-task-settings.ts` | ACTIVE/CLOSED 行内编辑。按打开时基准比较本地分钟和迟交设置，未改分钟保留原精度，实际修改转换为 UTC 或明确清空。只提交净变化，无变化或非法日期不发请求。保存期间锁住输入、保存和取消。交由对应行处理保存、回执和核对，不修改模板或状态流。部分更新与竞争结果见 [Backend API](./handoff-backend-api-map.md#classroom-tasksclassrooms-子资源) |
| RemoveStudentButton | `components/teacher/RemoveStudentButton.tsx` | 只对在班学生提供移出确认，打开时固定班级、学生和名册中的成员关系版本。归档班级仍可管理成员。ClassroomMemberRemovalFeedback 按学生保留在途与具名结果，其他行操作不清除未解决问题。布局身份暂不可确认时隐藏名册及结果，原教师恢复后继续核对。版本冲突须核对新名册并重新确认，结果未知须显式核对，不根据行缺失认定移出成功。承接离开行的焦点，按页面提供的有效页链接同路由替换 |
| TeacherFeedbackForm | `components/teacher/TeacherFeedbackForm.tsx` | 填写严重级别、正文、建议和可选问题标签，重复创建内容不一致时提示核对已有反馈。评语草稿绑定实际查看版本，刷新保留起始版本。冲突或结果未知时保留草稿，显式核对读取作品与反馈，并在接纳前确认原教师。页面已接纳的反馈发生新增、删除或内容变化时重新核对。同页历史的显式核对和自动补读接纳变更后，旧比较及已在途的旧核对失效，同内容仍可确认。与编辑表单共用 `TeacherFeedbackTagPicker`。两表单切至 INFO 时清空草稿标签并隐藏整个选择区，切回不恢复。WARN、ERROR 可多选或不选，互切保留选择。创建成功恢复默认 INFO 和空标签。不提供 scoreHint 入口，合同与归一化归 API Owner。新增反馈提交期间锁定输入。必需读取暂态失败期间保留输入、起始版本和核对状态，暂停表单展示与操作 |
| TeacherFeedbackHistory | `components/teacher/TeacherFeedbackHistory.tsx` | 按来源展示教师与 AI 反馈的严重级别、正文、建议和标签，管理单条历史编辑会话、共享保存锁和 PATCH 正式回执。保存期间禁止切换或收起编辑器，取消草稿不改已确认的历史记录。凭页面 viewerId 仅允许编辑本人所写的教师反馈。列表暂态不可用时保留当前编辑，恢复须匹配同一作品的同一条本人反馈。匹配的保存回执收起编辑器并通知页面更新核对依据，回执条件见 [API Map](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈)。显式核对和自动补读均在读取后核对原教师和同一作品会话。实际接纳的变更交付上方比较，同内容或过时的读取不触发变更通知。相同时间戳的列表和本地确认值不一致时，以可证明在确认后发起的正式读取接管历史行和下次编辑起点，保留已打开编辑的草稿与起始值 |
| TeacherFeedbackEditForm | `components/teacher/TeacherFeedbackEditForm.tsx` | 按起始值计算严重级别、正文、建议与标签的净变更，编辑撞键时提示核对已有反馈并修改本条，改正文或建议时同时发送对应服务端原文。问题标签与创建表单联动规则相同。文本或标签冲突、写入未确认时保留草稿和起点，核对区展示最新反馈与草稿双方的可复制正文和建议，并对照严重级别和问题标签。明确确认后接纳最新未改字段，保留本地净修改。仅当合并会使最新 INFO 带上本地待保存的非空标签时，须选择采用 INFO 并清空标签，或保留草稿的 WARN、ERROR 及标签。本地明确改为 INFO 时不带入最新标签。等待期间已应用更新的正式列表时，迟到的同毫秒旧值不更新历史行或比较区，保留草稿与起始值并提示重新读取。读取和明确确认都不保存。核对 GET 暂态失败可重试，明确拒绝结束批阅会话。单条 PATCH 的作者权限错误仍在编辑器处理 |
| TeacherSubmissionDetailPage | `app/teacher/submissions/[submissionId]/page.tsx` | 按学生作品详情页相同规则读取作品与反馈，完整读取后核对作品 ID 及教师会话。暂态失败时仅显示错误与原页重试，明确拒绝结束旧批阅状态。负责返回导航与作品展示；可选评阅标准复用 TaskRubric，正式实例读源与失败边界见 API Map |
| TeacherSubmissionReview | `components/teacher/TeacherSubmissionReview.tsx` | 以当前教师和作品身份维持批阅生命周期，持有已接纳的作品与反馈。原标签的页内刷新和服务端读取失败后的首次有效重试同步采用同次 AI 状态、资格和反馈历史。同页历史评语保存回执立即更新对应行及核对依据，使回执前发起的读取失效。历史评语已保存但写后身份暂不可确认时暂停操作。仅在发起访问内重新确认原教师、同一作品和该条反馈的持久值后恢复，继续保留新增评语的起始版本及独立核对要求。历史显式核对和自动补读接纳的变更仅交付上方比较，页面组合数据仍由其正式读取接纳。已有服务端刷新结算后，合并发起待执行的写后刷新。必需读取或身份暂态不可确认时隐藏批阅内容与操作，恢复后保留新增评语与历史编辑草稿。账号改变或整个作品明确拒绝时结束当前会话 |

## 6) Teacher Analytics / Reports

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| ProcessAssessmentPage | `app/teacher/classrooms/[classroomId]/process-assessment/page.tsx` | URL 条件、服务端加载、分页、摘要、评分说明与 CSV 入口组合；明细按七列分行归组，桌面宽度内阅读全部指标，窄屏局部横滚；使用 TaskExclusionPanel 的过程性评价模式及共享任务选项 helper；不重算后端评分或持久化排除条件 |
| AiLearningAnalyticsPage | `app/teacher/classrooms/[classroomId]/ai-learning-analytics/page.tsx` | Server 页面负责条件解析、组合报表、任务选项与分页。局部降级见 [Route Map](./handoff-frontend-route-map.md#2-teacher-路由)。摘要、教学关注、图表、表格与筛选由对应组件展示 |
| AiLearningAnalyticsStudentPage | `app/teacher/classrooms/[classroomId]/ai-learning-analytics/students/[studentId]/page.tsx` | Server 页面组合学生摘要、逐任务比较图与全任务明细；明细按五列分行归组，桌面默认可见比较证据，窄屏局部横滚；展示比较端点/最新版本、安全来源与未比较原因并链接对应提交；恢复返回列表上下文，直接消费后端结果，列表状态不扩大详情请求范围 |
| TaskExclusionPanel | `components/teacher/TaskExclusionPanel.tsx` | 共享临时任务排除 Client Component，支持 process-assessment / ai-learning-analytics 模式；区分已应用排除项和待勾选草稿，保留应用期间后续勾选及未展示的已选 ID，同值或顺序变化不会重置草稿，切换班级时重置选择；应用/清空回首屏并保持其他上下文，清空不携带当前 checkbox 选择；不持久化或修改教学数据 |
| AiLearningAnalyticsStudentFilters | `components/teacher/AiLearningAnalyticsStudentFilters.tsx` | Client Component 仅管理姓名/学号、总体结果与反馈参与阶段的受控草稿，按已应用参数重新初始化并在正常清空点击时重置；保留原生 GET 表单与统计范围，应用/清空回首屏并定位学生分析区，筛选与统计仍由服务端完成 |
| AiLearningAnalyticsSummary / AiLearningAnalyticsTeachingAttention | `components/teacher/AiLearningAnalyticsSummary.tsx` | 纯 Server 摘要展示后端 V1.2 计数、请求覆盖/可用反馈交付/更新率与证据提示，明确可比子集；教学关注带样本数，零上升/下降事件不生成相应极值提示，全部已更新不提示更新不足，不生成评分或风险等级 |
| AiLearningAnalyticsTaskTable / AiLearningAnalyticsStudentsTable | `components/teacher/AiLearningAnalyticsTables.tsx` | 任务/学生表及四类结果分布展示，学生表组合总体结果、参与阶段与保留列表状态的详情入口；不做前端排序、过滤或排名 |
| AiLearningAnalyticsCharts | `components/teacher/AiLearningAnalyticsCharts.tsx` | 班级/个人复用原生 SVG 逐任务 before/after 坐标及四类分布；班级轴为平均反馈条目负荷，个人轴为反馈条目负荷；负责可访问表达，不连接不同任务、不把 null 绘为0、不重算后端分母 |
| AiLearningAnalyticsMethodologyPanel / AiLearningAnalyticsMetricGuide | `components/teacher/AiLearningAnalyticsMethodology.tsx` | V1.2 方法与共享解释：负荷下降、前后均无 ERROR/WARN、非零负荷持平、负荷上升；区分更新与新增提交、来源及证据局限、可比子集和净变化抵消，不推断阅读/理解/采纳或能力；不承担业务计算 |

## 7) Student 交互组件

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| JoinClassroomForm | `components/student/JoinClassroomForm.tsx` | 加入码中的 ASCII 小写转大写，提交时去除首尾空白。普通加入遇正式重新加入要求后，固定原学生、加入码、目标班级和成员关系版本。打开确认前复核原访问和当前账号，显式确认才发起第二次请求。取消、修改加入码或版本冲突后不复用旧确认。提交期间锁定输入，归档单独提示，确认成功仅在原访问内进入看板并刷新。结果未知时保留输入、暂停提交，提供看板核对及显式结束入口，不自动重试 |
| SubmissionForm | `components/student/SubmissionForm.tsx` | 原文源码与独立可选说明输入、码点校验、请求防重复及公开业务错误安全适配。结果待核对时，页首刷新与表单内的历史刷新共用任务详情和身份核对。详情、身份或历史暂不可确认时立即隐藏任务、历史和表单，保留原标签内存中的语言、源码、说明及待核对状态。原标签重试确认同一学生和任务后，使用新加载的页面数据及提交资格恢复草稿。当前读取明确返回 401/403、确认账号变化或不再具有学生角色时，立即结束旧编辑会话。失去提交资格时显示原因并保留可复制的只读源码和说明，资格恢复后可继续编辑。成功保存后锁住当前表单，自动导航只作用于仍有效的原操作页面，导航恢复只打开同一提交详情。结果未知时可显式确认已在其他标签核对。本页确认要求待核对状态建立后主动读取同一学生、班级和任务实例，并由当前页展示相符的提交记录，真实空历史也可确认。重新读取或确认保留原稿，不重发提交。多文件粘贴格式提示与示例由此维护，单文件无需 FILE 标记 |
| EditSubmissionForm | `components/student/EditSubmissionForm.tsx` | 同次提交的受控代码/语言/说明与 baseRevision，语言复用共享选项。正常保存采用权威详情，取消保留已保存内容，刷新保留未保存输入及草稿起始版本。按接纳顺序合并组合结果的编辑资格，任务重开后原标签普通刷新可恢复同版本编辑资格。较新保存或拒绝优先于迟到旧读，已进入评阅持续只读，版本无效时关闭编辑。冲突或未知结果仍保留当前输入并锁住保存，通过本页显式读取作品、核对确认后继续，取消草稿时保留待核对门禁。显式核对在接纳详情前核对原学生身份。详情或身份 GET 返回 401/403 或确认换号时卸载编辑会话，清掉作品、反馈、草稿和操作入口。作品读取暂态失败保留草稿、起始版本和核对门禁。身份暂态不可确认时暂停展示，原标签恢复后仍须显式核对。评阅时或因任务关闭收到保存 PATCH 的 403 时，未保存原文仍可复制。作品展示与共享 AI 区块使用同一当前详情。复用作品编辑净变化判断，有未保存修改时先确认评阅已保存版本。作品、反馈组合读取或当前身份暂态不可读时暂停展示与操作，保留原稿、基线、保存结果和 AI 核对状态，确认同一访问者和作品后恢复 |
| RequestAiFeedbackButton | `components/student/RequestAiFeedbackButton.tsx` | 师生复用的申请按钮展示；disabled/pending 与动作回调由 SubmissionAiReview 提供，不独立持有资格或请求时序 |
| AiProcessingHint | `components/student/AiProcessingHint.tsx` | 统一 AI 处理中提示；通用状态文案复用 UI Status |
| SubmissionAutoRefresh | `components/student/SubmissionAutoRefresh.tsx` | 仅学生提交详情：以共享区块已接纳状态在 PENDING/RUNNING 或 FAILED 且计划重试时调用局部读取；操作中和待显式确认时暂停；终态及信息不足停止；沿用退避、失焦暂停和定时器清理，不用于草稿页 |
| StudentTaskDetailPage | `app/student/classrooms/[classroomId]/tasks/[classroomTaskId]/page.tsx` | 实例教学内容与历史提交加载，基础信息复用共享难度显示，字段读源见 API Map；教学内容校验成功后按后端参与资格决定提交入口，消费 completionStatus；组合共享 rubric 和提交表单，仅显式刷新，提示师生在提交详情主动申请 AI |
| StudentSubmissionDetailPage | `app/student/submissions/[submissionId]/page.tsx` | 加载正式组合响应并核对学生身份，提供返回导航。必需读取暂态失败时在原页提供重试并维持编辑器位置。明确拒绝结束原编辑状态 |
| SubmissionFeedbackHistory | `components/student/SubmissionFeedbackHistory.tsx` | 展示已接纳反馈的来源、严重程度、正文、建议、标签及创建时间，保留正式反馈列表顺序 |
| TaskSubmissionHistoryEntry | `components/student/TaskSubmissionHistoryEntry.tsx` | 按次提供提交详情导航。开启预览时仅按后端顺序展示本次 AI 反馈的严重程度、正文、建议和问题标签，空数组显示本次无预览 |

共享文本教学展示：

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| TaskRubric | `components/learning-tasks/TaskRubric.tsx` | 师生只读“评阅标准”，仅展示字符串 rubric.notes，保留换行、断行与未填写提示；读取复用纯 helper，不推断成绩 |
| SubmissionContent | `components/submissions/SubmissionContent.tsx` | 师生作品原文展示；源码局部滚动、说明/声明纯文本换行；白色作品面板保持明确前景色 |
| SubmissionAiReview | `components/submissions/SubmissionAiReview.tsx` | 串行协调当前作品的 AI 申请和组合读取。教师页内刷新与学生主动、自动读取均在接纳详情时一起交付反馈。服务端页面刷新结束即结算当次读取，失败后可重新发起，较新的本地读取、保存或申请优先。有效的页面重读可以更新展示，结果未知的申请仍须由事后显式 AI 详情刷新解除核对门禁。申请绑定页面实际展示并已确认的作品版本 |

## 8) Context / State

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| ClassroomTask Layout | `app/teacher/classrooms/[classroomId]/tasks/[classroomTaskId]/layout.tsx` | 为工作区加载可选展示名称并传给 TaskContextHeader；辅助读取独立降级，不替代子页面主体数据或错误处理 |
| TaskContextHeader | `components/classroomTask/TaskContextHeader.tsx` | 展示 layout 提供的班级／课堂任务名称及缺失占位，承载三件套 tabs；与 Paths 共同收口导航，不承担业务数据 SoT，不强行复用于 Student 或非 classroomTask 页面 |

表单草稿、pending、菜单与展开状态归对应交互组件；跨页筛选/返回上下文归页面与现有 URL helper，不为普通导航建立全局状态副本。

## 9) Shared lib / pure modules

| Component / Module | File | Responsibility / Boundary |
|---|---|---|
| Server API Client | `lib/api/client.ts` | Server/RSC 请求入口；调用合同见 Frontend API Map，不在页面拼后端绝对 URL |
| Browser API Client | `lib/api/browser-client.ts`、`lib/api/use-page-fetch.ts` | Client 请求与错误处理。表单和业务动作通过 `usePageFetch` 使用页面原账号。写后账号探针暂不可用或同账号布局仍暂停时，按预期状态和调用方回执校验登记局部恢复。仅布局暂停且没有回执回调时沿用业务自身核对。局部解除须匹配原账号、原访问及当前待核对操作，布局已恢复。同一恢复边界内多笔待核对或无法安全登记时提供重新打开入口。编辑显式核对读取也可要求确认原访问及当前账号 |
| Record Version | `lib/api/record-version.ts` | 共用整条记录版本校验、写后递增判定、删除查询与回执核验、版本冲突精确识别。业务归属、状态和本次提交内容由具体调用方核对 |
| Teacher Record Edit | `lib/teacher-record-edit.ts`、`lib/course-edit.ts`、`lib/classroom-edit.ts` | 建立编辑起点，区分非法输入、无净变化和有版本的更新请求。核对保存回执与显式读取的目标、归属、版本及对应业务字段 |
| Teacher Resource Lifecycle | `lib/teacher-resource-lifecycle.ts` | 课程和班级创建、状态切换及删除的请求和回执核对，区分操作拒绝、版本冲突和结果未知 |
| Classroom Member Removal | `lib/classroom-member-removal.ts` | 依据选中学生的成员关系版本发起移出，分别核对班级与成员关系。按人维护结果并限制旧名册重复操作 |
| Error Presenter | `lib/api/error-presenter.ts` | 原始错误提取保留给内部原因识别；最终说明仅展示调用方已生成的业务 summary，不附原始 detail/code，不改变后端语义 |
| Teacher Types Adapter | `lib/api/types-teacher.ts` | 教师 payload 解析与容错映射的修改落点；字段适配合同归 Frontend API Map，不在 JSX 深层散写访问 |
| Classroom Task Options | `lib/api/classroom-task-options.ts` | 报表排除选项的共享只读加载模块；分页、去重和 payload 兼容细节见 Frontend API Map，不在各页复制或加入写操作 |
| Student Types Adapter | `lib/api/types-student.ts` | 学生 payload 解析与容错映射的修改落点；不在 JSX 深层散写字段访问 |
| Session/Auth | `lib/auth/session.ts` + `lib/auth/role-home.ts` | 登录态、角色判断与 role-home 的共同入口；不在业务页创建另一套角色跳转规则 |
| Auth Safe Next | `lib/auth/safe-next.ts` | 登录表单实际复用的纯站内回跳验证与 URL 规范化；拒绝站外、反斜杠、控制字符及规范化后的双斜杠，不改变角色授权 |
| Auth Password Policy | `lib/auth/password-policy.ts` | 认证表单共用的密码规范化、Unicode 码点/UTF-8 字节校验、新密码确认与相同密码提示；权威策略引用 [Backend DTO](./handoff-backend-dto-cheatsheet.md#密码与公开错误合同)，不截断输入 |
| Auth Errors | `lib/auth/auth-errors.ts` | 认证表单按 Browser 错误状态和根对象稳定 code 生成安全摘要与恢复入口；不猜原始 message，不把网络或服务异常认定为未写入；请求失败保留草稿，由各表单拥有 pending/完成态 |
| Frontend Origin | `lib/http/frontend-origin.ts` | Server Client 复用的纯配置验证与 origin 规范化；配置来源、默认值和 Cookie/BFF 边界由 [Frontend API Map](./handoff-frontend-api-map.md) 维护，不读取请求头推导目标 |
| Paths | `lib/routes/paths.ts` | 路径构造及模板/班级/任务上下文导航的单一来源；不在业务页硬编码重复路径 |
| Text submission helpers | `lib/learning-tasks/text-submission.ts` | 原文请求构造、码点校验、保存后 POST 门禁与同一详情恢复路径、已知公开提交错误安全适配；产品实际调用 |
| Submission AI operations | `lib/learning-tasks/submission-ai-operations.ts` | 单个挂载提交内的操作标识、串行读写、确认资格与已接纳摘要；无网络、无全局锁，不定义后端 Job 状态转换 |
| AI Review | `lib/learning-tasks/ai-review.ts` | 严格摘要适配及学生轮询资格的纯逻辑，不推断后端授权 |
| UI Status | `lib/ui/status.ts` | 按领域显示模板、课程、班级、课堂任务、成员关系和账号状态，统一 AI 状态、失败原因及通用错误摘要；仅转换显示标签，不参与状态或资格判断 |
| Feedback Options | `lib/ui/feedback-options.ts` | 维护严重级别选项、顺序及表单归一化。已知严重级别按“英文 value - 中文”双语显示，来源用中文显示 |
| Feedback Tags | `lib/ui/feedback-tags.ts` | 37 个具体问题标签与[后端正式词表](../../backend/src/modules/learning-tasks/ai-feedback/lib/feedback-normalizer.ts)顺序一致。选项类型由目录派生，helper 直接返回“英文 value - 中文”双语 label，不重复拼接前缀。未知非空标签保留原文，无标签不补分类 |
| Task Course Labels | `lib/learning-tasks/course-labels.ts` | 课程分类候选、未分类口径、显示/归一化工具的前端单一来源；不从局部查询结果倒推候选 |
| Task Template Visibility/Scope | `lib/learning-tasks/template-visibility-scope.ts` | 维护模板可见性与列表 scope 的值域、显示和请求规范化。只按正式值识别共享可见性 |
| Task Template List Sorting | `lib/learning-tasks/template-list-sorting.ts` | 当前页模板默认排序单一来源：mine 最近更新优先，shared 已发布优先后按时间，all 我的模板优先；不复制多套 compare |
| Task Template Edit | `lib/learning-tasks/template-edit.ts` | 以完整模板建立编辑起点，按业务净变化构造带起点版本的 PATCH，核对保存、发布和归档回执。区分版本冲突、状态限制与结果未知。读到更高版本时，无待处理输入可整体接纳，否则保留原起点及草稿进入核对 |
| Task Rubric | `lib/learning-tasks/rubric.ts` | 字符串 notes 读取、首尾 trim 与创建/编辑请求构造。创建空白省略 rubric，编辑空白发送 {}。共享只读与列表按文字判断填写状态 |
| Task Difficulty | `lib/learning-tasks/difficulty.ts` | 为表单提供四种难度状态和创建/编辑请求构造，为 URL 提供独立的三档精确筛选解析。当前模板使用可省略的三档或空串，课堂详情按同一套标签展示冻结原值，历史非标准字符串显示为未设置。具体口径见 Frontend API Map |
| Submission Language | `lib/learning-tasks/submission-language.ts` | 提交语言选项目录与师生只读 label 映射，不转换请求值 |
| UI Format | `lib/ui/format.ts` | query/date/display/safeGet 及共享首次提交迟交时长展示工具；不重复实现同类 parse |
| Proxy Route | `app/api/proxy/[...path]/route.ts` | 正式 BFF 转发模块的修改落点，详细合同归 Frontend API Map；不绕过 proxy 或向其中加入业务逻辑 |

## 10) Maintenance / 修改边界

- component/module 新增、职责、composition 或 state owner 变化时更新本文；API 调用/字段适配细节更新 Frontend API Map，route 用途和状态更新 Route Map，UX/视觉原则及 testing evidence 回到各自 Owner。
- 权限入口先看 Session/Auth 与角色 layout；前端角色门禁不替代后端授权。API payload 变化先看对应 adapter 与页面映射，不在 JSX 深层临时拼字段。
- 三件套导航优先改 TaskContextHeader 与 Paths；学习轨迹页的摘要、attempts/tag details 扩展组合仍在对应 page，不为普通展示引入复杂组件体系。attempts 总反馈取 feedbackCount，不能混用 AI 摘要 totalItems；数据适配细节回到 API Owner。
- submission detail 的调用链与主体数据源以 Frontend API Map 为准；师生正文和 AI 事实只来自详情 mapper；query 不提供正文或业务状态；教师可选评阅标准的上下文定位与权威读源见 API Owner。
- 模板创建、编辑和 rubric 归模板层。实例发布归 PublishClassroomTaskForm。ClassroomTaskRow 统一协调实例写入和核对，EditClassroomTaskForm 和 ClassroomTaskLifecycleActions 分别负责设置输入与动作确认。
- 班级基础编辑归 EditClassroomForm，归档/恢复/删除归 ClassroomLifecycleActions；不要再次把生命周期动作混入编辑表单。
- 去重时保留正式产品动作、只读/ownership 边界与共享模块唯一来源；不复制 API inventory、route implementation state、完整业务状态机或测试日志。
