# 后端架构规范（NestJS）

本文适用于采用 Node.js、NestJS、Mongoose、MongoDB 和 TypeScript 的后端工程，定义跨项目通用的目录结构、模块边界、分层职责及 API 设计约定。

具体技术版本以项目实际配置和运行环境为准。未初始化项目的技术版本由用户确定。

---

## 1. 目录与模块组织

### 1.1 顶层目录

推荐的后端顶层目录如下。

```text
backend/
├─ src/
│  ├─ app.module.ts
│  ├─ main.ts
│  ├─ common/
│  ├─ config/
│  ├─ modules/
│  └─ lib/
├─ test/
└─ ...
```

- `src/modules/`：统一放置业务模块。
- `src/common/`：跨模块共享的框架能力及共享类型，如装饰器、Guard、过滤器、拦截器和 Pipe。
- `src/config/`：配置加载、映射和环境变量校验。
- `src/lib/`：不依赖或少依赖 Nest DI 的工具及低耦合基础能力。

`src/` 下不得新增职责不明、混放无关代码的 `utils/`、`helpers/` 等通用目录。模块专属逻辑优先保留在模块内部，不提前抽取到公共目录。

### 1.2 业务模块结构

业务模块推荐采用以下结构，按实际职责设置所需目录和文件。

```text
src/modules/<module>/
├─ <module>.module.ts
├─ controllers/
│  ├─ <module>.controller.ts
│  └─ <module>.controller.spec.ts
├─ services/
│  ├─ <module>.service.ts
│  └─ <module>.service.spec.ts
├─ dto/
│  ├─ create-<entity>.dto.ts
│  ├─ update-<entity>.dto.ts
│  └─ ...
├─ schemas/
│  ├─ <entity>.schema.ts
│  └─ ...
└─ interfaces/ (可选)
   └─ <module>.interface.ts
```

---

## 2. 分层职责边界

### 2.1 Controller

Controller 负责 HTTP 请求与响应、参数绑定及认证授权机制的接入，调用 Service 完成业务处理。不得直接操作 Mongoose Model，不承载业务规则或复杂业务编排。

### 2.2 Service

Service 负责业务规则、流程编排、数据查询与聚合、业务派生数据及必要的一致性处理，可直接使用 Mongoose Model 或已有的数据访问能力。不处理 HTTP response、Cookie、Header 等协议细节。

### 2.3 DTO

请求 DTO 定义输入结构，区分创建与更新合同，显式声明分页、过滤、排序等请求参数。后端入口须按接口合同校验外部输入，业务规则由 Service 承担。响应 DTO 定义公开输出结构，实际返回字段按合同组织。

### 2.4 Schema

Schema 负责持久化字段、索引、基础约束及必要的持久化配置，不承载复杂业务逻辑。字段声明与查询结果类型遵循[Mongoose Schema 与查询结果类型](./codex-rules.md#mongoose-schema-与查询结果类型)，数据库治理遵循[数据库规范](./database-conventions.md)。

---

## 3. API 设计规范

- REST API 优先，路由使用复数资源名。引入其他接口风格时，应另行补充相应规范。
- 同类接口的响应结构与异常语义应保持一致。
- 已有资源的普通字段编辑默认使用 `PATCH`。请求中省略的可编辑字段保留现值，显式清空按该字段的接口契约处理。仅当业务明确要求客户端提交目标资源的完整表示并整体替换时，使用 `PUT`。发布、归档等业务动作按各自的状态转换契约设计。
- 动作型接口应具有清晰、稳定的业务语义。
- 持久化字段的读取与异常处理遵循[数据库规范 §6](./database-conventions.md#当前数据契约与存量对齐)。

---

## 4. 认证、授权与输出安全

认证、会话、Guard 及授权基线遵循[身份与会话基线规范](./auth-baseline.md)。受保护接口须按业务合同执行身份认证、权限及必要的资源访问范围校验。管理类能力须具有明确的 Guard 或权限控制，不得绕过统一认证与授权机制。

普通响应不得包含敏感字段或安全凭据。内部流程可按需读取敏感字段，但不得泄露至公开输出。可采用 Schema 默认查询排除、查询投影、DTO、Mapper 或序列化等方式控制返回字段。设置 `select: false` 不免除公开响应的字段控制责任。

---

## 5. 测试组织

Service、Controller 等单元测试与对应实现就近组织，HTTP E2E 测试放在 `backend/test/`，采用 `*.e2e-spec.ts` 命名。

测试证据按实际经过的调用路径及验证机制判定。直接调用 Controller 方法不能单独证明 HTTP 路由绑定、Guard 或未实际执行的 Pipe 已生效。测试分层与 E2E 组织遵循[E2E 测试规范](./e2e-testing.md)，证据选择及验收要求遵循[测试与验收](./codex-rules.md#测试与验收)。

---

## 6. 规范分工与文档同步

本文维护跨项目适用的后端架构原则。仅在这些原则发生变化时同步本文。具体项目的模块、接口、配置、命令及测试事实由对应项目文档、代码或配置维护，文档同步范围遵循[文档职责与同步](./codex-rules.md#文档职责与同步)。

相关规范按职责分工维护：

- [Codex 指令生成规则](./codex-instruction-spec.md) 负责 GPT 生成任务指令的要求。
- [共同工程原则与 Codex 执行规则](./codex-rules.md) 负责共同工程原则、执行授权、依赖治理、类型约束及验收规则。
- [数据库规范](./database-conventions.md) 负责数据库治理、集合命名、索引及运维边界。数据库访问的分层职责由本文规定。
- [身份与会话基线规范](./auth-baseline.md) 负责认证、授权、会话及相关安全协作要求。
- [E2E 测试规范](./e2e-testing.md) 负责后端 E2E 的组织、环境隔离和执行基线。

内容重叠或存在冲突时，各专项事项以对应权威规范为准，Codex 执行规则以 `docs/codex-rules.md` 为准。
