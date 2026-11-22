# 06 — 系统级与项目级双层配置分离需求文档（PRD）

- **文档状态**：三方架构评审全票定稿（Round 1 独立提案 → Round 2 跨角色交锋 → Round 3 终审签字）
- **评审角色**：核心架构师 · 客户端平台适配专家 · 安全合规与一线研发代表
- **适用范围**：`AgentHub`（`ahub` CLI）SoT 模型、投影引擎、隔离安全、清理机制与 `doctor` 巡检；主力客户端聚焦 `agy`（Antigravity CLI/IDE）与 `qoder`（Qoder IDE/CLI 及 CN 变体），架构统一兼容 `claude`、`codex`、`pi`、`trae` 及 `custom-targets.yaml`。

---

## 1. 背景、核心结论与现状痛点

### 1.1 核心结论
将配置严格拆分为**系统级（System / User Scope）**与**项目级（Project Scope）**并同步消除项目内多文件双写，**显著更实用且势在必行**：
1. **消除跨仓重复与漂移**：个人通用规则与通用技能仅在用户主目录落盘一次，不再批量复制进 11 个仓库，修改一处立即全域生效，未纳管的临时目录与新仓同样开箱即用。
2. **保护公司存量仓与开源仓**：纯个人习惯与公司工程基座彻底解耦，避免个人偏好或单文件行数约束误伤公司老仓，也避免私人对话偏好混入协作仓库 `AGENTS.md`。
3. **夺回近半上下文预算**：彻底消灭同项目内 `AGENTS.md` 与客户端私有 `rules/` 目录并发双写，大幅降低 Token 消耗并规避客户端 24KB 截断与 20,000 Token 预算上限风险。

### 1.2 现状源码审计暴露的 4 项高危痛点

| 痛点 | 现网根因位置 | 实际危害 |
| :--- | :--- | :--- |
| **跨层重复与全局规则缺失** | `src/core/sot/resolver.ts` 将 `personal:global` 摊平进所有项目；`src/core/sync/engine.ts` 的 `syncGlobal()` 只投 `global/mcp.yaml` 并盲链 `personal/skills/*`，完全无全局 Rules 投影。 | 全局习惯被复制 11 份；`personal/skills/*` 全量软链与 Profile 重复；未纳管目录缺少个人基座规则。 |
| **同项目内 2x~3x 重复注入** | `src/core/sync/projectors.ts` 将同一套 `ruleSegments` 同时写入 `AGENTS.md`、`.agents/rules/`、`.qoder/rules/`、`.claude/rules/`。 | `qoder` 原生双读 `AGENTS.md` + `.qoder/rules/` 已构成双倍注入；`agy` 在 `.agents/rules/` 无 `always_on` frontmatter 时沦为死文件，补全则同样 2x 翻倍消耗 20K 预算。 |
| **P0 域击穿与跨仓 MCP 污染** | `src/core/sync/mcp-matrix.ts:208-216` 对 `agy` 无条件将**项目/公司级 MCP** 并入全局 `~/.gemini/config/mcp_config.json`；且仅追加不回收、误写不合规 `type` 键、未拦截不支持的 `sse`。 | 同步 `pms-biz-plan` 时公司数据库 MCP（`mysql-pms-plan`）直接泄漏进系统全局，全部个人仓和临时目录均可访问；多仓 `.qoder/mcp.json` / `.mcp.json` 残留旧越权键。 |
| **粗暴清理误删 & 单库无法还原** | `src/core/sync/cleaner.ts` 对 `.claude/skills` 等执行整目录 `rm -rf`；`src/core/sot/hub-init.ts:233` 强校验 `company/` 目录必须存在。 | 误删仓库自带非托管技能（如 `vue2-unit-testing`）与 `.claude/plans/`；纯个人电脑缺失 `company/` 时无法运行 `ahub hub restore`。 |

---

## 2. 核心设计铁律与资产归属裁定

### 2.1 三项不可动摇的设计铁律
1. **双层正交零双投（`System Scope ∩ Project Scope = ∅`）**：一项资产按其作用域仅在系统级或项目级单点投影；彻底取消 `inline_system_rules` / `standalone` 双模开关，拒绝两套模式并存的复杂性与重复注入隐患。
2. **同仓单槽位零重复（`Always-On 单槽位 ∩ 条件规则目录 = ∅`）**：原生读取 `AGENTS.md` 的客户端（`agy`、`qoder`、`codex`、`pi` 及 `@AGENTS.md` 薄壳 `claude`），其常驻（Always-On）项目规则**唯一写进 `<project>/AGENTS.md` 托管块**；模块化 `rules/` 目录**专用于带 `globs` / `model_decision` / `manual` 触发条件的规则**，两者互斥。
3. **机器级中立通用层与 Fail-Closed 隔离**：只要写入用户主目录，任何项目（含公司仓）在运行时都会被客户端加载。因此 Layer 0（System Scope）必须严格定义为**「机器级中立通用层」**——只承载无域风险的个人交互习惯与脱敏通用工具；代码层硬性阻断 `company` 域资产或单仓/内网有状态 MCP 流入系统级。

### 2.2 系统级（System Scope）准入 4 项硬法则
一项资产必须**同时满足**以下 4 条才可进入系统级，缺一不可：
1. **域安全（Hard Gate）**：物理归属 `personal` Hub，零公司业务术语、零内网 IP/域名、零私有包名、零凭据文件（含 `.env`）。
2. **跨项目无冲突**：在个人新仓、公司历史巨型存量仓、未纳管目录同时加载时不会制造冲突（如单文件行数红线不适用公司老仓）。
3. **跨仓/无仓刚需**：高频在未纳管临时目录或全部项目中被调用。
4. **上下文经济性**：常驻 Rules 极简高密度；Skills 仅索引常驻、按需读正文；MCP 无跨项目误连副作用。

### 2.3 现有资产全量归属裁定表

| 资产类别 | 具体资产项 | 裁定归属 | SoT 来源声明位置 | 核心依据 |
| :--- | :--- | :--- | :--- | :--- |
| **Rules** | `00-core-habits.md`、`15-coding-and-debugging.md` | **系统级** | `personal/global/profile.yaml` | 跨语言、跨雇主的纯粹沟通/读改/安全/调试纪律，任意目录生效。 |
| **Rules** | `10-personal-engineering.md`（单文件 ≤500 行等） | **项目级（仅个人）** | `personal/profiles/personal-base/` | 仅约束个人可控仓，防止与公司存量数千行老文件规则冲突。 |
| **Rules** | `python-uv.md`、`ts-node-biome.md`、`rust-tauri-desktop.md`、`company-*` 规则 | **项目级** | 各自所属技术栈 / 领域 Profile | 强绑定语言、框架、微前端或后端三方言 SQL 等项目技术栈事实。 |
| **Overlays** | 全部个人 / 公司单仓 `overlay.md` | **项目级** | `<hub>/overlays/<project>/` | 单仓端口、包名、架构边界与本地命令，天然单项目有效。 |
| **Skills** | `daily-report`、`code-review`、`module-splitter`、`agent-hub-workflow` | **系统级** | `personal/global/profile.yaml`（**废除目录全量盲链**） | 均零公司硬编码；`agent-hub-workflow` 在未纳管目录纳管新仓时必须已可用；全局挂载后从全部项目 Profile 移除，避免双链。 |
| **Skills** | `pms-element-ui`、`pms-fe-dev`、`pms-be-dev`、`pms-knowledge-updater` | **项目级（严禁系统级）** | `company/profiles/*` 与 `overlays/pms-base-element/`（补挂 `pms-knowledge-updater` 至 `extra_skills`） | 含公司内部组件库、SDK 与开发流水线，严禁流入用户全局目录。 |
| **Agents** | `company-fe-reviewer.md`（及后续公司角色） | **项目级（仅前端子应用）** | `company/profiles/company-fe-subapp/` | 面向公司 Vue 2 + qiankun 审查；系统级预留 `agents` 槽位（空集不建目录）。 |
| **MCP** | 无内网/单仓副作用的个人通用工具 MCP | **系统级** | 统一收口于 `personal/global/mcp.yaml`（移除空的 `personal/mcp/personal.yaml`） | 消除双路径歧义；`personal/mcp/` 仅保留给未来按需显式引用的非全局个人 MCP。 |
| **MCP** | `mysql-pms-plan` 及未来业务/内网型 MCP | **严格项目级** | `company/mcp/<server>.yaml` + Overlay `extra_mcp` | 公司只读库及写操作/内网连通型 MCP 仅授权项目可见，严禁进入全局。 |

---

## 3. 双层架构与客户端精确投影矩阵

### 3.1 双层零重叠架构流向

```mermaid
flowchart TB
    subgraph SoT["单一事实源 (Dual-Hub SoT)"]
        SYS_SRC["personal/global/<br/>profile.yaml + rules/ + mcp.yaml"]
        PROJ_SRC["Profiles (含 extends 链, 剔除 personal:global)<br/>+ overlays/project + company/skills|agents|mcp"]
    end

    subgraph Resolver["分层解析与隔离门禁"]
        RES_SYS["resolveSystem()<br/>校验 sourceHub == personal"]
        RES_PROJ["resolveProject()<br/>与 System 做 Rules/Skills/MCP 差集"]
    end

    subgraph Registry["TargetRegistry 声明式能力投影"]
        AGY_SYS["AGY 系统级 (~/.gemini/config/)<br/>• plugins/agenthub-global/rules/AGENTS.md<br/>• skills/ (Junction)<br/>• mcp_config.json (托管键)"]
        QODER_SYS["Qoder 系统级 (~/.qoder/ 或自定义 homeRoot)<br/>• AGENTS.md (托管块)<br/>• skills/ (Junction) & agents/<br/>• settings.json (托管键)"]
        PROJ_OUT["项目级增量投影 (project/)<br/>• AGENTS.md (Always-On 单槽位)<br/>• .agents/rules/ & .qoder/rules/ (仅条件规则)<br/>• .agents/skills/ & .qoder/skills/ (仅增量技能)<br/>• .qoder/agents/ (Phase 1 AGY 仅含 subagent: 时直通)<br/>• AGY: .agents/plugins/agenthub-proj-slug-hash6/<br/>• Qoder: .qoder/settings.local.json 或 .mcp.json"]
    end

    SYS_SRC --> RES_SYS --> AGY_SYS
    RES_SYS --> QODER_SYS
    PROJ_SRC --> RES_PROJ
    RES_SYS -.->|"System 差集过滤"| RES_PROJ
    RES_PROJ --> PROJ_OUT
```

### 3.2 `agy` 与 `qoder`「系统级 vs 项目级」精确投影矩阵

| 资产 | 客户端 | 系统级路径 & 策略 | 项目级路径 & 策略 | 关键平台约束与防坑约定 |
| :--- | :--- | :--- | :--- | :--- |
| **Rules** | `agy` | `~/.gemini/config/plugins/agenthub-global/rules/AGENTS.md` + 同级 `plugin.json`（`overwrite` 独占目录） | **Always-On**：仅 `<project>/AGENTS.md`（`managed-block`）<br>**条件规则**：`<project>/.agents/rules/<name>.md`（`overwrite`） | 避开 `~/.gemini/GEMINI.md` 遗留冲突；独占 plugin 免 frontmatter 且可一键卸载；单文件硬上限 **24,000 bytes**；always-on + global 共享 **20,000 token** 预算；仅按路径去重。 |
| **Rules** | `qoder` | `~/.qoder/AGENTS.md`（`managed-block`；CN 版经 `home_root: "~/.qoder-cn"` 支持） | **Always-On**：仅 `<project>/AGENTS.md`（`managed-block`）<br>**条件规则**：`<project>/.qoder/rules/<name>.md`（`overwrite`） | `~/.qoder/AGENTS.md` 为 CLI 官方静态记忆；明确标注 **Qoder IDE 界面 User Rules 不在磁盘投影承诺范围内**；存在 `.qoder/rules/` 时不重复写 Always-On 规则。 |
| **Skills** | `agy` | `~/.gemini/config/skills/<skill>/`（`junction` / `copy`） | `<project>/.agents/skills/<skill>/`（仅增量差集，`junction` / `copy`） | **移除**对 `~/.agents/skills/` 的冗余双链；`SKILL.md` frontmatter **必须**满足 `name === 目录名` 且 `description` 非空，否则被 `agy` 静默忽略。 |
| **Skills** | `qoder` | `~/.qoder/skills/<skill>/`（`junction` / `copy`） | `<project>/.qoder/skills/<skill>/`（仅增量差集，`junction` / `copy`） | 同名时项目级覆盖系统级；仅当项目源目录与系统级不同时才触发项目级覆盖。 |
| **Agents** | `agy` | `~/.gemini/config/plugins/agenthub-global/agents/`（预留，空集不建目录） | `<project>/.agents/agents/<name>.md`（Phase 1 条件直通） | `agy` 要求 `subagent: true`、`mainAgent: false` 及原生 `tools: [...]`，不可与内置 `self`/`browser`/`research`/`deepagent`/`review-agent` 重名；Phase 1 仅在源文件含 `subagent:` 时直通投影，缺省跳过并提示。 |
| **Agents** | `qoder` | `~/.qoder/agents/<name>.md`（`overwrite`，按 Manifest 托管） | `<project>/.qoder/agents/<name>.md`（`overwrite`，按 Manifest 托管） | 严禁对整个 `agents/` 目录做 `rm -rf`。 |
| **MCP** | `agy` | `~/.gemini/config/mcp_config.json`（`json-merge-managed` 托管键） | **`<project>/.agents/plugins/agenthub-proj-<slug>-<hash6>/`**（`plugin.json` + `mcp_config.json`，`overwrite`） | **P0 切断**：绝不将项目 MCP 写入 `~/.gemini/config/mcp_config.json`；`<hash6>` 基于跨机稳定的 `${hub}:${projectName}` 计算；剥离 `type` 键；相对 `cwd` 转项目绝对路径；`sse` 告警跳过；env 遵循 **3.3 节方案 A**。 |
| **MCP** | `qoder` | `~/.qoder/settings.json`（`json-merge-managed` 顶层 `mcpServers` 托管键） | `git_exclude: true` → `<project>/.qoder/settings.local.json`<br>`git_exclude: false` → `<project>/.mcp.json` | 对齐官方配置优先级；严禁覆盖 `settings.json` 非托管字段；多客户端同指 `.mcp.json` 时按规范化路径去重合并；淘汰旧 `.qoder/mcp.json`。 |

### 3.3 `agy` 项目级 MCP（Workspace Plugin）环境变量方案（方案 A）
实证确认 `agy` Workspace Plugin 的 `mcp_config.json` **不会**自动展开 OS 环境变量 `${ENV_VAR}`；而企业项目存在非同名映射（如 `MYSQL_HOST: "${PMS_PLAN_DB_HOST}"`）。三方一致裁定采取**方案 A**（且无需在 `machine.local.yaml` 增加开关）：
1. **零明文落盘铁律**：严禁 `ahub sync` 在任何阶段读取 `process.env` 将明文密码/Token 写入项目磁盘文件。
2. **同名透传自动剥离**：对 `stdio` server 中形如 `"FOO": "${FOO}"` 的同名透传条目，投影到 `agy` Plugin 时自动从 `env` 剥离，由子进程直接继承宿主环境。
3. **非同名与 HTTP 占位符转 `variables`**：对 `stdio` 非同名引用及 Streamable HTTP `headers` 中的 `${VAR}`，自动抽取去重生成 `agy` 原生 `variables` 声明数组（含敏感标识提示）；同步结束时打印一次性 UI 填值启用引导。
4. **稳定性与不篡改宿主配置**：严禁读写 `~/.gemini/config/config.json`；稳定的 `<slug>-<hash6>` 命名保证跨机与重跑 `sync` 后用户已填授权状态不丢失。

---

## 4. 核心功能需求（FR）

### FR-1：SoT 结构收敛与 Schema 增量演进
1. **启用 `personal/global/profile.yaml`**：复用 `ProfileSchema` 显式声明系统级有序 `rules`、`skills`、`agents`；缺失该文件时 `rules` 兼容扫描 `global/rules/*.md`、`skills` 置空并在 `doctor` 提示。
2. **全局 MCP 统一收口**：唯一数据源为 `personal/global/mcp.yaml`，删除空的 `personal/mcp/personal.yaml` 与无效 fallback；补齐 `pms-base-element` 的 `extra_skills: [pms-knowledge-updater]`，从各项目 Profile 移除已上提系统级的 4 个个人 Skills。
3. **Rule 条件触发元支持**：SoT 规则文件可选 YAML frontmatter（`activation: always | scoped`，及 `globs` / `description` / `manual`），默认 `always`。
4. **Schema 向后兼容扩展**：`CustomTargetDefinitionSchema` 新增可选 `extends`（复用内置 Target，一行声明 `qoder-cn: { extends: qoder, home_root: "~/.qoder-cn" }`）、`home_root` 以及 `system` / `project` 双层字段，100% 向下兼容旧版扁平配置。

### FR-2：统一 `TargetRegistry` 与双层解析器（`resolveSystem` + `resolveProject`）
1. **统一能力注册中心**：在 `src/core/sync/target-registry.ts` 收口原散落于 `projectors.ts`、`mcp-matrix.ts`、`engine.ts`、`cleaner.ts`、`doctor/checks.ts` 的 5 处客户端分支逻辑。
2. **双层解析器**：
   - 新增 `resolveSystem(homeDir)`：解析 `personal/global/` 的 `profile.yaml` 与 `mcp.yaml`，强制校验全部资产 `sourceHub === 'personal'`。
   - 改造 `resolveProject(homeDir, projectName)`：保留旧 Profile 中的 `extends: [personal:global]` 向后兼容，解析时将 `personal:global` 剥离至 `inheritedSystem` 仅作来源审计，不再默认并入项目 `ruleSegments` / `skills` / `mcpServers`；仅将与系统级不同源的增量 Skills 与项目专属 MCP 纳入项目投影，按规范化 `filePath` 对 MCP 输出去重合并。
3. **单文件 ≤ 500 行工程红线**：鉴于 `engine.ts`（456 行）与 `checks.ts`（463 行）已逼近上限，实施须提前拆分为 `target-registry.ts`、`system-sync.ts`、`stale-cleaner.ts`、`checks-system.ts`。

### FR-3：CLI 同步命令矩阵
| 命令 | 语义 | `--dry-run` 与反馈 |
| :--- | :--- | :--- |
| `ahub sync` / `ahub sync --all` | **默认先同步 System Scope，再依次同步所有纳管项目** | 分 `[System]` 与 `[Project]` 区块展示写入、去重跳过项与待回收过期产物 |
| `ahub sync --system`（兼容别名 `-g` / `--global-only`） | 仅同步系统级（Rules / Skills / Agents / System MCP） | 不触碰任何项目仓库目录 |
| `ahub sync --projects-only` | 仅批量同步所有项目，不修改用户主目录 | 保留系统级去重逻辑 |
| `ahub sync <project>` | 仅同步指定单项目 | 若检测到系统级投影已漂移，末尾输出一行提醒运行 `ahub sync --system` |
| `ahub sync --prune-legacy` | 配合升级迁移，扫描并清理无 Manifest 时遗留的历史托管产物 | 强制支持 `--dry-run` 预览每项删除命中的特征依据 |

### FR-4：精确托管清单（Managed Manifest）与安全 GC
1. **Manifest 持久化**：在 `.local/state/manifests/__global__.json` 与 `<project>.json` 中记录本次 Sync 实际写入的普通文件路径、托管 `agenthub-*` 插件目录、Skill Junction 路径以及在共享 JSON 中写入的 `managedJsonKeys`。
2. **增量精准回收（彻底废除整目录 `rm -rf`）**：
   - 计算 `prevManifest - nextManifest` 差集，仅删除差集对应文件、Junction 与 `managedJsonKeys`（对 `~/.gemini/config/mcp_config.json`、`~/.qoder/settings.json` 等宿主共享文件只删托管键，绝不删文件）；
   - `cleaner.ts`（`ahub project remove --clean`）同步切换为 Manifest 精确清理 + 托管特征校验，绝不误伤团队自建目录（如 `vue2-unit-testing`、`.claude/plans/`）。
3. **原子事务与 Git 零污染顺序**：严格按 **「先删旧文件/旧 Junction/旧托管键 → 再写入新投影 → 最后收缩 `.git/info/exclude`」** 执行并纳入同一回滚快照，确保公司仓任意时刻 `git status` 干净。
4. **老项目历史残留安全迁移（`--prune-legacy`）**：
   - 旧规则文件（`.agents/rules/`、`.qoder/rules/`、`.claude/rules/`）须匹配首行特征 `<!-- Source: ` 方可删除；
   - 旧 Skill 链接须确认 Junction 目标位于 Hub 目录内或包含 `.agenthub-skill-manifest.json` 方可删除；
   - 旧 `.qoder/mcp.json` / `.mcp.json` 仅清理已知托管越权键；仅当 `mcpServers` 清空、无其他顶层字段且 `git ls-files` 未跟踪时才删除整文件。

### FR-5：安全隔离、预算门禁与 `doctor` 升级
1. **Sync 期硬阻断（Fail-Closed）**：
   - `syncGlobal` 发现任何非 `personal` 域资产或路径溢出 `personalDir` 时直接抛出 `ISOLATION_VIOLATION`；
   - `company` 项目若尝试向 `projectPath` 之外任何用户目录写盘（包括拒绝降级写入 `~/.gemini/config/mcp_config.json`）直接阻断报错。
2. **确定性字节上限 + 估算 Token 双重门禁**：
   - **单文件物理字节（确定性指标，对应 `agy` 24KB 硬截断）**：`> 22,000 bytes` 在 `sync` 与 `doctor` 报 `WARN`；`> 24,000 bytes` 在 `sync`（仅 `--force` 可放行并警示截断）与 `doctor` 均报 `ERROR`。
   - **系统 + 项目合并常驻 Token（近似估算，对应 `agy` 20K 预算）**：按系统级与当前项目 Always-On 规则之和估算，`> 8,000 tokens` 报普通 `WARN`、`> 15,000 tokens` 报高危 `WARN`（避免分词估算误差引发误阻断）。
3. **`doctor` 新增与修复巡检项**：
   - `checkSystemProjection`：用户级规则托管块完整性/SHA-256 漂移、系统级 Skill Junction 悬空、`~/.gemini/GEMINI.md` 冲突提示。
   - `checkDuplicateInjection`：检测 `AGENTS.md` 与 `.agents/rules/` / `.qoder/rules/` 重复常驻规则、未剥离的系统级内联、以及跨层同名同源 Skill 双重挂载。
   - `checkContextBudget`：输出字节数与合并估算 Token 告警。
   - `checkDomainIsolationAudit`：新增 `GLOBAL_COMPANY_LEAK`（系统级发现 `company` 软链/MCP/敏感特征）、`PROJECT_STALE_MCP_KEY`（如无关项目残留 `mysql-pms-plan`）、`SKILL_SECRET_FILE`（Skill 目录内含 `.env`/凭据文件）、`PERSONAL_HUB_TERM_AUDIT`（`personal/` 含公司敏感词/私服/内网 IP）、`SKILL_FRONTMATTER_INVALID`、`AGY_PLUGIN_DISABLED`。
   - **修复既有盲区**：`checkRuleDrift` 补全基于 Manifest/指纹的真实 SHA-256 内容漂移对比；`checkSkillsJunctions` 剔除已被系统级覆盖的 Skill，消除误报。

### FR-6：纯个人单库 `hub restore` 与离职一键卸载公司域
1. **单库可恢复（修复 `hub-init.ts` 缺陷）**：`ahub hub restore` 不再强依赖 `company/` 目录同时存在；仅克隆 `personal` 时即可完成还原，默认串联 `sync --system` 使个人全局规则与 Skills 在任意目录即刻生效，并汇总打印缺失的 `${ENV_VAR}` 环境变量清单。
2. **离职一键卸载（`ahub hub detach company [--dry-run]`）**：
   - `--dry-run` 预检全部影响面；确认后按顺序清理全部公司项目投影（含 `.git/info/exclude` 托管块）、`machine.local.yaml` 中对应项目、`.local/state/{fingerprints,manifests,harvested}/` 与 `.local/pending/` 中 `company` 域数据；
   - 二次运行系统级跨域审计确认系统目录 `company` 资产归零，并打印提醒清单引导清理 AGY 本机 Plugin 曾填写的 `variables` 授权状态；执行后对剩余个人仓运行 `ahub doctor --all` 与 `ahub sync` 必须 100% 通过。

---

## 5. 三方评审关键争议与一致裁定记录

| 议题 | 最终一致裁定 | 被否决选项及否定理由 |
| :--- | :--- | :--- |
| **`agent-hub-workflow` 归属** | 归系统级（4 个个人通用 Skills 全进 `personal/global/profile.yaml` 并从项目移除） | 留项目级：导致未纳管新目录无法唤起“纳管此项目”，公司仓也无法使用 `ahub` 学习流。 |
| **同项目内规则重复消除** | Always-On 单槽位写 `AGENTS.md`，`.agents/rules/` 与 `.qoder/rules/` 仅留条件触发规则 | 双写 `AGENTS.md` + `rules/` 或废弃 `AGENTS.md`：前者造成 2x 重复耗预算，后者丧失 `codex`/`pi` 及工具链跨端锚点。 |
| **仓库自包含开关 (`inline_system_rules`)** | **彻底取消**，严守 `System ∩ Project = ∅` | 保留 `inline_system_rules` / `standalone`：系统级仅剩纯个人对话习惯，不应入协作仓，留开关反而制造双模维护与本机 2x 重复风险。 |
| **`agy` 项目级 MCP 与非同名 env** | 稳定哈希 Workspace Plugin（`${hub}:${projectName}`）+ 同名剥离 + 非同名转 `variables`，**不加开关** | 降级写全局（P0 安全泄漏）；跳过 `agy`（主力工具不可用）；强制同名 `MYSQL_HOST`（多库串库）；加开关（过度配置）。 |
| **Qoder MCP 落点与 CN 版适配** | 全局写 `~/.qoder/settings.json`；项目按 `git_exclude` 路由 `.qoder/settings.local.json` 或 `.mcp.json`；CN 版用 `extends` + `home_root` | 继续写未文档化的 `.qoder/mcp.json`；或硬编码双写 `~/.qoder-cn` 污染未装用户环境。 |
| **体积预算与历史清理策略** | 单文件 `>24KB` Error（`sync` 可 `--force` 放行），Token `>8K/15K` 分级 Warn；Manifest 精确 GC + `--prune-legacy` | 估算 Token 硬阻断易误伤；整目录 `rm -rf` 会误杀 `vue2-unit-testing` 等项目非托管资产。 |

---

## 6. 分阶段实施路线与验收标准（DoD）

### 6.1 分阶段路线
- **Phase 1（核心闭环与 P0 止血 — 本需求主体）**：`TargetRegistry` 抽象、双层 `resolveSystem` + `resolveProject`、`personal/global/profile.yaml` 与 `mcp.yaml` 收口、Always-On 单槽位投影、`agy` 全局/项目 Plugin + `variables` 适配、`qoder` 全局/项目级路径升级、Manifest 精确 GC 与 `--prune-legacy`、双域隔离 Fail-Closed、`doctor` 4 项新检查、单库 `hub restore` 与 `hub detach company`、以及现网 Hub 资产同步迁移。
- **Phase 2（增强体验）**：条件触发规则（`globs` / `model_decision`）跨客户端方言翻译编译器、以及项目级 Agents 跨工具（Qoder ↔ AGY `tools` 字段）自动映射转换。

### 6.2 验收标准（Definition of Done）
1. **零重复与预算验收**：任意项目同时同步 `System + Project` 后，`AGENTS.md`、`~/.gemini/config/`、`~/.qoder/` 与项目内部零重叠内容；`doctor` 检出 `checkDuplicateInjection = 0`；全部 11 仓单文件均 < 24KB 且合并估算 Token 处于安全阈值内。
2. **双域隔离硬验收**：执行 `pms-biz-plan` 同步后，`~/.gemini/config/mcp_config.json` 与 `~/.qoder/settings.json` 中 `mysql-pms-plan` 出现次数为 **0**；其余 10 个项目 `.qoder/settings.local.json` / `.mcp.json` 中 `mysql-pms-plan` 出现次数为 **0**；个人仓零 `company` 词条与内网 IP；公司仓 `git status` 全净。
3. **无损清理与迁移验收**：在现网 Hub 全部 11 仓跑 `--prune-legacy` 后，历史重复规则/Skill 链接与错放 MCP 键清理完毕，且 `pms-biz-strategy-web/.claude/skills/vue2-unit-testing`、各仓手写 `AGENTS.md` 内容与 `.claude/settings.local.json` **100% 完好保留**。
4. **单库还原与离职卸载验收**：临时目录模拟仅含 `personal` 仓运行 `ahub hub restore` 直接成功并在任意临时目录即时生效系统级规则与 Skills；模拟执行 `ahub hub detach company` 后公司痕迹归零且剩余 5 个个人仓 `doctor --all` 0 error 通过。
5. **工程质量门禁**：新增与改动 TypeScript 文件全部严格 **≤ 500 行**，`npm run typecheck && npm run lint && npm run test && npm run build` 全量通过。

---

## 7. 最佳配置示例与标准命令流速查

完整的双层 SoT 目录树、配置文件模板、客户端产物对照与端到端实操指南详见独立示例手册：[07-BEST-PRACTICES-EXAMPLES.md](./07-BEST-PRACTICES-EXAMPLES.md)。以下为核心片段速查：

| 主题 | 最佳实践要点 | 详细示例章节 |
| :--- | :--- | :--- |
| **系统级 SoT 收口** | `personal/global/profile.yaml` 显式列出系统级 `rules` / `skills` / `agents: []`；`personal/global/mcp.yaml` 统一承载通用 MCP | [第 1~2 节](./07-BEST-PRACTICES-EXAMPLES.md#1-完整双层-sot-目录树示例) |
| **项目级差集与条件规则** | 项目 Profile 移除已上提系统级的个人 Skills；按需用 `activation: scoped` + `globs` 写条件规则；单仓专属技能/MCP 挂在 `overlay.yaml` 的 `extra_skills` / `extra_mcp` | [第 3 节](./07-BEST-PRACTICES-EXAMPLES.md#3-项目级-profile条件规则与-overlay-最佳实践) |
| **免编译客户端变体** | `custom-targets.yaml` 通过 `extends: qoder` + `home_root: "~/.qoder-cn"` 一行适配 Qoder CN，或通过 `system`/`project` 定义新客户端 | [第 4 节](./07-BEST-PRACTICES-EXAMPLES.md#4-custom-targetsyaml-扩展-qoder-cn-与自定义客户端) |
| **AGY / Qoder 产物对照** | `agy` 系统级走 `plugins/agenthub-global/`、项目 MCP 走独占 Workspace Plugin（同名 env 自动剥离，非同名转 `variables`）；`qoder` 全局写 `~/.qoder/settings.json`、项目按 `git_exclude` 路由 `.qoder/settings.local.json` 或 `.mcp.json` | [第 5 节](./07-BEST-PRACTICES-EXAMPLES.md#5-客户端投影产物精确对比) |
| **迁移 / 日常 / 还原 / 离职** | `sync --prune-legacy --dry-run` → `sync --prune-legacy` → `sync` / `sync --system` → `hub restore`（支持纯个人单库）→ `hub detach company --dry-run` | [第 6 节](./07-BEST-PRACTICES-EXAMPLES.md#6-端到端最佳实践命令流) |

