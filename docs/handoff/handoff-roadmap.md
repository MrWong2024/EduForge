# EduForge 项目 Roadmap

## 1. 文档定位与维护

Roadmap 是 EduForge 产品主线、工作包状态、近期计划和明确延期方向的唯一 Owner。上述事项变化时更新本文，只保留高层产品范围、状态及必要计划。已完成的工作压缩为高层目标、最终状态、必要边界及权威文档引用。

当前实现全貌见 [Backend Snapshot](./handoff-backend-snapshot.md) 与 [Frontend Snapshot](./handoff-frontend-snapshot.md)。实现合同、设计原则、配置及测试证据要求由对应专项文档维护。

## 2. 状态语义

| 状态 | 含义 |
|---|---|
| `CURRENT` | 已成为当前产品基线的能力与边界 |
| `ACTIVE` | 已启动、正在推进的工作包 |
| `PLANNED` | 已明确为下一主线，但尚未开始实施 |

当前 Roadmap 仅记录已形成的产品基线，尚未登记 ACTIVE、PLANNED 工作包或明确延期项。

## 3. 当前产品基线（CURRENT）

EduForge 当前是面向教师与学生的教学任务平台，已形成以下主链路：

- 教师维护课程、班级和任务模板，选用已发布模板创建课堂任务实例，管理成员、提交与反馈，并在权限范围内批阅作品、修改本人撰写的教师反馈。
- 学生加入班级、查看学习任务、提交作品和查看反馈。符合编辑资格且尚未进入评阅时，学生可修改同一次提交。
- 具备资格的师生可主动申请 AI 反馈，申请由后台处理。提交作品不会自动触发 AI 评阅。
- 教师可通过班级看板、课程总览、周报、学习轨迹、课堂复盘、过程性评价、AI 指标和 AI 反馈介入成效分析进行教学判断与干预，也可使用教学快照预检功能。

前后端已通过真实接口接通，按认证身份、角色和资源归属控制访问。平台不执行学生代码，不替代教师评价或对学生掌握程度的判断。

## 4. 文本教学任务承载（CURRENT）

首批文本教学任务承载工程范围已完成，形成 Task → ClassroomTask → Submission → Feedback 链路。教师发布时固定教学内容。学生提交源码与独立说明，符合条件时可在评阅前修改原提交。教师可人工批阅并修订本人反馈。课堂任务实例已取消 AI 策略配置，师生主动申请的 AI 反馈支持完整文本辅助评阅及用量读取。

- 历史页面验收仅覆盖当时的行为，不能证明统一手动申请 AI 反馈等后续变更已完成真实页面复验。
- 第14章任务的真实模型反馈质量已有人工签收。结论仅限已验收的任务，不推及其他任务的反馈质量或真实课堂教学效果。

实现合同见 [Backend API](./handoff-backend-api-map.md#learning-tasks)、[Backend DTO](./handoff-backend-dto-cheatsheet.md#submission-request--response-family)、[Frontend API](./handoff-frontend-api-map.md) 和 [Component Map](./handoff-frontend-component-map.md)。真实 Provider 调用、诊断及质量验收的证据要求见 [Backend Testing Playbook](./handoff-backend-testing-playbook.md#ai-反馈指令文本收敛与本地诊断)，页面验收要求见 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md#6-真实页面与人工验收)。

## 5. ZIP 依赖资料接入（CURRENT）

教师可通过正式任务 API 配置 ZIP 文本资料引用。教师可在前端按权限通过简易 JSON 编辑器修订已有引用，或查看只读文件列表。新建模板或打开无引用的模板时，页面不提供首次配置入口。

课堂任务发布时固定资料引用，实例不保存 ZIP 正文副本。AI Processor 执行时按实例保存的引用重新读取 ZIP，要求对应资源仍可用。参考资料计入完整 AI 输入预算。资料不可用或超限时，系统保留已保存的作品并提供安全失败摘要。

当前未提供资料上传、下载功能或资料管理平台，不支持 Word、PDF 或图片解析。ZIP 接入工程已完成，不能据此认定真实模型反馈质量或真实课堂效果已通过验收。

- 引用配置与投影见 [Backend DTO](./handoff-backend-dto-cheatsheet.md#zip-资料引用配置)，读取与资源限制见 [Service Map](./handoff-backend-service-map.md#zip-context-reader) 和 [Config Matrix](./handoff-backend-config-matrix.md#7-zip-资料资源)，资料验收见 [Backend Testing Playbook](./handoff-backend-testing-playbook.md#zip-资料证据与夹具)。
- 前端对接与交互见 [Frontend API](./handoff-frontend-api-map.md#33-teacher-任务--提交--反馈) 和 [Component Map](./handoff-frontend-component-map.md#5-teacher-交互组件)，页面验收见 [Frontend Testing Playbook](./handoff-frontend-testing-playbook.md#按影响选择页面入口)。
