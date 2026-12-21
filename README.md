# AgentHub (`ahub`)

> **只更新声明过的托管块、JSON 键与权限条目，100% 保留你手写的 `AGENTS.md`、本地环境变量与私有 MCP 服务。**

AgentHub 是一个跨 AI 编码客户端的**非破坏配置合成器（Non-Destructive Config Composer）**。无论你使用 Antigravity、Claude Code、Cursor、Codex、GitHub Copilot、Qoder、Trae 还是 Windsurf，都可以用一套统一的配置文件管理规则、Skills、Subagents、MCP、Permissions 与 Ignore，并确保**块外手写内容一行不动**。

📘 **进阶文档**：想知道同步是如何工作的、每个配置文件有什么含义，请阅读 [使用指南：同步原理与配置文件详解](./docs/GUIDE.md)。

---

## 核心特性

- **全栈非破坏合并**：
  - `AGENTS.md`、`CLAUDE.md`、`.claudeignore` 等仅改写 `BEGIN/END AGENTHUB` 托管块，块外手写说明原样保留，手工改过块内时自动触发哈希冲突保护。
  - `.mcp.json`、`.claude/settings.json` 等按 Manifest 精确追踪托管键与 `permissions.allow/ask/deny` 条目，100% 保留你的 `env`、`model`、手写权限与私有 MCP Server。
  - Skills 通过软链（Windows 免管理员 Directory Junction / macOS & Linux Symlink）实时分发，不误删自建技能目录。
- **两种模式自由组合**：
  - **单项目模式（`.agenthub/`）**：随项目 Git 提交，零全局依赖，支持团队协作与 CI 校验（`ahub doctor --ci`）。
  - **全局中心库模式**：集中管理跨项目的系统底座（`system/`）、技术栈基线（`profiles/`）与单仓覆盖（`overlays/`），支持多配置库与 `isolated: true` 严格隔离。
- **全程可预览、可撤销、可剥离**：`ahub diff` 零写盘预览，`ahub revert` 一键字节级回滚，`ahub detach` 净身移除托管内容。
- **内置 14 大主流客户端**：`agy`、`claude`、`codex`、`cursor`、`copilot`、`windsurf`、`qoder`、`qoder-cn`、`trae`、`cline`、`roo`、`gemini`、`pi`、`opencode`（支持 `globs` 条件规则自动转译）。

---

## 安装

```bash
# 全局安装（推荐，Node.js >= 20.19）
npm install -g @zythegit/agent-hub

# 或免安装直接运行
npx @zythegit/agent-hub --version
```

---

## 3 分钟快速上手

### 1. 在单个项目中直接使用（零全局配置）

```bash
# 初始化 .agenthub/ 目录
ahub init --targets claude,cursor,agy

# 预览即将写入 AGENTS.md 与客户端配置的差异（不写盘）
ahub diff

# 执行非破坏合并落盘
ahub sync

# 校验配置一致性与上下文体积预算（可直接放进 CI）
ahub doctor --ci
```

### 2. 从现有手写配置或 `.ruler/` / `.rulesync/` 无损接入

```bash
# 扫描项目中的 AGENTS.md、CLAUDE.md、.mcp.json 或竞品配置并原地转为托管块
# 未选中的手写段落与私有服务会原封不动留在托管块外
ahub adopt
```

### 3. 需要跨多项目复用规范时（全局中心库）

```bash
# 初始化全局中心库（默认 ~/.config/agent-hub）
ahub init --global

# 纳管本地项目并绑定技术栈 Profile
ahub project add /path/to/my-app --hub personal --profile ts-cli

# 修改全局规则或 Profile 后，一键预览并同步全部项目
ahub diff --all
ahub sync
```

---

## 常用命令速查

| 命令 | 说明 |
| :--- | :--- |
| `ahub init [--global]` | 在当前项目初始化 `.agenthub/`（加 `--global` 初始化全局中心库） |
| `ahub adopt`（别名 `import`） | 从手写 `AGENTS.md` / `.mcp.json` 或 `.ruler/` / `.rulesync/` 无损收编 |
| `ahub diff [project]` | 内存计算并打印 Unified Diff 变更预览，零磁盘写入 |
| `ahub sync [project]` | 手术刀式合并同步（自动保存改前快照；支持 `--diff` / `--dry-run` / `--system`） |
| `ahub revert [tx-id]` | 从本地事务快照字节级还原上一次 `sync` / `adopt` / `detach`（`--list` 查看历史） |
| `ahub doctor [--ci]` | 漂移校验、块冲突检测、重复提示词检查、上下文预算与隔离审计 |
| `ahub detach [project \| --hub <id>]` | 按 Manifest 精确剥离托管块、托管键/权限与软链，保留全部手写内容 |
| `ahub project {list, add}` | 查看或注册纳管项目到全局中心库 |
| `ahub hub {list, restore}` | 查看全局命名配置库，或在新电脑重建本机映射 |
| `ahub targets [--default \| --json]` | 查看默认启用及全部内置/自定义 AI 客户端列表 |

---

## 多场景配置示例（系统 / 项目 / 个人与隔离工作区）

用大白话分清 4 种配置分别是干嘛的：
- **系统级（`system/`）**：全电脑所有项目通用的“个人习惯”，只装进你的用户主目录（如 `~/.claude/`），不会塞进具体项目里。
- **项目级（`.agenthub/`）**：跟着单个项目的 Git 仓库走，团队同事拉下来就能共用。
- **个人/技术栈库（`hubs/personal/`）**：把同类型项目的规范（比如所有 TS 项目）做成共享模板（`Profile`），改一处批量更新多个项目。
- **隔离工作区与微调补丁（`hubs/work/` & `overlays/`）**：团队规范可设 `isolated: true` 防止和个人配置混在一起；单个项目的本机特殊需求写在 `overlay.yaml` 里，还能开启 `git_exclude: true` 不污染团队 `git status`。

不管哪一层，配置文件里声明“要发什么”都只有这 **6 个通用字段**（全都是可选的，用哪个写哪个）：
- `rules`：给 AI 看的文字规矩（放在同级 `rules/` 目录）
- `skills`：给 AI 装的技能包目录（可写 `personal:xxx` 跨库借用，或 `builtin:agent-hub-workflow` 用官方自带技能）
- `agents`：专职小助手 / Subagent（放在 `agents/` 目录）
- `mcp`：要开启的外部工具名字（具体命令/网址写在 `mcp.yaml` 或 `mcp/<名字>.yaml`）
- `settings`：客户端权限开关（`allow` 直接放行、`ask` 先问你、`deny` 禁止访问）和原生 `hooks`
- `ignore`：不让 AI 读取的文件或目录（如 `secrets/**`、`dist/**`）

> 💡 需要逐字段查看所有可配置项的大白话完整说明？请阅读 [使用指南：配置文件完整说明](./docs/GUIDE.md#二配置文件是什么意思大白话完整说明)。

### 全局中心库目录结构一览

运行 `ahub init --global` 后，默认在 `~/.config/agent-hub` 生成如下结构：

```text
~/.config/agent-hub/
├── system/                                # Layer 0：系统级通用底座（仅同步到用户主目录）
│   ├── config.yaml
│   ├── rules/
│   │   └── 00-core-habits.md
│   └── mcp.yaml
├── hubs/                                  # Layer 2 & 3：命名配置库（可按个人/工作拆分）
│   ├── personal/
│   │   ├── hub.yaml
│   │   ├── profiles/
│   │   │   ├── base/profile.yaml
│   │   │   └── ts-cli/profile.yaml
│   │   ├── skills/
│   │   └── mcp/
│   │       └── github.yaml
│   └── work/
│       ├── hub.yaml                       # 可开启 isolated: true 严格隔离
│       ├── profiles/
│       │   └── backend-service/profile.yaml
│       └── overlays/
│           └── payment-service/
│               ├── overlay.yaml
│               └── overlay.md
├── custom-targets.yaml                    # 可选：派生自定义客户端主目录
└── .local/
    └── machine.yaml                       # 本机私有映射与全局开关（不入 Git）
```

---

### 1. 系统级配置（Layer 0：`system/`）

适合全机所有项目通用的个人习惯、基础安全护栏与无状态工具 MCP。**系统层仅投影到用户主目录（如 `~/.claude/`、`~/.gemini/`），不会重复写进各个项目的 `AGENTS.md`。**

```yaml
# ~/.config/agent-hub/system/config.yaml
version: 1
description: "全机通用 AI 编码习惯与基础护栏"

rules:
  - "00-core-habits.md"

skills:
  - "builtin:agent-hub-workflow"           # 引用随 CLI 内置发布的官方技能

mcp:
  - "context7"                             # 引用同级 system/mcp.yaml 中的定义

settings:
  permissions:
    ask:
      - "Bash(git push*)"
      - "Bash(rm -rf*)"
    deny:
      - "Read(.env*)"
      - "Read(**/*.pem)"
```

```yaml
# ~/.config/agent-hub/system/mcp.yaml
servers:
  context7:
    command: npx
    args: ["-y", "@upstash/context7-mcp"]
    enabled: true
```

---

### 2. 项目级配置（Layer 1：`.agenthub/`）

适合随项目 Git 仓库提交的团队共享规范。任何协作者克隆仓库后执行 `ahub sync` 即可获得一致的 AI 上下文与权限基线。

```yaml
# <project>/.agenthub/config.yaml
version: 1
name: "my-ts-app"
targets:
  - claude
  - cursor
  - agy

rules:
  - "00-architecture.md"                   # 无 globs -> 合并写入 AGENTS.md 托管块
  - "ts-strict.md"                         # 带 globs -> 自动转译为各客户端条件规则

skills:
  - "pr-review"

mcp:
  - "project-docs"

settings:
  permissions:
    allow:
      - "Bash(npm test*)"
      - "Bash(npm run build*)"
    deny:
      - "Read(.env.local)"

ignore:
  - "dist/**"
  - "coverage/**"
```

**条件规则示例（`.agenthub/rules/ts-strict.md`）**：声明 `globs` 后，同步时会自动输出为 `.cursor/rules/*.mdc`、`.claude/rules/*.md` 等客户端原生条件规则格式。

```markdown
---
description: TypeScript 严格模式与校验约定
globs:
  - "src/**/*.ts"
  - "tests/**/*.ts"
---

- 禁止使用 `any`，外部输入统一使用 Schema 校验。
- 错误处理优先返回结构化错误码与可操作提示。
```

**项目级 MCP 示例（`.agenthub/mcp.yaml`）**：密钥与令牌统一保留 `${ENV_VAR}` 占位符，同步产物原样透传，不落盘明文。

```yaml
# <project>/.agenthub/mcp.yaml
servers:
  project-docs:
    transport: http
    url: "https://mcp.example.com/docs"
    headers:
      Authorization: "Bearer ${DOCS_MCP_TOKEN}"
    enabled: true
```

---

### 3. 个人配置库与技术栈 Profile（Layer 2：`hubs/personal/`）

将个人常用的技术栈规范（如 `ts-cli`、`python-uv`）和常用工具 MCP 沉淀为可复用 Profile，一个 Profile 可通过 `extends` 继承基础 Profile，供多个个人项目共享。

```yaml
# ~/.config/agent-hub/hubs/personal/hub.yaml
version: 1
id: personal
description: "个人通用技术栈规范与工具库"
isolated: false                            # 允许被非隔离工作流单向复用
```

```yaml
# ~/.config/agent-hub/hubs/personal/profiles/ts-cli/profile.yaml
version: 1
id: ts-cli
description: "TypeScript CLI 项目基线"
extends:
  - "base"                                 # 继承同 Hub 下的 base Profile

rules:
  - "ts-cli-conventions.md"
skills:
  - "tdd"
  - "code-review"
mcp:
  - "github"
settings:
  permissions:
    allow:
      - "Bash(npx vitest*)"
```

```yaml
# ~/.config/agent-hub/hubs/personal/mcp/github.yaml
servers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}"
    enabled: true
```

---

### 4. 隔离工作区与单项目薄覆盖（Layer 2 & 3：`hubs/work/` & `overlays/`）

当需要严格区分工作区与个人配置时，可在工作 Hub 中开启 `isolated: true` 与敏感词守卫 `forbidden_terms`；单项目特殊需求则放在 `overlays/<project>/overlay.yaml`，并可开启 `git_exclude: true` 将同步产物写入 `.git/info/exclude`，不污染团队仓库。

```yaml
# ~/.config/agent-hub/hubs/work/hub.yaml
version: 1
id: work
description: "工作区专用隔离配置库"
isolated: true                             # 严禁资产流入 system/ 或被其他 Hub 引用
forbidden_terms:
  - "INTERNAL_CORP_TOKEN"
```

```yaml
# ~/.config/agent-hub/hubs/work/overlays/payment-service/overlay.yaml
version: 1
profile: backend-service                   # 主技术栈 Profile
extends:
  - "personal:engineering-workflow"        # 可单向叠加非隔离库（isolated: false）中的正交技能包
targets:
  - claude
  - agy
git_exclude: true                          # 将本机同步出的文件写入 .git/info/exclude
rules:
  - "overlay.md"                           # 仅本机补充的该仓库调试说明
mcp:
  - "local-postgres"
```

---

### 5. 本机状态与自定义客户端变体（`.local/machine.yaml` & `custom-targets.yaml`）

```yaml
# ~/.config/agent-hub/.local/machine.yaml（由 ahub init / project add 自动维护）
version: 1
global_targets:
  - claude
  - codex
  - agy
  - cursor
skill_link_mode: junction                  # junction | copy
projects:
  payment-service:
    hub: work
    path: "/path/to/payment-service"
    profile: backend-service
    targets: [claude, agy]
    git_exclude: true
```

```yaml
# ~/.config/agent-hub/custom-targets.yaml（可选：派生自定义目录位置的客户端变体）
version: 1
targets:
  my-qoder:
    extends: qoder
    home_root: "~/.my-qoder"
    description: "自定义配置根目录的 Qoder 变体"
```

---

## 内置工作流技能（随 CLI 自动升级）

`@zythegit/agent-hub` 随包内置了官方工作流与配置结构技能 `agent-hub-workflow`。在 `system/config.yaml` 或 `.agenthub/config.yaml` 中声明：

```yaml
skills:
  - builtin:agent-hub-workflow
```

升级 `ahub` 后执行 `ahub sync --system`（或 `ahub sync`），即可自动同步到与当前 CLI 一致的最新版技能，无需在配置库中手动维护副本。

**如何用它快速生成个人配置库与技术栈规范？**
- **目前内置仅此 1 个通用工作流技能**（不内置具体语言/框架的技术栈模板包）。
- **基础骨架由 CLI 生成**：运行 `ahub init --global` 初始化中心库骨架，`ahub project add` 自动生成 `overlays/` 模板。
- **具体内容由 AI 按内置模板生成**：启用 `builtin:agent-hub-workflow` 后，直接向 AI 客户端说明你的技术栈与习惯（如“在 `hubs/personal/profiles/ts-cli` 下生成 TS CLI 规范与常用 MCP”），AI 会依据技能内置的结构规范与 YAML 模板自动生成合规配置。

---

## GitHub Actions CI 守卫示例

```yaml
name: AgentHub Config Gate
on: [pull_request, push]

jobs:
  agenthub-doctor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npx --yes @zythegit/agent-hub doctor --ci
```
