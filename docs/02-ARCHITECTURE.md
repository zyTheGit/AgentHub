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
        PEND --> REV["Review 交互审核<br/>晋升 Personal / Company / Forge Skill / 丢弃"]
    end

    subgraph SoT["单一事实源：两库三层数据模型"]
        P_HUB["ai-hub-personal (私有 Git)<br/>• global/ (Layer 0)<br/>• profiles/personal-dev/ (Layer 1)<br/>• skills/ (通用)<br/>• mcp/personal.yaml"]
        C_HUB["ai-hub-company (本地/内网 Git)<br/>• profiles/company-fe-subapp/<br/>• profiles/company-fe-lib/<br/>• profiles/company-be-java/<br/>• skills/ (pms-element-ui 等)<br/>• mcp/company.yaml<br/>• overlays/&lt;project&gt;/ (Layer 2)"]
        LOCAL["~/.config/agent-hub/machine.local.yaml<br/>(仅本机：路径映射 + 环境变量引用)"]
    end

    REV -- "Personal 经验" --> P_HUB
    REV -- "Company 经验" --> C_HUB

    subgraph Engine["一处调整、多处更新：事务化投影内核 (core)"]
        RES["Three-Tier Resolver<br/>Global + Profile(extends) + Overlay"]
        PROJ["Target Projectors<br/>Claude | Codex | Pi | AGY | Qoder | Trae"]
        TX["Transactional Writer<br/>Marker 指纹 + LF 哈希 + 目录锁 + 失败回滚"]
        EXCL["Git Exclude Manager<br/>.git/info/exclude 托管块"]
        JUNC["Skill Linker<br/>Windows Junction / Copy Fallback"]
        DOC["Doctor 巡检引擎<br/>漂移/脚本真实性/源文档 Hash 检查"]
    end

    P_HUB --> RES
    C_HUB --> RES
    LOCAL --> RES
    RES --> PROJ --> TX
    TX --> EXCL
    TX --> JUNC
    RES --> DOC
```

---

## 2. 两库三层数据模型与目录规范

### 2.1 `ai-hub-personal/` 目录结构（个人私有 Git）

```text
ai-hub-personal/
├── hub.yaml                        # Hub 元信息 (id: personal, visibility: private)
├── global/                         # Layer 0：所有项目默认继承的个人底座
│   ├── rules/
│   │   ├── 00-core-habits.md       # 中文回复、读后改、不擅自 push、UTF-8/LF
│   │   └── 10-engineering.md       # 单文件 ≤500 行、渐进式披露、弱 AI 化表达
│   └── mcp.yaml                    # 通用 MCP 模板（无密钥）
├── profiles/                       # Layer 1：个人技术栈 Profile
│   └── personal-dev/
│       ├── profile.yaml            # extends: [global]
│       └── rules/
│           ├── python-uv.md
│           └── ts-node-biome.md
├── skills/                         # 通用 Skills 池（一处维护，Junction 分发）
│   ├── agent-hub-workflow/
│   ├── daily-report/
│   ├── code-review/                # 提炼自 .comate/agents/cr-*.md
│   └── module-splitter/            # 提炼自 AgentForge module-splitter.md
└── overlays/                       # 个人各项目薄覆盖层（≤60 行）
    ├── knowledge/overlay.md
    ├── jenkins-config/overlay.md
    └── agent-hub/overlay.md
```

### 2.2 `ai-hub-company/` 目录结构（本地 / 内网 Git，物理隔离）

```text
ai-hub-company/
├── hub.yaml                        # Hub 元信息 (id: company, visibility: internal-only)
├── profiles/                       # Layer 1：公司领域 Profiles
│   ├── company-fe-subapp/          # Vue 2.7 + qiankun + @custom/element-ui + 换肤 + $request
│   │   ├── profile.yaml            # extends: [personal:global]
│   │   └── rules/
│   │       ├── 01-qiankun-contract.md
│   │       ├── 02-ui-and-skinning.md
│   │       ├── 03-request-and-sdk.md
│   │       └── 04-coding-and-lint.md
│   ├── company-fe-lib/             # pms-base-element 组件库规范
│   └── company-be-java/            # JDK17 + 三方言 XML + Maven 私服 + MapStruct/BaseEntity
├── skills/                         # 公司专属 Skills 池
│   ├── pms-element-ui/
│   └── pms-knowledge-updater/
├── agents/                         # 公司专属审查/开发角色定义（供 Qoder/Claude 投影）
│   └── company-fe-reviewer.md
├── mcp/
│   └── company.yaml                # jenkins-config、mysql-pms-plan 等（密钥用 ${ENV}）
└── overlays/                       # 公司各项目薄覆盖层（按逻辑项目名，不含绝对路径）
    ├── pms-biz-materials-web/overlay.yaml + overlay.md
    ├── pms-biz-plan-web/overlay.yaml + overlay.md
    ├── pms-base-element/overlay.yaml + overlay.md
    ├── pms-biz-plan/overlay.yaml + overlay.md
    └── pms-common-project/overlay.yaml + overlay.md
```

### 2.3 本机配置（`~/.config/agent-hub/machine.local.yaml`，不入 Git）

```yaml
version: 1
hubs:
  personal: "~/ai-hub/personal"
  company:  "~/ai-hub/company"

targets:
  global: [claude, codex, pi, agy, qoder, trae]

skill_link_mode: junction   # junction | copy

projects:
  web-app:
    hub: company
    path: "~/projects/web-app"
    profile: company-fe-subapp
    targets: [claude, codex, pi, agy, qoder, trae]
    git_exclude: true       # 自动写入 .git/info/exclude

  backend-service:
    hub: company
    path: "~/projects/backend-service"
    profile: company-be-java
    targets: [claude, codex, pi, agy, qoder, trae]
    git_exclude: true
```

---

## 3. 统一 CLI 命令树设计

默认命令入口暂定 `ahub`（或复用 `aforge`，两者可互为别名）：

```text
ahub
├── hub
│   ├── init [--personal <dir>] [--company <dir>]   # 初始化双库骨架 + machine.local.yaml
│   ├── restore                                     # 新机克隆后一键重建本机映射与全局同步
│   └── status                                      # 查看已挂载 Hub 与本机配置状态
├── project
│   ├── add <path> [--hub personal|company] [--profile <id>]
│   ├── list                                        # 列出全部纳管项目及同步/漂移状态
│   └── remove <name> [--clean]                     # 解绑项目（可选清理投影文件）
├── learn
│   ├── harvest [--since 7d] [--sources all|...]    # 多工具增量采集 + 脱敏
│   ├── distill [--provider claude|codex|pi|agy]    # 提纯为结构化经验卡 → .pending/
│   ├── add [--file -] [--scope personal|company]   # 手动/Agent 管道快捷录入
│   ├── review                                      # 交互式审核：晋升 / 锻造 / 跳过 / 丢弃
│   └── forge [--topic <tag>]                       # 同主题 ≥3 卡聚簇生成 SKILL.md 草案
├── sync [project | --all] [--global-only] [--dry-run] [--force]
└── doctor [project | --all] [--fix]                # 漂移、脚本真实性、Junction、文档滞后巡检
```

---

## 4. 七端客户端投影矩阵（核心适配规范）

| 客户端 | 类型 | 规则主文件 | 模块化规则 / 角色 | Skills 分发落点 | MCP 配置落点与键名 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | CLI | `CLAUDE.md`（薄壳 `@AGENTS.md`） | `.claude/rules/*.md` | `~/.claude/skills/` & `.claude/skills/` | `.mcp.json` / `~/.claude.json` (`mcpServers`, `env`) |
| **Codex CLI** | CLI | `AGENTS.md` | 托管块内联 | `~/.agents/skills/` & `.agents/skills/` | `~/.codex/config.toml` (`mcp_servers`, `env`) |
| **Pi** | CLI | `AGENTS.md` | 托管块内联 | `~/.agents/skills/` & `.pi/` | `.pi/settings.json` (`mcpServers`, `env`) |
| **Antigravity (`agy`)** | CLI | `AGENTS.md` | `.agents/rules/*.md` | `.agents/skills/` & `~/.gemini/config/skills/` | `~/.gemini/config/mcp_config.json` (`mcpServers`, `env`) |
| **Qoder / Qoder CN** | GUI | `AGENTS.md` | `.qoder/rules/*.md` + `.qoder/agents/*.md` | `.qoder/skills/` | Qoder MCP JSON (`mcpServers`, `env`) |
| **Trae** | GUI | `.trae/rules/project_rules.md` | `.trae/rules/*.md` | 关键索引注入规则 + 统一 Skills 池 | Trae MCP JSON (`mcpServers`, `env`) |

---

## 5. 关键安全与稳定性机制

1. **事务化投影 + Marker 指纹**（继承 `AgentForge`）：
   - 任何写入前校验文件托管块哈希；若用户手动修改了托管块内容且未传 `--force`，中止并报退出码 `3`，绝不静默覆盖。
   - 托管块之外的手写内容 100% 原样保留。
   - 写入采用临时文件 + 原子重命名 + 失败全量回滚。
2. **Windows Junction 优先 + 拷贝降级**（吸收 `EvoKit`）：
   - 通过 `fs.symlink(src, dst, 'junction')` 创建目录联接，Windows 下无需管理员权限；若目标文件系统（如 WSL2 `/mnt/c`）不支持，自动降级为带 manifest 哈希的实体拷贝。
3. **`.git/info/exclude` 自动托管**：
   - 在公司仓的 `.git/info/exclude` 中维护独立托管块 `# BEGIN/END AGENTHUB`，列出本次投影产生的所有本机路径，团队成员完全不可见。
4. **学习数据双域隔离**：
   - `learn harvest` 采集时记录来源项目的 `cwd`；`learn review` 根据 `cwd` 自动匹配所属 Hub（个人 or 公司）并高亮提示；若用户试图将公司项目来源的卡片晋升到 `ai-hub-personal`，强制弹出二次脱敏确认。
5. **Doctor 真实性校验**：
   - 规则中若声明了 `npm run <script>`，自动核验目标项目 `package.json` 是否存在对应脚本，彻底杜绝“文档写着跑 Jest 但仓库没配 Jest”的假门禁。
