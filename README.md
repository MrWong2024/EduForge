# 智炼（EduForge）

智炼是面向程序设计课程的教学实践平台。教师把编程任务发布到课堂，学生提交代码和说明，师生按需在作品详情申请 AI 辅助评阅。教师可以撰写反馈，结合学生的多次提交和反馈开展讲评。

## 主要功能

- **教师组织教学**。管理课程、班级、任务模板和评阅标准，将模板发布为课堂任务。
- **学生提交与修改**。提交代码和说明，查看历次提交，在允许编辑时修订作品。
- **作品评阅与反馈**。师生可为作品申请 AI 辅助评阅，教师可撰写和编辑自己的反馈。
- **学习轨迹与课堂分析**。教师可查看提交进展、学习轨迹和课堂统计，组织课堂复盘。

## 本地启动

1. 准备 Node.js 24.x 和本地 MongoDB 单节点副本集 `rs0`。数据库要求见[后端配置矩阵](docs/handoff/handoff-backend-config-matrix.md#1-数据库连接串与索引治理)。
2. 复制两份跟踪的示例配置。
   - 将 [backend/.env.development.example](backend/.env.development.example) 复制为 `backend/.env.development`，填写有效的本地开发数据库连接。
   - 将 [frontend/.env.local.example](frontend/.env.local.example) 复制为 `frontend/.env.local`。示例中的前端地址为 `http://localhost:3000`，代理上游 `FRONTEND_BACKEND_ORIGIN` 指向 `http://localhost:5000`。

   后端开发配置示例选用百炼和 SMTP。首次本地体验可在 `backend/.env.development` 中设置 `AI_FEEDBACK_PROVIDER=stub` 和 `MAIL_PROVIDER=log`，无需真实模型或邮件凭据。
3. 打开两个独立终端，均从仓库根目录开始。

   **终端一启动后端**

   ```sh
   cd backend
   npm ci
   npm run start:dev
   ```

   **终端二启动前端**

   ```sh
   cd frontend
   npm ci
   npm run dev
   ```

   启动后访问 [http://localhost:3000](http://localhost:3000)。

## 首次访问与账号

首页 `/` 和三个工程案例可匿名浏览。从首页可以进入 OrbitPass（`/cases/orbitpass`）、FramePilot（`/cases/framepilot`）和 PatchDock（`/cases/patchdock`）。

使用完整教学流程时，请用已分配的账号在 `/login` 登录。教师工作区入口为 `/teacher`，学生工作区入口为 `/student`。新建本地环境的维护者可按 [import-users 导入指南](docs/handoff/handoff-backend-config-matrix.md#import-users-独立导入-cli) 准备账号。

## 技术栈

Node.js 24.x、Next.js 16.x（App Router）、NestJS 11.x、MongoDB 和 TypeScript。

## 仓库结构

- `backend/` 存放 NestJS 后端服务。
- `frontend/` 存放 Next.js 公开页面、教师端和学生端。
- `docs/` 存放架构规范、协作规则和交接文档。

## 文档入口

- **生产后端启动**。从干净检出启动时，在 `backend/` 备齐依赖和生产配置，先运行 `npm run build`，再运行 `npm run start:prod`。`start:prod` 直接加载 `dist/src/main.js`。已有与当前代码匹配的构建产物时，可直接运行 `npm run start:prod`。配置见[后端配置矩阵](docs/handoff/handoff-backend-config-matrix.md)。
- **开发与验收**。后端真实 HTTP E2E 的环境准备、发现和串行执行见[后端测试手册的真实命令](docs/handoff/handoff-backend-testing-playbook.md#4-真实命令)。前端验收见[前端测试手册](docs/handoff/handoff-frontend-testing-playbook.md)。
- **项目交接**。[后端交接索引](docs/handoff/handoff-backend-INDEX.md) · [前端交接索引](docs/handoff/handoff-frontend-INDEX.md) · [后端架构规范](docs/backend-architecture.md) · [前端架构规范](docs/frontend-architecture.md)
- **Codex 协作**。[执行规则](docs/codex-rules.md) · [指令编写规范](docs/codex-instruction-spec.md)
