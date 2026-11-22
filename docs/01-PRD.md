# 01 — 需求文档（PRD）

> 📌 **架构演进说明**：本文档为 AgentHub 项目立项初期的功能基石需求。后续关于系统级与项目级物理正交隔离、独立 `system` 根目录、消除跨层双投等高阶架构升级，请移步参考最新的 [06 — 系统级与项目级双层配置分离需求文档（PRD）](./06-SYSTEM-AND-PROJECT-SCOPE-PRD.md) 与 [09 — 配置场景全景指南](./09-CONFIGURATION-SCENARIOS-GUIDE.md)。

## 1. 背景与现状痛点

当前同时使用多个 AI 编码工具（CLI：`claude`、`codex`、`pi`、`agy`；GUI：`qoder`、`qoder cn`、`trae`），维护 3 个个人 AI 项目、5 个公司前后端及组件库项目、3 个全局 Skill 与 1 个构建工具。全量盘点暴露出 4 类核心痛点：

1. **多工具规范分裂与漂移**：
   - `acme-shop-web` 出现规则内部自相矛盾（`00-workflow.md` 禁止 `npm run format`，`06-output.md` 强制要求运行；`AGENTS.md` 前半段称无测试脚本，后半段注入覆盖率门禁）。
   - `acme-admin-web` 与 `acme-shop-web` 80% 规范完全一致，但提交前缀、表单辅助函数签名、Linter 规则已出现漂移，`admin-web` 甚至残留 `appName: 'shopWeb'`。
   - `acme-core-sdk`（大型后端公共模块）完全缺失 Agent 配置，而 `acme-order-api` 中 80% 属于后端通用规范（Go/Node 版本约束、OpenAPI 契约同步、内部制品库配置）无法自动复用。
   - `acme-ui-docs` 知识库滞后于源码（96 篇源文档 vs 旧版 88/90/93 矛盾统计），更新依赖人工记忆且路径硬编码。
2. **个人自研工具边界重叠**：
   - `EvoKit v3`（Node JS）与 `AgentForge`（TypeScript）同时存在学习闭环与同步投影能力，但前者缺事务化项目投影，后者缺多工具会话收割与 GUI 适配器（`agy`/`qoder`/`trae`）。
3. **跨机器与环境迁移成本高**：
   - 本机绝对路径、项目清单、多工具配置与 Skills 散落各处，缺少“一处配置、一键还原”的迁移机制。
4. **公司与个人边界需硬隔离**：
   - 公司内网 IP、私服地址、业务域术语绝不可混入个人公开仓库；公司项目也不能把个人 `.qoder`/`.trae`/`.agents` 污染到团队共享 `.gitignore`。

---

## 2. 产品目标与非目标

### 2.1 核心目标（Goals）
1. **工具统一**：将 `AgentForge` 与 `EvoKit v3` 核心能力合并为**一个统一 CLI 工具**，覆盖「初始化 → 自动学习 → 审核晋升 → 一键同步 → 体检」全闭环。
2. **一处收集**：自动从 `claude`、`codex`、`pi`、`agy`、`qoder`、`trae` 等多工具会话中增量收割踩坑与规范经验，采集即脱敏，经人工审核闸门精准落库。
3. **到处使用**：一次维护，同时投影并生效于 4 个 CLI（`claude`/`codex`/`pi`/`agy`）和 3 个 GUI（`qoder`/`qoder cn`/`trae`）的规则、Skills 与 MCP 配置。
4. **一处调整、多处更新**：通过「全局 + 领域 Profile + 单项目薄覆盖」三层 SoT，修改一处 Profile 后执行一条命令，同步更新所有关联仓库。
5. **安全隔离与极简迁移**：个人库（`ai-hub-personal`）与公司库（`ai-hub-company`）物理分库；路径与密钥外置到本机 `machine.local.yaml`；支持换电脑一键 `restore`、公司域整包卸载。

### 2.2 非目标（Non-Goals）
- **不合并 `knowledge` (fuxi)**：外部文章/书摘/周报知识库保持独立，仅作为个人项目之一被托管规范。
- **不合并 `jenkins-config` / `daily-report` 源码**：它们作为独立 MCP Server / Skill 资产，由本工具统一装配与分发。
- **不做重型 Web UI（MVP 阶段）**：优先交付稳定、可脚本化、可被 Agent 调用的 CLI + 交互式终端（`@clack/prompts`）；Web 视图列为后续可选扩展。
- **不做无审核的全自动覆写**：经验学习必须经过 `.pending/` 审核闸门（支持手动/辅助模式），防止 AI 幻觉直接污染项目规范。

---

## 3. 核心功能需求（Functional Requirements）

### FR-1：仓库初始化与迁移管理（Hub & Project Lifecycle）

| 编号 | 需求项 | 详细规格 |
| :--- | :--- | :--- |
| FR-1.1 | **Hub 初始化 (`hub init`)** | 一键初始化 `ai-hub-personal`（个人库）与 `ai-hub-company`（公司库）标准目录骨架及 Git 仓库，并在 `~/.config/agent-hub/machine.local.yaml` 生成本机路径映射与环境绑定文件（不入库）。 |
| FR-1.2 | **换机一键还原 (`hub restore`)** | 在新机器 `git clone` SoT 仓库后，引导填写项目根目录与环境变量，自动重建 `machine.local.yaml`、全局 Skills Junction、全局 MCP 配置及已纳管项目的本地投影。 |
| FR-1.3 | **项目一键纳管 (`project add`)** | 指定本地项目路径，自动探测技术栈（React/Next.js 前端 / UI 组件库 / Go 后端服务 / Rust/Tauri / Python / TypeScript），推荐并绑定 Profile（如 `company-web-app`），生成 ≤60 行薄 `overlay.md`，并写入本机注册表。 |
| FR-1.4 | **项目列表与解绑 (`project list / remove`)** | 查看所有纳管项目的所属 Hub（personal/company）、绑定 Profile、同步状态；解绑时可选清理本机投影文件与 `.git/info/exclude` 托管块。 |

### FR-2：自动学习闭环（Harvest → Distill → Review → Promote/Forge）

| 编号 | 需求项 | 详细规格 |
| :--- | :--- | :--- |
| FR-2.1 | **多工具增量收割 (`learn harvest`)** | 移植并扩展 `EvoKit` 采集器，支持从 `claude`、`codex`、`pi`、`agy`、`qoder`、`trae` 等本机日志增量提取近期会话片段；内置光标断点（cursor）避免重复扫描。 |
| FR-2.2 | **强制前置脱敏（Redaction）** | 在写入磁盘或送入 LLM 提纯前，强制剥离 API Key、Token、密码、内网敏感凭据等高危模式。 |
| FR-2.3 | **语义提纯与判重 (`learn distill`)** | 调用本机已配置 CLI（`claude`/`codex`/`pi`/`agy`）将原始片段提纯为结构化经验卡（含标题、触发场景、约束规则、证据来源、置信度、建议归属域），并通过字符 trigram Jaccard 判重（适配 CJK）与时间衰减打分过滤噪声，落盘至 `.pending/`。 |
| FR-2.4 | **手动快捷录入 (`learn add`)** | 保留 `AgentForge` 的 `learn --file -` 非交互录入能力，允许用户或 Agent 在会话中随时提交一条经验直接进入 `.pending/`。 |
| FR-2.5 | **交互式审核与晋升 (`learn review`)** | 逐条展示 `.pending/` 卡片，用户可一键选择：<br>1. 晋升到 `ai-hub-personal`（全局或 `personal-dev` Profile）<br>2. 晋升到 `ai-hub-company`（指定前端/后端/组件库 Profile 或单项目 overlay）<br>3. 标记为「待锻造 Skill」<br>4. 编辑后晋升 / 跳过 / 丢弃<br>审核提交后可选择立即触发 `sync` 生效。 |
| FR-2.6 | **聚簇锻造 Skill (`learn forge`)** | 当同一主题积累 ≥3 张相关经验卡时，自动聚簇并生成符合 `04-SKILLS-SPEC.md` 规范的 `SKILL.md` 草案，放入目标 Hub 的 `skills/` 目录待确认。 |

### FR-3：三层 SoT 合并与全端一键同步（Sync & Doctor）

| 编号 | 需求项 | 详细规格 |
| :--- | :--- | :--- |
| FR-3.1 | **三层确定性合并** | 按 `Layer 0 (Global)` → `Layer 1 (Profile, 支持 extends)` → `Layer 2 (Project Overlay)` 顺序确定性合并规则、Skills 清单与 MCP 声明；高优先级仅覆盖同名键，不破坏其他段。 |
| FR-3.2 | **全端规则投影 (`sync`)** | 一键同步单项目或全部项目（`sync --all`），投影输出：<br>• `AGENTS.md`（通用主锚点：Codex / Pi / AGY / Qoder）<br>• `CLAUDE.md`（薄壳 `@AGENTS.md`）+ `.claude/rules/*.md`<br>• `.agents/rules/*.md`（AGY 原生分层规则）<br>• `.qoder/rules/*.md` + `.qoder/agents/*.md`（Qoder / Qoder CN）<br>• `.trae/rules/project_rules.md`（Trae） |
| FR-3.3 | **Marker 指纹保护与事务回滚** | 沿用 `AgentForge` 托管块标记（`<!-- BEGIN/END AGENTHUB -->`）与 LF 归一化哈希校验：手改冲突时安全中止（退出码 3）不覆盖用户手写内容；单次同步异常时全量回滚。 |
| FR-3.4 | **Skills 跨端分发** | Windows 优先使用免管理员权限的 **Directory Junction (`mklink /J`)** 将 Hub `skills/` 映射至各工具技能目录；不支持联接的工具自动降级为哈希校验实体拷贝。 |
| FR-3.5 | **统一 MCP 矩阵投影** | 从单一 `mcp.yaml` 自动生成并安全合并各客户端配置（`mcpServers` / `mcp_servers` / `servers`，`env` / `environment`），覆盖 Claude、Codex、Pi、AGY、Qoder、Trae，支持环境变量占位符 `${VAR}`，严禁明文密钥入库。 |
| FR-3.6 | **零 Git 污染托管** | 公司项目的本机生成物自动追加至该仓库的 `.git/info/exclude`（托管块管理），绝不修改团队共享 `.gitignore`。 |
| FR-3.7 | **全量体检 (`doctor`)** | 检查：配置漂移、冲突文件、失效 Junction、缺失环境变量、规则行数超限、无效命令引用（如引用了 `package.json` 不存在的 `npm run test`）、`acme-ui-docs` 源文档变更提醒。 |

### FR-4：现状基线止血与资产初始化（首期同步交付）

- 清理 `acme-shop-web` 与 `acme-admin-web` 的规则冲突与虚假测试脚本声明，抽离 `company-web-app` Profile。
- 从 `acme-order-api` 抽离 `company-api-service` Profile，一次性覆盖 `acme-order-api` 与 `acme-core-sdk`。
- 抽离 `company-ui-lib` Profile（`acme-ui-kit`）与 `personal-dev` Profile（个人项目）。
- 刷新 `acme-ui-docs` 知识库并为 `acme-docs-sync` 增加 hash-diff 自动变更检测。

---

## 4. 非功能需求（Non-Functional Requirements）

1. **严格域隔离**：代码层校验禁止 `ai-hub-company` 内容自动写入 `ai-hub-personal`，晋升时显式标注目标 Hub 与安全提示。
2. **Windows 优先兼容**：所有文件读写显式 `UTF-8` + `LF` 归一化；路径比对大小写不敏感（`pathIdentityKey`）；无管理员权限可完整运行（Junction）；兼容 WSL2 边界。
3. **工程质量红线**：TypeScript 严格模式 + Zod Schema 校验 + Biome 静态检查 + Vitest 自动化测试；单源码文件 ≤ 500 行（`lint:size` 门禁）。
4. **高性能与幂等性**：`sync --all` 覆盖 10+ 仓库耗时 ≤ 3 秒；连续执行两次 `sync` 产生零文件变更（100% 幂等）。

---

## 5. 验收标准（Definition of Done）

- [ ] **闭环验收**：在任意客户端（如 Claude / Qoder）完成一次带踩坑的会话 → `learn harvest` 成功脱敏采集 → `learn distill` 生成 `.pending/` 卡片 → `learn review` 晋升至对应 Profile → `sync --all` 在 3 秒内同步至全部关联仓库的 7 端配置 → `doctor` 全部通过（0 error）。
- [ ] **隔离验收**：`git status` 在全部 5 个公司仓库中保持干净（无未跟踪的本机 Agent 投影文件），且 `ai-hub-personal` 不含任何公司内网 IP、业务域或私有包名。
- [ ] **迁移验收**：在临时目录模拟“新电脑空环境”，仅克隆 SoT 仓并执行 `hub restore` + `sync --all`，能够完整恢复全局与项目级规则、Skills Junction 与 MCP 配置。
