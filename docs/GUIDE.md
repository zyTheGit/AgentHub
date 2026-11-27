# AgentHub 使用指南：同步原理与配置文件详解

> 本文面向开发者与终端用户，完整说明 **AgentHub (`ahub`) 是如何同步配置的**、**每个配置文件的含义与写法**，以及日常高频场景的操作步骤。

---

## 一、同步是怎么工作的？

AgentHub 的核心设计原则是**「手术刀式非破坏合并（Surgical Merge）」**：只更新自己托管的那部分内容，绝不覆盖你在项目里手写的说明、自定义环境变量或私有 MCP 服务。

### 1. 两种工作模式

你可以按团队或个人习惯二选一，也可以**同时叠加使用**：

1. **单项目模式（`.agenthub/`）**：配置直接放在当前项目的 `.agenthub/` 目录里，跟随项目 Git 仓库走。团队成员拉下代码就能直接 `ahub sync`，也能在 CI 中跑 `ahub doctor --ci`。
2. **全局中心库模式（Global Home，如 `~/.config/agent-hub`）**：把所有项目共用的习惯、技术栈规范（Profile）、通用 Skills 和本地独立覆盖（Overlay）集中放在一台电脑的一个中心目录里，一次修改，批量同步到本机几十个项目。

### 2. 分层与合成顺序（如何做到不重复注入？）

当一个项目同时存在多层配置时，AgentHub 按**从通用到具体**的 4 层结构合成：

```text
Layer 0: 全局底座 (system/)          ──▶ 仅写入用户主目录（~/.claude/、~/.qoder/、~/.gemini/ 等）
                                          绝不重复复制进各个项目！

Layer 1: 项目共享 (.agenthub/)       ──┐
Layer 2: 技术栈基线 (profiles/)      ──┼─▶ 合并去重后，写入当前项目目录
Layer 3: 本机单仓覆盖 (overlays/)    ──┘   （AGENTS.md 托管块、条件 rules/、MCP、Settings）
```

- **系统层与项目层正交**：全局 `system/` 里的规则和技能只写一次到用户主目录，**不会**被重复复制进项目 `AGENTS.md`，避免浪费 AI 上下文 Token。
- **同仓单槽位**：原生支持 `AGENTS.md` 的客户端（如 Antigravity、Cursor、Codex、Qoder、Roo、Windsurf、Pi、OpenCode）共用项目根目录下的同一份 `AGENTS.md`；不原生读取 `AGENTS.md` 的 `claude` 仅在 `CLAUDE.md` 中自动维护一行 `@AGENTS.md` 引用。
- **常驻规则 vs 条件规则**：
  - 未声明触发条件（或 `activation: always`）的规则会合并写入 `AGENTS.md`。
  - 声明了 `globs`（或 `activation: scoped`）的规则会单独输出到各客户端自己的条件规则目录（如 `.cursor/rules/*.mdc`、`.claude/rules/*.md`、`.github/instructions/*.instructions.md`），并自动转译成对应客户端要求的 Frontmatter 格式。

### 3. 四类资产分别怎么写入？

| 资产类型 | 同步策略 | 对已有手写内容的保护 |
| :--- | :--- | :--- |
| **Markdown / TOML / Ignore**（`AGENTS.md`、`CLAUDE.md`、`.codex/config.toml`、`.claudeignore` 等） | **托管块合并**（仅替换 `<!-- BEGIN AGENTHUB -->` 到 `<!-- END AGENTHUB -->` 或 `# BEGIN/END AGENTHUB` 之间） | 块外手写内容 **100% 保留**。如果检测到你手工改过托管块内部，默认会拒绝覆盖并报错提示（除非加 `--force`）。 |
| **MCP 服务**（`.mcp.json`、`.cursor/mcp.json`、`.vscode/mcp.json` 等） | **JSON 键级托管合并**（仅增删 Manifest 登记过的 Server 键名） | 你自己手写的私有 MCP Server（如 `my-local-tool`）**100% 保留**；占位符 `${ENV_VAR}` 原样保留，绝不把明文密码写进项目文件。 |
| **客户端 Settings**（`.claude/settings.json`、`.gemini/settings.json`） | **集合级合并**（仅增删 `permissions.allow/ask/deny` 中的托管条目及 `hooks` 托管键） | 顶层 `env`、`model` 及你手写的权限条目 **100% 保留**。 |
| **Skills 技能目录** | **软链分发**（Windows 使用免管理员权限的 Directory Junction，macOS/Linux 使用 Symlink；兼容限制的客户端自动改用带校验清单的 Copy） | 仅管理自己链接过去的子目录，绝不整目录删除你本地自建的其它 Skill。 |

### 4. 安全兜底：预览、快照与无痕隐藏

- **先看再改（`ahub diff`）**：在内存中完成上述所有合并计算并打印 Unified Diff，**零磁盘写入**。
- **改前自动快照（`ahub revert`）**：每次 `sync` / `adopt` / `detach` 真正修改文件前，都会把原文件字节级备份到 `snapshots/`（滚动保留最近 10 笔）。如果某次同步发现改错了，一行 `ahub revert` 即可完整还原。
- **不污染团队 Git（`git_exclude: true`）**：在全局中心库模式下为项目开启 `git_exclude: true` 后，AgentHub 自动把本机同步生成的文件路径写入目标仓库的 `.git/info/exclude` 托管块中，`git status` 保持干净。

---

## 二、配置文件是什么意思？

在 AgentHub 中，**所有层级的资产声明字段都是同一套结构**，学一次即可通用所有配置文件：

### 通用资产字段速查（`rules` / `skills` / `agents` / `mcp` / `settings` / `ignore`）

```yaml
rules:
  - "00-architecture.md"         # 规则文件名（位于同级 rules/ 目录下）
skills:
  - "code-review"                # 技能目录名（位于 skills/ 目录下；跨库引用可写 personal:code-review；CLI 内置技能可写 builtin:agent-hub-workflow）
agents:
  - "reviewer.md"                # Subagent 文件名（位于 agents/ 目录下）
mcp:
  - "postgres-dev"               # MCP 配置文件名（位于同级 mcp.yaml 或 mcp/<name>.yaml）
settings:
  permissions:
    allow: ["Bash(npm test*)"]
    ask: ["Bash(git push*)"]
    deny: ["Read(.env*)"]
  hooks: {}
ignore:
  - "secrets/**"
```

### 1. 项目内配置文件：`.agenthub/config.yaml`

放在目标项目根目录下，适合单项目团队共享和 CI 校验：

```yaml
version: 1
targets:                         # 要投影给哪些 AI 客户端
  - claude
  - cursor
  - agy
rules:
  - "00-project.md"
skills: []
agents: []
mcp: []
settings:
  permissions:
    allow:
      - "Bash(npm test*)"
ignore:
  - "secrets/**"
```

同目录下的 `.agenthub/mcp.yaml` 用于注册本项目所需的 MCP Server：

```yaml
version: 1
servers:
  context7:
    command: npx
    args: ["-y", "@upstash/context7-mcp"]
    enabled: true
```

### 2. 规则文件的 Frontmatter 写法（`.agenthub/rules/*.md` 等）

- **不写 Frontmatter（或 `activation: always`）**：作为常驻规则合并进 `AGENTS.md`。
- **条件触发规则（按路径生效）**：

```markdown
---
description: TypeScript 编码规范
globs:
  - "src/**/*.ts"
  - "tests/**/*.ts"
---

- 禁止使用 any，外部输入统一使用 Zod 校验。
```

### 3. 全局中心库配置文件（Global Home，运行 `ahub init --global` 生成）

```text
<AGENT_HUB_HOME>/                # 默认 ~/.config/agent-hub（可通过 bootstrap.json 或 -H 指定）
├── system/                      # 全局通用层：所有项目和临时目录均生效
│   ├── config.yaml              # 全局规则、全局技能引用与通用 MCP 声明
│   ├── rules/*.md               # 例如 00-core-habits.md
│   └── mcp.yaml
├── hubs/                        # 命名配置库（可按用途分多个库）
│   ├── personal/
│   │   ├── hub.yaml             # 声明该库元信息（id、isolated）
│   │   ├── profiles/<stack>/profile.yaml
│   │   ├── overlays/<proj>/overlay.yaml
│   │   ├── skills/
│   │   └── mcp/
│   └── work/
│       └── hub.yaml             # 若设为 isolated: true，则禁止资产流入全局层或跨库引用
└── .local/
    ├── machine.yaml             # 本机私有状态：启用的全局客户端 + 本机项目物理路径映射（不入 Git）
    └── state/                   # 托管指纹、Manifest 与快照
```

各文件含义说明：

1. **`system/config.yaml`**：声明全机生效的通用规则（`rules`）、通用技能（`skills`）和无状态全局 MCP（`mcp`）。其中 `skills` 支持 `builtin:<name>` 虚拟命名空间（例如 `builtin:agent-hub-workflow`），直接引用随 `@zythegit/agent-hub` 发布的内置技能；升级 CLI 后执行 `ahub sync --system` 即可自动刷新，无需在配置库中手工维护副本。
2. **`hubs/<id>/hub.yaml`**：声明一个命名配置库的身份与隔离等级：
   ```yaml
   version: 1
   id: work
   isolated: true                # true = 受控隔离域，严禁其资产流入 system/ 或被其他库引用
   description: "工作区专用规范库"
   forbidden_terms: []           # 可选：全局扫描禁止泄露的敏感关键词
   ```
3. **`hubs/<id>/profiles/<name>/profile.yaml`**：某类技术栈的共享规范基线（如 `ts-cli`、`backend-java`），支持 `extends: ["personal:base"]` 继承。多个同类项目绑定同一个 Profile 后，改一处即可批量更新全部项目。
4. **`hubs/<id>/overlays/<project>/overlay.yaml`**：单个项目的本机薄覆盖层（仅补充该项目特有的端口、私有规则或专属 MCP），可单独覆盖 `targets` 与 `git_exclude`。支持可选的 `extends` 字段，在保留主 `profile` 的基础上叠加多个正交 Profile（如工程工作流技能包，允许跨库单向复用 `isolated: false` 配置库中的 Profile，严禁引用 `isolated: true` 配置库或 `system` 层）：
   ```yaml
   version: 1
   profile: work-java            # 主技术栈 Profile
   extends:                      # 可选：按顺序叠加的正交 Profile（共享菱形去重，不重复注入基线）
     - "personal:engineering-workflow"
     - "security-audit"
   targets: [claude, agy]
   git_exclude: true
   ```
   合并优先级顺序（后者覆盖前者同名 `skills` / `agents` / `mcp` / `hooks`，`rules` 按层追加、`permissions` 与 `ignore` 按序去重并集）：
   `.agenthub/`（Repo-local） → 主 `profile` 及其祖先链 → `overlay.extends` 按声明顺序展开（跳过已访问节点） → `overlay.yaml` 与 `overlay.md` 自身声明。
5. **`.local/machine.yaml`**：记录**当前这台电脑**的全局启用客户端（`global_targets`）、软链模式（`skill_link_mode: junction | copy`）以及已纳管项目的本地路径映射（`projects`）。换新电脑时只需克隆你的配置库仓库，运行 `ahub hub restore` 即可重建本机映射。
6. **`custom-targets.yaml`**（可选）：当你使用的客户端是某个内置客户端的定制版（只是主目录位置不同）时，用 3 行配置派生变体：
   ```yaml
   version: 1
   targets:
     my-qoder:
       extends: qoder
       home_root: "~/.my-qoder"
   ```

---

## 三、常见日常使用流程

### 场景 1：新项目快速开始（只用项目内 `.agenthub/`）

```bash
cd my-project
ahub init --targets claude,cursor,agy
# 编辑 .agenthub/rules/00-project.md 或 .agenthub/config.yaml
ahub diff                        # 预览改动
ahub sync                        # 非破坏合并落盘
ahub doctor --ci                 # 校验无漂移、未超上下文预算
```

### 场景 2：老项目已有手写 `AGENTS.md` / `.mcp.json` / `.ruler` / `.rulesync`

```bash
cd existing-project
ahub adopt                       # 交互式选择要纳入统一托管的段落与 MCP（或加 -y 自动收编）
# 收编后，未选中的项目手写段落会原封不动留在 AGENTS.md 托管块之外
# 如果收编结果不满意，立即撤销：
ahub revert
```

### 场景 3：用全局中心库同时管理多个本地项目

```bash
# 1. 初始化全局中心库（或在新电脑 clone 仓库后执行 ahub hub restore）
ahub init --global

# 2. 将本地项目注册到指定 Hub 与技术栈 Profile
ahub project add D:/projects/my-app --hub personal --profile ts-cli

# 3. 修改全局规则或 Profile 后，一键预览并全量同步
ahub diff --all
ahub sync
ahub doctor

# 4. 不再托管某个项目（或整批卸载某个隔离 Hub）
ahub detach my-app
ahub detach --hub work
```

### 场景 4：在 GitHub Actions CI 中防止配置漂移

在仓库新增 `.github/workflows/agenthub-check.yml`：

```yaml
name: AgentHub Check
on: [pull_request, push]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npx --yes @zythegit/agent-hub doctor --ci
```
