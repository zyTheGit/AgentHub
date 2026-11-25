# AgentHub v1.0 产品需求与架构规格文档（PRD）

- **版本状态**：v1.0 Clean-Slate 正式版定稿（直接从 0.2.x 个人实验态重构收敛，不保留任何历史兼容层）
- **核心定位**：以 `AGENTS.md` 为默认主锚点的**手术刀式非破坏 AI 编码配置合成器（Surgical, Non-Destructive AI Config Composer）**
- **竞品调研依据**：[COMPETITOR-ANALYSIS.md](./COMPETITOR-ANALYSIS.md)

---

## 1. 产品背景与核心定位

### 1.1 赛道现状与唯一核心护城河

跨 AI 编码客户端配置分发赛道中，`intellectronica/ruler` 与 `dyoshikawa/rulesync` 均将目标配置文件视为**纯编译产物（整文件覆盖）**：
- 执行生成命令会覆盖手写的 `AGENTS.md` / `CLAUDE.md`（`rulesync` 甚至无备份）；
- 静默删除 `.mcp.json` 中未在源配置声明的私有 MCP Server；
- 静默清空 `.claude/settings.json` 中的 `env` 字段及手写 `permissions.allow` / `permissions.ask` 条目。

AgentHub v1.0 确立唯一核心护城河——**基于精确 Manifest 追踪的全栈非破坏合并（Surgical Merge Everywhere）**：

> **English**: *`ruler` and `rulesync` overwrite your `AGENTS.md` and `settings.json`; AgentHub surgically updates only its managed blocks and keys—leaving every handwritten line, custom permission, and private MCP server untouched.*
>
> **中文**：`ruler` / `rulesync` 会整文件覆盖你的 `AGENTS.md` 与 `settings.json`；AgentHub 只更新声明过的托管块、JSON 键/权限集合与技能软链，手写内容一行不动。

### 1.2 从 0.2.x 实验态到 v1.0 的收敛原因

0.2.x 实验阶段处于无外部用户的个人探索期，积累了三项结构性包袱，v1.0 直接推倒重整：
1. **砍掉偏离主定位的重型子系统**：移除离线会话日志采集/提纯子系统（`learn`，约 2,000 行）、与 `doctor` 重叠的预检器（`advise` + `stack-detector`，约 1,700 行）、独立配置模板命令（`template`）及旧版残留猜测清理器（`--prune-legacy`）。
2. **补齐单仓自包含与 CI 闭环**：打破过去强依赖本机外置注册表的限制，新增项目内 `.agenthub/` 自包含模式与 `ahub doctor --ci` 门禁。
3. **统一配置协议与中立工程术语**：消除 `system/` vs `personal/global/` 双路径回退与 `skills` vs `extra_skills` 字段分裂；全仓清除非中立场景词汇，统一为通用的命名配置库与隔离作用域模型。

---

## 2. 架构设计铁律与收敛清单

### 2.1 四项核心设计铁律

1. **零历史兼容包袱（Clean-Slate v1.0）**：统一启用纯净的 `version: 1` 正式版 Schema 与 Manifest 协议，不保留任何 0.2.x 旧字段兼容或回退分支。
2. **默认锚定 `AGENTS.md` 与同仓单槽位零重复**：
   - 常驻（Always-On）项目规则默认唯一写入项目根目录 `AGENTS.md` 的 `<!-- BEGIN AGENTHUB -->` 托管块；
   - 原生读取 `AGENTS.md` 的客户端共享该单槽位，绝不在私有 `rules/` 目录重复写入常驻规则；
   - 对不直接读取 `AGENTS.md` 的客户端（如 `claude`），仅在 `CLAUDE.md` 中以托管块维护 `@AGENTS.md` 薄壳引用，保留其块外手写内容；
   - 客户端模块化 `rules/` 目录仅用于存放带 `globs` / `manual` 等触发条件的局部规则（Scoped Rules）。
3. **双模同构正交（Repo-local + Global Home）**：
   - 单项目 `.agenthub/config.yaml`、本机全局 `system/config.yaml`、技术栈 `profile.yaml` 与单仓 `overlay.yaml` **完全共享同一套资产声明结构（`BundleSpec`）**；
   - 系统级（System Scope）与项目级（Project Scope）严格正交（`System ∩ Project = ∅`），自动差集去重。
4. **全仓术语中立化（Domain-Neutral Vocabulary）**：
   - 源码、CLI 提示、测试夹具与文档统一采用纯粹中立的工程概念：**系统通用层（`system`）**、**命名配置库（`hubs/<id>`，如 `personal`、`work`、`oss`）**、**受控隔离域（`isolated: true`）**。

### 2.2 0.2.x → v1.0 裁剪与收敛对照表

| 0.2.x 模块 / 命令 | v1.0 裁决 | 处置方式 |
| :--- | :--- | :--- |
| `ahub learn` 全子命令 | **彻底移除** | 剥离离线日志采集/提纯链路；日常规则沉淀回归直接编辑规则文件或轻量会话内 Skill。 |
| `ahub advise` + `stack-detector` | **彻底移除** | 移除启发式技术栈猜测；保留「3-gram 跨层提示词重复检测」并入 `ahub doctor`。 |
| `ahub template` 全子命令 | **彻底移除** | 同构 `BundleSpec` 大幅简化配置结构，由 `ahub init` 直接生成最小配置文件。 |
| `ahub sync --prune-legacy` | **彻底移除** | 移除历史路径猜测清理，一切回收动作严格基于精确 Manifest 执行。 |
| `remove` / `hub remove` / `hub detach` | **三合一收敛** | 统一为单一命令 `ahub detach [<project>] [--hub <id>] [--local] [--dry-run]`。 |
| 固定双库枚举 + `personal/global` 回退 | **重构泛化** | 全局底座唯一收口于 `<home>/system/`；子库统一收纳于 `<home>/hubs/<id>/`，通过 `isolated: boolean` 控制隔离级别。 |

---

## 3. 统一数据模型与目录结构

### 3.1 同构资产声明模型（`BundleSpec`）

四个配置层级（Repo-local、System、Profile、Overlay）共享完全一致的资产声明字段：

```yaml
# BundleSpec 核心字段（全层级同构）
rules:
  - "00-core-habits.md"          # 相对当前配置包 rules/ 目录的规则文件
skills:
  - "code-review"                # 技能目录名（跨库引用可写 <hub-id>:<skill-name>）
agents:
  - "arch-reviewer.md"           # Subagent 定义文件
mcp:
  - "postgres-dev"               # 引用 mcp.yaml 中注册的 Server 名称
settings:
  permissions:
    allow:
      - "Bash(npm test*)"
      - "Bash(npm run lint*)"
    ask:
      - "Bash(git push*)"
    deny:
      - "Read(.env*)"
  hooks: {}                      # 客户端原生生命周期 Hooks 托管键值
ignore:
  - "secrets/**"
  - "*.pem"
```

### 3.2 模式一：项目内自包含模式（Repo-local `.agenthub/`）

面向单项目协作、开源仓库与 CI 自动门禁，**无需本机存在 `<AGENT_HUB_HOME>` 即可独立闭环运行**：

```text
<project>/
├── .agenthub/
│   ├── config.yaml              # version: 1, targets + BundleSpec
│   ├── rules/                   # 项目规则源文件（支持 always 与 globs 条件 frontmatter）
│   ├── skills/                  # 随仓库共享的技能目录
│   ├── agents/                  # 随仓库共享的 Subagents
│   ├── mcp.yaml                 # 项目级 MCP 注册表（仅允许 ${ENV_VAR} 占位符，禁明文凭据）
│   └── state/
│       └── manifest.json        # 项目内托管指纹清单（随 Git 提交供 CI 校验）
└── AGENTS.md                    # 含 <!-- BEGIN AGENTHUB --> 托管块的主规则文件（块外手写保留）
```

`.agenthub/config.yaml` 示例：

```yaml
version: 1
targets:
  - agy
  - claude
  - cursor
  - codex
rules:
  - "00-architecture.md"
  - "10-testing.md"
skills: []
mcp: []
settings:
  permissions:
    allow:
      - "Bash(npm test*)"
      - "Bash(npm run lint*)"
ignore:
  - ".local/**"
```

### 3.3 模式二：本机跨项目中心库模式（Global Home）

面向跨多项目复用技术栈基线、管理全局通用习惯及多工作区物理隔离。默认路径为 `~/.config/agent-hub`（支持 `~/.config/agent-hub/bootstrap.json`、`AGENT_HUB_HOME` 环境变量或 `-H <dir>` 重定向）：

```text
<AGENT_HUB_HOME>/
├── system/                      # 【唯一全局通用底座 Layer 0】跨全机任意目录生效
│   ├── config.yaml              # version: 1, BundleSpec（严禁引用 isolated 子库资产）
│   ├── rules/
│   │   └── 00-core-habits.md
│   ├── skills/                  # 全局通用技能（或引用非隔离库技能如 personal:daily-report）
│   └── mcp.yaml                 # 全局无状态通用 MCP
│
├── hubs/                        # 【命名配置库集合】按作用域分库管理，目录名即默认 Hub ID
│   ├── personal/
│   │   ├── hub.yaml             # version: 1, id: personal, isolated: false
│   │   ├── profiles/
│   │   │   └── ts-cli/
│   │   │       ├── profile.yaml # version: 1, extends?: [...], BundleSpec
│   │   │       └── rules/
│   │   ├── skills/
│   │   ├── agents/
│   │   ├── mcp/
│   │   └── overlays/
│   │       └── my-app/
│   │           ├── overlay.yaml # version: 1, profile: ts-cli, targets?, git_exclude?, BundleSpec
│   │           └── rules/
│   │
│   └── work/                    # 【受控隔离子库示例】
│       ├── hub.yaml             # version: 1, id: work, isolated: true, forbidden_terms: [...]
│       ├── profiles/
│       ├── skills/
│       ├── agents/
│       ├── mcp/
│       └── overlays/
│
├── custom-targets.yaml          # 【可选】仅用于派生内置客户端变体（extends + home_root）
└── .local/                      # 【本机私有运行态，严禁入 Git】
    ├── machine.yaml             # version: 1，全局启用客户端与本机项目路径注册表
    └── state/
        ├── manifests/           # __system__.json 与各纳管项目的精确托管清单
        └── snapshots/           # 最近 10 次 sync/adopt/detach 事务的字节级改前快照
```

`.local/machine.yaml` 结构规格：

```yaml
version: 1
global_targets:
  - agy
  - qoder
  - claude
  - codex
skill_link_mode: junction        # junction（Windows 免管理员软链 / Unix symlink）| copy
external_hubs: {}                # 可选：挂载不在 <home>/hubs/ 下的外部独立 Git 库路径
projects:
  my-service:
    hub: work
    path: "D:/projects/my-service"
    profile: backend-java
    targets: [agy, qoder, claude]
    git_exclude: true            # 自动将本机投影路径写入目标仓 .git/info/exclude 托管块
    target_overrides:
      agy:
        skill_link_mode: copy
```

### 3.4 多层合成优先级与正交差集规则

当同一项目同时存在本机 Global Home 与项目内 `.agenthub/` 时，合成顺序确定性定义为：
1. **`Layer 0: System Scope (<home>/system/)`** → 仅投影至用户主目录各客户端全局配置，**绝不重复内联进项目文件**；
2. **`Layer 1: Repo-local (.agenthub/config.yaml)`** → 项目随仓共享的团队公共基线；
3. **`Layer 2: Hub Profile (<hub>/profiles/<id>, 支持 extends 链)`** → 本机绑定的跨项目技术栈规范（自动剔除已在 Layer 0 挂载的同名资产）；
4. **`Layer 3: Project Overlay (<hub>/overlays/<project>)`** → 本机针对该项目的私有增量覆盖（若 `git_exclude: true`，本机私有增量 MCP/Skills 路由至 `.local` 配置槽位并写入 `.git/info/exclude`）。

### 3.5 标准 Skill 资产规范

由 AgentHub 分发的每个 Skill 目录（`<skill-name>/SKILL.md`）须满足：
1. **Frontmatter 最小兼容集**：必须包含非空 `name`（且与目录名严格一致）与 `description`，确保 Antigravity / Claude / Cursor / Codex / Qoder 等客户端均不静默忽略。
2. **零明文凭据与零绝对路径**：目录内禁止包含 `.env`、私钥文件或本机硬编码路径（由 `ahub doctor` 门禁强制校验）。

---

## 4. 核心功能需求规格（Functional Requirements）

### FR-1：全栈非破坏合并引擎（Surgical Merge Engine）

| 资产类别 | 代表目标文件 | 写入策略 | 非托管内容保护承诺 |
| :--- | :--- | :--- | :--- |
| **常驻规则文档** | `AGENTS.md`（默认主锚点）、`GEMINI.md`、`.github/copilot-instructions.md`、`CLAUDE.md`（`@AGENTS.md` 薄壳） | `managed-block`（`<!-- BEGIN/END AGENTHUB -->` + LF 归一化 SHA-256 冲突校验） | 块外手写说明 **100% 原样保留**；若检测到用户手动修改了托管块内部且未传 `--force`，以退出码 `3` 安全中止并提示冲突位置。 |
| **Ignore 忽略文件** | `.claudeignore`、`.cursorignore`、`.aiignore`、`.git/info/exclude` | `managed-block`（`# BEGIN/END AGENTHUB`） | 原有忽略条目与注释 100% 保留。 |
| **MCP 配置文件** | `.mcp.json`、`~/.qoder/settings.json`、`.cursor/mcp.json`、`.vscode/mcp.json`、`opencode.json`、`.codex/config.toml` | JSON `managedJsonKeys` / TOML `managed-block` / AGY `workspace-plugin` | 仅增删改 Manifest 登记过的托管 Server 键；用户手写的私有 MCP Server 100% 保留。 |
| **客户端 Settings & Permissions** | `.claude/settings.json`、`.claude/settings.local.json`、`.gemini/settings.json` | **`managedJsonSets`（数组元素级）+ `managedJsonKeys`（Hooks 键级）** | **顶层 `env`、`model` 等一切非托管字段 100% 保留**；`permissions.allow/ask/deny` 数组中仅增删 Manifest 记录过的托管规则字符串，用户手写权限条目零丢失。 |
| **Skills & Subagents** | `.agents/skills/*`、`.claude/skills/*`、`.cursor/skills/*`、`.qoder/agents/*` | 单条目软链（Junction/Symlink）或带 `.agenthub-skill-manifest.json` 校验的拷贝 | 回收过期技能或执行 `detach` 时仅移除 Manifest 登记的具体子项，**严禁对整个 `skills/` 或 `agents/` 目录执行删除**。 |

`ManagedManifest`（`version: 1`）集合级追踪数据结构：

```typescript
export interface ManagedJsonSetRecord {
  readonly filePath: string;
  readonly relativePath?: string;
  /** 点分 JSON 路径，如 "permissions.allow" | "permissions.ask" | "permissions.deny" */
  readonly jsonPath: string;
  /** 本次由 AgentHub 注入的托管元素集合 */
  readonly items: readonly string[];
}
```

### FR-2：6 大核心 CLI 命令规格

| 命令与别名 | 参数规格 | 行为定义 |
| :--- | :--- | :--- |
| **`ahub init`** | `[dir] [--global] [--targets <list>] [-f, --force]` | • 默认在目标项目创建 `.agenthub/config.yaml` 与示例规则；<br>• `--global`：在 `<AGENT_HUB_HOME>` 初始化 `system/`、`hubs/default/` 与 `.local/machine.yaml` 骨架。 |
| **`ahub adopt`**<br>（别名：`import`） | `[dir] [--from <auto\|agents\|ruler\|rulesync>] [--hub <id>] [-y, --yes]` | • **竞品迁移**：识别 `.ruler/` 或 `.rulesync/`，一键转换规则、MCP 与权限至 `.agenthub/`；<br>• **存量手写半收编**：解析现有 `AGENTS.md` / `CLAUDE.md` / `.cursor/rules/*.mdc` / `.mcp.json` / `.claude/settings.json`，交互式勾选需纳入托管的段落与键，将原文件就地转为「块外手写保留 + `<!-- BEGIN AGENTHUB -->` 托管块」（`-y` 全量自动收编）。执行前自动创建快照。 |
| **`ahub sync`**<br>（别名：`s`） | `[project] [--system] [--projects-only] [--local] [--diff] [--dry-run] [-f, --force]` | • 在存在 `.agenthub/` 的目录且未传项目名时，优先同步当前项目；在 Global Home 模式下默认先同步 `system` 再批量同步全部注册项目；<br>• `--diff`：内存计算并打印彩色 Unified Diff 后退出（零写盘）；<br>• 实际落盘前自动写入事务快照。 |
| **`ahub diff`** | `[project] [--system]` | 等同 `ahub sync --diff` 的语义化快捷入口，直观展示托管块内行变更与 JSON 托管键/权限增删预览。 |
| **`ahub revert`** | `[tx-id] [--list] [-f, --force]` | • `--list`：列出最近 10 笔本地同步/收编/解绑事务快照（时间、操作类型、涉及文件数）；<br>• 默认字节级原子恢复最近一笔事务（新建的文件/软链精确移除，修改的文件恢复改前原文，同步还原上一版 Manifest）。 |
| **`ahub detach`** | `[project] [--hub <id>] [--local] [--dry-run]` | • 传 `<project>` 或 `--local`：按 Manifest 剥离指定项目的全部托管块（块外手写若非空则保留文件，纯空壳文件自动清理）、托管 JSON 键/集合与技能软链，并从 `machine.yaml` 解绑；<br>• 传 `--hub <id>`：批量剥离该命名库下全部关联项目的投影，若该库为 `isolated: true` 则额外执行跨库与系统层零残留安全复检。 |
| **`ahub doctor`**<br>（别名：`d`） | `[project] [--ci] [--json]` | 执行全量健康与安全门禁（含任何 `error` 级问题时返回非零退出码）：<br>1. 托管块与托管 JSON 键/集合 SHA-256 漂移及手工篡改冲突检测；<br>2. 跨层与跨文件 **3-gram 相似度重复提示词检测**；<br>3. 常驻上下文体积（22KB 预警 / 24KB 错误）与估算 Token（8K / 15K）预算门禁；<br>4. 规则中引用的 `npm run <script>` 真实性校验与失效软链检查；<br>5. **受控隔离域审计（Isolation Gate）**：阻断 `isolated: true` 子库资产流入 `system/`、阻断跨隔离库引用、阻断 `forbidden_terms` 命中与明文密钥文件；<br>6. `--ci` 模式：零本机 `<AGENT_HUB_HOME>` 依赖，直接校验当前仓库 `.agenthub/` 与工作区文件一致性。 |

> 辅助管理子命令保留精简的 `ahub hub {list, restore}` 与 `ahub project {list, add}`（`project add` 添加绑定后自动触发首次同步）。

### FR-3：14 大主流客户端一等公民矩阵与条件规则转译

v1.0 内置支持 **14 个主流 AI 编码客户端**。凡原生读取 `AGENTS.md` 的客户端一律复用根目录 `AGENTS.md` 单一托管块，杜绝多文件重复生成：

| Target ID | 客户端名称 | 常驻规则投影（Always-On） | 条件规则目录 & 原生 Frontmatter 转译 | 项目级 MCP / Settings 投影 |
| :--- | :--- | :--- | :--- | :--- |
| `agy` | Antigravity CLI/IDE | 共享 `AGENTS.md` 托管块（系统级：`~/.gemini/config/plugins/agenthub-global/`） | `.agents/rules/<name>.md` | `.agents/plugins/agenthub-proj-<slug>-<hash6>/` |
| `qoder` | Qoder IDE/CLI | 共享 `AGENTS.md` 托管块（系统级：`~/.qoder/AGENTS.md`） | `.qoder/rules/<name>.md` | `git_exclude` 分别路由 `.qoder/settings.local.json` 或 `.mcp.json` |
| `qoder-cn` | Qoder CN | 继承 `qoder`（默认 `homeRoot: ~/.qoder-cn`） | `.qoder/rules/<name>.md` | 同 `qoder` |
| `claude` | Claude Code | `CLAUDE.md` 托管块写入 `@AGENTS.md` 薄壳（系统级：`~/.claude/CLAUDE.md`） | `.claude/rules/<name>.md`（转译 `paths: [...]`） | MCP: `.mcp.json`；Settings: `.claude/settings.json`（或 `.local.json`） |
| `codex` | OpenAI Codex CLI | 共享 `AGENTS.md` 托管块（系统级：`~/.codex/AGENTS.md`） | — | `.codex/config.toml`（`# BEGIN/END AGENTHUB`） |
| `pi` | Pi Coding Agent | 共享 `AGENTS.md` 托管块 | — | `.pi/settings.json`（`mcpServers` 托管键） |
| `trae` | Trae IDE | `.trae/rules/project_rules.md` 托管块 | `.trae/rules/<name>.md` | `.trae/mcp.json` |
| `cursor` | Cursor IDE | 共享 `AGENTS.md` 托管块 | `.cursor/rules/<name>.mdc`（转译 `description`, `globs`, `alwaysApply: false`） | `.cursor/mcp.json` |
| `copilot` | GitHub Copilot | `.github/copilot-instructions.md` 托管块 | `.github/instructions/<name>.instructions.md`（转译 `applyTo: "<glob>"`） | `.vscode/mcp.json`（根键 `servers`） |
| `windsurf` | Windsurf | 共享 `AGENTS.md` 托管块 | `.windsurf/rules/<name>.md`（转译 `trigger: glob`, `globs`） | 系统级 `~/.codeium/windsurf/mcp_config.json` |
| `cline` | Cline | `.clinerules/00-agenthub.md` 托管块 | `.clinerules/<name>.md`（转译 `paths: [...]`） | 系统级 Cline MCP 配置 |
| `roo` | Roo Code | 共享 `AGENTS.md` 托管块 | `.roo/rules/<name>.md` | `.roo/mcp.json` |
| `gemini` | Gemini CLI | `GEMINI.md` 托管块（系统级：`~/.gemini/GEMINI.md`） | — | `.gemini/settings.json`（`mcpServers` + `permissions`） |
| `opencode` | OpenCode | 共享 `AGENTS.md` 托管块 | — | `opencode.json`（根键 `mcp`） |

`custom-targets.yaml` 精简为纯变体派生配置（仅供定制版客户端重定向主目录）：

```yaml
version: 1
targets:
  my-custom-qoder:
    extends: qoder
    home_root: "~/.my-qoder"
```

### FR-4：开箱即用 GitHub Actions CI Gate

仓库与文档直接提供标准 CI 守卫模板（`.github/workflows/agenthub-check.yml`）：

```yaml
name: AgentHub Config Gate
on:
  pull_request:
  push:
    branches: [main]

jobs:
  agenthub-doctor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - name: Verify managed blocks and context budget
        run: npx --yes @zythegit/agent-hub doctor --ci
```

---

## 5. 本机存量中心库升迁 v1.0 指南

针对 0.2.x 阶段的本机 `<AGENT_HUB_HOME>` 目录，按以下 5 步直接重构为 v1.0 标准结构：

1. **合并唯一全局层 `system/`**：将原 `personal/global/` 下的规则、技能引用与 `mcp.yaml` 合并收口至 `<AGENT_HUB_HOME>/system/config.yaml` 与 `system/mcp.yaml`，移除原 `personal/global/` 目录。
2. **收纳子库至 `hubs/<id>/` 并中立化命名**：
   - 将原平铺的子库移入 `<AGENT_HUB_HOME>/hubs/personal/`（`isolated: false`）与 `<AGENT_HUB_HOME>/hubs/work/`（`isolated: true`）；
   - 将各 `profile.yaml` 与 `overlay.yaml` 统一为同构 `BundleSpec` 字段（原 `extra_skills` / `extra_mcp` 直接统一为 `skills` / `mcp`）。
3. **重写 `.local/machine.yaml`**：替代旧版 `machine.local.yaml`。
4. **清理废弃状态**：移除空的 `custom-targets.yaml`，以及 `.local/` 下原 `learn` 子系统遗留的 `pending/`、`state/harvested/`、`distilled-files.json`、`harvest-cursors.json`。
5. **自举示范（Dogfooding）**：将 `AgentHub` 仓库自身迁入项目内 `.agenthub/config.yaml` 模式并启用 `.github/workflows/agenthub-check.yml`。

---

## 6. 非功能需求（Non-Functional Requirements）

1. **工程质量与体积红线**：TypeScript 严格模式（零 `any` 逃逸）、Zod v4 Schema 强校验、Biome 零警告、单源码文件严格 **≤ 500 行**（`npm run lint:size` 硬门禁）。
2. **跨平台与编码一致性**：所有文件读写显式指定 `UTF-8`（无 BOM）+ `LF` 换行归一化；路径唯一性比对在 Windows 下大小写不敏感；Windows 默认采用免管理员权限的 Directory Junction 分发 Skills（对存在 Go `IsDir` 限制的客户端如 `agy` 自动启用受 Manifest 校验的 `copy` 模式）。
3. **幂等性与性能**：连续执行两次 `ahub sync` 产生零磁盘写入、零快照新增（100% 幂等）；10+ 纳管仓库批量同步耗时 ≤ 3 秒。
4. **安全与隔离红线（Fail-Closed）**：严禁将 `process.env` 中的真实密钥明文展开落盘；`isolated: true` 子库的任何规则、技能、Subagent 与 MCP 一旦出现在 `system/` 或跨库绑定中，`ahub sync` 与 `ahub doctor` 必须立即报错阻断。

---

## 7. 验收标准（Definition of Done）

- [ ] **非破坏合并全栈验收**：在包含手写项目介绍的 `AGENTS.md`、包含自定义 `env` 与手写 `permissions.allow` 的 `.claude/settings.json`、包含私有 Server 的 `.mcp.json` 以及含原有规则的 `.cursorignore` 中，依次执行 `ahub sync` → 修改托管配置再 `ahub sync` → `ahub detach --local`，验证所有非托管手写内容 **100% 完好无损**。
- [ ] **单仓与 CI 闭环验收**：在无 `<AGENT_HUB_HOME>` 的纯净隔离目录中，执行 `ahub init` → `ahub sync` → `ahub doctor --ci`（退出码 `0`）；手动篡改 `AGENTS.md` 托管块内任意字符后再次执行 `ahub doctor --ci`，准确拦截并返回非零退出码。
- [ ] **收编与快照回滚验收**：对含手写内容的 `AGENTS.md` 及 `.rulesync/` 目录执行 `ahub adopt -y` 完成就地托管化，再执行 `ahub revert`，验证所有受影响文件字节级还原至操作前状态。
- [ ] **作用域隔离验收**：配置 `hubs/work/hub.yaml` 为 `isolated: true`，尝试在 `system/config.yaml` 引用 `work` 技能或跨库挂载时被 `sync` 与 `doctor` 硬阻断；执行 `ahub detach --hub work` 后全机零残留。
- [ ] **术语洁净度与门禁验收**：全仓 `src/`、`tests/`、`README.md` 与 `docs/` 不含禁用组织/人事场景敏感词；仓库根补齐 MIT `LICENSE`；`npm run typecheck && npm run lint && npm test && npm run build` 全部通过。
