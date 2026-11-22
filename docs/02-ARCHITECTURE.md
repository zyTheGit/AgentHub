# 02 — 架构与技术设计文档

## 1. 总体架构图

```mermaid
flowchart TB
    subgraph Upstream["一处收集：自动学习子系统 (learn)"]
        S1["多端日志源<br/>Claude / Codex / Pi / AGY / Qoder / Trae"]
        S1 --> HARV["Harvest 采集器<br/>(游标增量 + 强制脱敏 Redact)"]
        HARV --> DIST["Distill 提纯器<br/>(外委本机 CLI + Trigram 判重 + 6信号打分)"]
        MANUAL["手动/Agent 录入<br/>learn add --file -"] --> PEND
        DIST --> PEND[".pending/ 审核闸门"]
        PEND --> REV["Review 交互审核<br/>晋升 System / Personal / Company / 丢弃"]
    end

    subgraph SoT["单一事实源：三库双层正交数据模型"]
        S_HUB["system (独立系统级/机器通用底座)<br/>• profile.yaml (Layer 0)<br/>• rules/ (00-core-habits.md 等)<br/>• skills/ (全局通用)<br/>• mcp.yaml (无私有状态通用工具)"]
        P_HUB["ai-hub-personal (个人私有 Git)<br/>• global/ (默认系统级回退源)<br/>• profiles/personal-dev/ (Layer 1)<br/>• skills/ (个人专属)<br/>• overlays/&lt;project&gt;/ (Layer 2)"]
        C_HUB["ai-hub-company (本地/内网 Git，物理单向隔离)<br/>• profiles/company-web-app/<br/>• profiles/company-api-service/<br/>• skills/ (acme-ui-docs 等)<br/>• mcp/company.yaml<br/>• overlays/&lt;project&gt;/ (Layer 2)"]
        LOCAL["~/.config/agent-hub/machine.local.yaml<br/>(本机私有：路径映射 + 环境变量 + 客户端目标)"]
    end

    REV -- "System/Personal 经验" --> S_HUB
    REV -- "Personal 经验" --> P_HUB
    REV -- "Company 经验" --> C_HUB

    subgraph Engine["一处调整、多处更新：双层事务化投影内核 (core)"]
        RES["Dual-Scope Resolver<br/>System Scope (Layer 0) ∩ Project Scope (Layer 1+2) = ∅"]
        PROJ["Target Projectors (TargetRegistry 声明式能力投影)<br/>AGY | Qoder | Claude | Codex | Pi | Trae | Custom"]
        TX["Transactional Writer<br/>Marker 指纹 + LF 哈希 + 目录锁 + 失败回滚"]
        EXCL["Git Exclude Manager<br/>.git/info/exclude 托管块"]
        JUNC["Skill Linker<br/>Windows Junction / Symlink / Copy Fallback"]
        DOC["Doctor 巡检引擎<br/>双层漂移 / 重复注入 / 预算门禁 / 域隔离审计"]
        TPL["Template Engine<br/>内置 7 大规范模板生成与查看 (tpl)"]
    end

    S_HUB --> RES
    P_HUB --> RES
    C_HUB --> RES
    LOCAL --> RES
    RES --> PROJ --> TX
    TX --> EXCL
    TX --> JUNC
    RES --> DOC
```

---

## 2. 三库数据模型与目录规范

AgentHub 统一管理三类资产库：**系统级中立库（`system`）**、**个人私有库（`personal`）**与**企业内网库（`company`）**。

### 2.1 `system/` 独立目录结构（Layer 0 机器级中立通用底座，推荐）

位于独立根目录或由 `machine.local.yaml` 的 `hubs.system` 指定：

```text
system/
├── profile.yaml                    # Layer 0 系统级 Profile 定义 (id: system)
├── rules/                          # 机器级中立通用规则 (跨所有目录、任意身份生效)
│   ├── 00-core-habits.md           # 中文回复、读后改、禁止擅自 push、UTF-8/LF
│   └── 15-coding-and-debugging.md  # 极简优先、拒绝过度工程、定位根因
├── skills/                         # 全局通用 Skills (纯自包含资产)
│   ├── daily-report/
│   ├── code-review/
│   └── module-splitter/
└── mcp.yaml                        # 系统级无状态通用 MCP 注册表 (禁止放置内网/单仓服务)
```

> 💡 **平滑回退机制**：若未配置独立的 `system/` 根目录，AgentHub 默认将 `hubs/personal/global/`（即 `personal/global/`）作为 Layer 0 系统级的物理资产目录。

### 2.2 `ai-hub-personal/` 目录结构（个人私有 Git）

```text
ai-hub-personal/
├── hub.yaml                        # Hub 元信息 (id: personal, visibility: private)
├── global/                         # 系统级平滑回退目录 (若未配独立 system 时作为 Layer 0)
│   ├── profile.yaml
│   ├── rules/
│   └── mcp.yaml
├── profiles/                       # Layer 1：个人技术栈 Profile
│   ├── personal-base/              # 个人工程基座 (单文件 ≤500 行、渐进式拆分)
│   └── personal-dev/               # 聚合 Profile (extends: [personal-base], 绑定 uv/biome)
├── skills/                         # 个人通用 Skills 池
│   └── agent-hub-workflow/
├── mcp/                            # 个人私有 MCP 池
└── overlays/                       # 个人各项目薄覆盖层 (≤60 行)
    ├── knowledge/overlay.yaml + overlay.md
    └── agent-hub/overlay.yaml + overlay.md
```

### 2.3 `ai-hub-company/` 目录结构（本地 / 内网 Git，物理单向隔离）

```text
ai-hub-company/
├── hub.yaml                        # Hub 元信息 (id: company, visibility: internal-only)
├── profiles/                       # Layer 1：企业领域 Profiles
│   ├── company-web-app/            # React + Next.js + @acme/ui-kit + HTTP SDK
│   │   ├── profile.yaml            # extends: [company-base]
│   │   └── rules/
│   │       ├── 01-routing-contract.md
│   │       └── 02-ui-and-theming.md
│   ├── company-ui-lib/             # acme-ui-kit 组件库规范
│   └── company-api-service/        # 后端服务规范 + OpenAPI 契约 + 数据库迁移
├── skills/                         # 企业专属 Skills 池 (严禁流入系统级全局目录)
│   ├── acme-ui-docs/
│   └── acme-docs-sync/
├── agents/                         # 企业专属审查/开发角色定义
│   └── company-web-reviewer.md
├── mcp/
│   └── company.yaml                # postgres-acme-order 等业务库 (密钥一律使用 ${ENV_VAR})
└── overlays/                       # 各企业项目薄覆盖层
    ├── acme-admin-web/overlay.yaml + overlay.md
    └── acme-shop-web/overlay.yaml + overlay.md
```

### 2.4 本机配置（`~/.config/agent-hub/.local/machine.local.yaml`，不入 Git）

```yaml
version: 1
home: "${AGENT_HUB_HOME}"
hubs:
  personal: "${AGENT_HUB_HOME}/hubs/personal"
  company:  "${AGENT_HUB_HOME}/hubs/company"
  # 可选：挂载独立系统底座根目录
  system:   "${AGENT_HUB_HOME}/hubs/system"

targets:
  global: [agy, claude, cursor, qoder, codex]

skill_link_mode: junction   # Windows 推荐 junction (免管理员)，类 Unix 推荐 symlink

projects:
  web-app:
    hub: company
    path: "~/projects/web-app"
    profile: company-web-app
    targets: [agy, claude, cursor, qoder, codex]
    git_exclude: true       # 自动写入 .git/info/exclude
```

---

## 3. 统一 CLI 命令树设计

统一命令入口为 `ahub`（同时支持 `agent-hub` 别名）：

```text
ahub
├── version | v [-v | -V | --version]               # 查看当前 AgentHub CLI 版本号 (单真实源 SSOT)
├── template | tpl
│   ├── list | ls                                   # 列出 7 大内置标准配置模板与适用场景
│   ├── show | cat <type>                           # 终端直显模板内容 (支持管道重定向)
│   └── new | create <type> [path] [-f]             # 在指定路径生成规范配置文件模板
├── advise | adv [target] [--json]                  # 只读预检：技术栈侦测、配置校准与定位跨层重复词
├── hub
│   ├── init [--home <dir>] [-f]                    # 初始化 Hub 双/三库骨架与本机状态
│   ├── restore [--home <dir>]                      # 新机克隆后一键重建本机映射与全局同步 (支持纯个人单库)
│   ├── detach company [--dry-run]                  # 一键卸载公司域 (清理投影与指纹，跨域安全复检)
│   └── remove <hub> [-c]                           # 按 Hub (personal|company|all) 卸载并清理投影
├── project | p
│   ├── add <path> [--hub <h>] [--profile <id>]     # 纳管新项目并自动侦测技术栈与生成覆盖层
│   ├── list | ls                                   # 列出所有纳管项目及同步状态
│   └── remove <name> [-c]                          # 解绑项目 (等同于顶层 ahub remove)
├── remove | rm <name> [-c]                         # 顶层快捷解绑项目并精确清理托管投影与指纹
├── sync | s [project] [--all] [--system] [--projects-only] [--prune-legacy] [--dry-run]
│                                                   # 双层正交同步：默认先同步系统级再同步纳管项目
├── doctor | d [project] [--all] [--fix]            # 全量健康体检：双层漂移、重复注入、预算与域隔离
└── learn | l
    ├── harvest [--since 7d] [--sources all|...]    # 多工具增量采集 + 强制前置脱敏
    ├── distill [--provider claude|codex|pi|agy]    # 语义提纯为结构化经验卡 → .local/pending/
    ├── add [--file -] [--scope personal|company]   # 手动/Agent 管道快捷录入
    ├── review [--auto]                             # 交互式或置信度自动批量审核晋升
    ├── remove | rm <card-id>                       # 从待审核池直接删除指定经验卡
    └── forge [--topic <tag>]                       # 同主题聚簇生成 SKILL.md 草案
```

---

## 4. 客户端双层投影矩阵（精确适配与防泄漏规范）

| 客户端 | 类型 | 系统级投影落点 (Layer 0) | 项目级常驻规则 (Always-On) | 项目级条件规则 (Conditional) | 项目级 MCP 隔离落点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Antigravity (`agy`)** | CLI/IDE | `~/.gemini/config/plugins/agenthub-global/`<br/>• `rules/AGENTS.md`<br/>• `skills/` (Junction) | `<project>/AGENTS.md` 托管块内联 | `.agents/rules/*.md`<br/>(专用于带 frontmatter 条件规则) | `.agents/plugins/agenthub-proj-<slug>-<hash6>/`<br/>**彻底切断全局写盘，防止内网 MCP 泄漏** |
| **Qoder / Qoder CN** | GUI/IDE | `~/.qoder/` (或变体 homeRoot)<br/>• `AGENTS.md` (托管块)<br/>• `skills/` (Junction) & `agents/` | `<project>/AGENTS.md` 托管块内联 | `.qoder/rules/*.md`<br/>(专用于条件规则) | `.qoder/settings.local.json` (或 `.mcp.json`) |
| **Claude Code** | CLI | `~/.claude/skills/` (Junction) | `CLAUDE.md`<br/>(薄壳引用 `@AGENTS.md`) | `.claude/rules/*.md` | `.mcp.json` (单仓私有) |
| **Codex CLI** | CLI | `~/.agents/skills/` (Junction) | `<project>/AGENTS.md` 托管块内联 | 内联模块化段落 | `~/.codex/config.toml` (项目条目) |
| **Pi** | CLI | `~/.agents/skills/` (Junction) | `<project>/AGENTS.md` 托管块内联 | 内联模块化段落 | `.pi/settings.json` |
| **Trae** | GUI | 统一 Skills 池分发 | `.trae/rules/project_rules.md` | `.trae/rules/*.md` | `.trae/mcp.json` |

---

## 5. 关键安全与核心防御机制

1. **双层正交零双投与差集去重**（`System Scope ∩ Project Scope = ∅`）：
   - 系统级底座只在用户主目录单点投影生效；
   - 项目在计算继承链时，自动从其 Profile/Overlay 中剥离与系统级同名同源的 Rules、Skills 与 MCP，消除跨层双投并夺回近半上下文预算。
2. **AGY 插件独占隔离与 MCP 防泄漏红线**：
   - 彻底切断将项目/公司级 MCP 追加写入全局 `~/.gemini/config/mcp_config.json` 的旧做法；
   - 项目级 MCP 统一生成为项目专用的轻量 Workspace Plugin（`agenthub-proj-...`），公司敏感数据库和内网服务仅授权项目可见。
3. **事务化投影 + Marker 指纹保护**：
   - 托管块严格内嵌 SHA-256 校验和；检测到用户手工编辑时立即中止并报错（退出码 3），绝不静默覆盖；
   - 托管块之外的手写内容 100% 原样保留；写入过程全程加跨平台文件锁（支持 WSL2）。
4. **单向物理与逻辑安全隔离**：
   - 严格划分 `personal` 与 `company` 域；`personal` 项目绝对禁止跨域引用 `company` 规则/Skill/MCP；
   - 提供 `ahub hub detach company` 一键卸载与跨域残留巡检机制，公司离职或项目交接时实现 0 残留。
5. **模板化与单一事实源（SSOT）**：
   - 版本号与构建体系动态联动，杜绝 CLI 版本脱节；
   - 统一提供 `ahub template` 标准脚手架，保障多端协同配置标准的确定性。
