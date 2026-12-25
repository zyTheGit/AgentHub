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
  - **单项目模式（`.agenthub/`）**：随项目 Git 提交，零全局依赖，支持 CI 校验（`ahub doctor --ci`）。
  - **扁平中心库模式（Global Home）**：统一资产池（`config.yaml` + `rules/`、`skills/`、`agents/`、`mcp.yaml`）+ 单文件技术栈模板（`profiles/<id>.yaml`）+ 单文件项目补丁（`projects/<name>.yaml`），全局底座仅投影到用户主目录，与项目层严格正交去重。
- **统一通配符解析**：`rules`/`skills`/`agents`/`mcp` 均支持 `*` / `dir/*` / `dir/**` 与精确名称；零命中引用由 `ahub doctor` 以 `ASSET_REF_NO_MATCH` 告警，便于发现拼写错误。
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

### 3. 需要跨多项目复用规范时（扁平中心库）

```bash
# 初始化全局中心库（默认 ~/.config/agent-hub）
ahub init --global

# 纳管本地项目并绑定单文件技术栈模板
ahub project add /path/to/my-app --profile ts-cli

# 修改全局规则或 Profile 后，一键预览并同步全部项目
ahub diff --all
ahub sync
```

换机时可用 `ahub restore` 从 `projects/*.yaml` 重建本机 `.local/machine.yaml`，并提示缺失的 `${ENV_VAR}`。

---

## 常用命令速查

| 命令 | 说明 |
| :--- | :--- |
| `ahub init [--global]` | 在当前项目初始化 `.agenthub/`（加 `--global` 初始化扁平全局中心库） |
| `ahub adopt`（别名 `import`） | 从手写 `AGENTS.md` / `.mcp.json` 或 `.ruler/` / `.rulesync/` 无损收编 |
| `ahub diff [project]` | 内存计算并打印 Unified Diff 变更预览，零磁盘写入 |
| `ahub sync [project]` | 手术刀式合并同步（自动保存改前快照；支持 `--diff` / `--dry-run` / `--system`） |
| `ahub revert [tx-id]` | 从本地事务快照字节级还原上一次 `sync` / `adopt` / `detach`（`--list` 查看历史） |
| `ahub doctor [--ci]` | 漂移校验、块冲突检测、3-gram 重复提示词、上下文预算与安全审计；`--ci` 在无 `.agenthub/` 的仓库执行通用轻量审计 |
| `ahub detach [project \| --local]` | 按 Manifest 精确剥离托管块、托管键/权限与软链，保留全部手写内容 |
| `ahub restore` | 从中心库 `projects/*.yaml` 重建本机 `.local/machine.yaml` |
| `ahub project {list, add}` | 查看或注册纳管项目到全局中心库 |
| `ahub targets [--default \| --json]` | 查看默认启用及全部内置/自定义 AI 客户端列表 |

---

## 多场景配置示例（全局底座 / 项目 / 技术栈模板 / 单仓补丁）

扁平中心库采用 4 层合成，越靠后优先级越高：

1. **Layer 0 全局底座（`<home>/config.yaml`）**：全机所有项目通用的习惯与安全护栏，**仅投影用户主目录**，绝不进入项目 `AGENTS.md`。
2. **Layer 1 项目内基线（`<project>/.agenthub/`）**：跟项目 Git 仓库走，协作者克隆后即可共用。
3. **Layer 2 技术栈模板（`<home>/profiles/<id>.yaml`）**：按能力/技术栈拆分的单文件模板，可用 `extends` 继承基础模板。
4. **Layer 3 单仓补丁（`<home>/projects/<name>.yaml`）**：单个项目的本机特殊需求，可用 `inline_rules` 写少量补充规则，并可开启 `git_exclude: true` 不污染 Git 状态。

不管哪一层，配置文件里声明“要发什么”都只有这 **6 个通用字段**（全都是可选的，用哪个写哪个）：

- `rules`：给 AI 看的文字规矩（放在同级 `rules/` 目录）
- `skills`：技能包目录名（可使用通配符，或 `builtin:agent-hub-workflow` 引用内置技能）；也可写成 `{ path, targets }` 仅分发给指定客户端
- `agents`：专职小助手 / Subagent（放在 `agents/` 目录）
- `mcp`：要开启的外部工具名字（具体命令/网址写在根 `mcp.yaml`）
- `settings`：客户端权限开关（`allow` 直接放行、`ask` 先问你、`deny` 禁止访问）和原生 `hooks`
- `ignore`：不让 AI 读取的文件或目录（如 `secrets/**`、`dist/**`）

> 💡 需要逐字段查看所有可配置项的大白话完整说明？请阅读 [使用指南：配置文件完整说明](./docs/GUIDE.md#二配置文件是什么意思大白话完整说明)。

### 全局中心库目录结构一览

运行 `ahub init --global` 后，默认在 `~/.config/agent-hub` 生成如下结构：

```text
~/.config/agent-hub/
├── config.yaml                  # Layer 0：全局底座（BundleSpec + version/description/extends）
├── rules/                       # 统一规则池，可含子目录 core/、ts/ ...
│   └── 00-core-habits.md
├── skills/<name>/SKILL.md       # 统一技能池
├── agents/*.md                  # 统一 Subagent 池
├── mcp.yaml                     # 统一 MCP 注册表
├── profiles/<id>.yaml           # 单文件技术栈模板
├── projects/<name>.yaml         # 单文件项目补丁
├── custom-targets.yaml          # 可选：派生自定义客户端主目录
└── .local/
    ├── machine.yaml             # 本机私有映射与全局开关（不入 Git）
    └── state/                   # manifests / snapshots / fingerprints / sync.lock
```

---

### 1. 全局底座（Layer 0：`<home>/config.yaml`）

适合全机所有项目通用的习惯、基础安全护栏与无状态工具 MCP。**全局层仅投影到用户主目录（如 `~/.claude/`、`~/.gemini/`），不会重复写进各个项目的 `AGENTS.md`。**

```yaml
# ~/.config/agent-hub/config.yaml
version: 1
description: "全机通用 AI 编码习惯与基础护栏"
rules:
  - "core/*"                             # 通配符：解析 rules/core/ 下所有 .md
skills:
  - "builtin:agent-hub-workflow"         # 引用随 CLI 内置发布的官方技能
  - path: "domain/*"                 # 通配符批量匹配，仅分发到 claude
    targets: [claude]
agents: []
mcp:
  - "context7"                           # 引用根目录 mcp.yaml 中的定义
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
# ~/.config/agent-hub/mcp.yaml
servers:
  context7:
    command: npx
    args: ["-y", "@upstash/context7-mcp"]
    enabled: true
```

> 零命中的通配符或拼写错误的引用不会阻断同步，但 `ahub doctor` 会给出 `ASSET_REF_NO_MATCH` 警告。

> 按客户端限定 Skill：`skills` 支持对象写法 `{ path, targets }`，只分发给 `targets` 列出的客户端（与当前层的 `targets` / `global_targets` 取交集；省略 `targets` 表示全部目标）。`path` 同样支持 `*` / `dir/*` / `dir/**` 通配符批量声明；收窄 `targets` 后下次 `ahub sync` 会按 Manifest 自动回收非目标客户端上的旧链接。

---

### 2. 项目内基线（Layer 1：`.agenthub/`）

适合随项目 Git 仓库提交的共享规范。任何协作者克隆仓库后执行 `ahub sync` 即可获得一致的 AI 上下文与权限基线。

```yaml
# <project>/.agenthub/config.yaml
version: 1
name: "my-ts-app"
targets:
  - claude
  - cursor
  - agy
rules:
  - "00-architecture.md"                 # 无 globs -> 合并写入 AGENTS.md 托管块
  - "ts-strict.md"                       # 带 globs -> 自动转译为各客户端条件规则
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

### 3. 技术栈模板（Layer 2：`profiles/<id>.yaml`）

将常用的技术栈规范（如 `ts-cli`、`python-uv`）与常用工具 MCP 沉淀为可复用的单文件模板；模板可通过 `extends` 继承基础模板，供多个项目共享。

```yaml
# ~/.config/agent-hub/profiles/ts-cli.yaml
version: 1
id: ts-cli
description: "TypeScript CLI 项目基线"
extends:
  - base                                 # 继承 profiles/base.yaml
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
# ~/.config/agent-hub/mcp.yaml（统一注册表）
servers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}"
    enabled: true
```

---

### 4. 单仓补丁（Layer 3：`projects/<name>.yaml`）

单个项目的本机特殊需求写在 `projects/<name>.yaml`；可指定主 Profile、`extends` 叠加其他模板、`inline_rules` 写少量补充规则，并用 `git_exclude: true` 把本机投影路径写入 `.git/info/exclude`，不污染仓库状态。

```yaml
# ~/.config/agent-hub/projects/payment-service.yaml
version: 1
name: payment-service
profile: ts-cli
extends:
  - engineering-workflow
targets:
  - claude
  - agy
git_exclude: true
rules:
  - "local-debug.md"                     # 仅本机补充的该仓库调试说明
inline_rules: |
  ## 本机补充
  - 调试端口见本地 .env。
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
skill_link_mode: junction                # junction | copy
projects:
  payment-service:
    path: "/path/to/payment-service"
    profile: ts-cli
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

`@zythegit/agent-hub` 随包内置了官方工作流与配置结构技能 `agent-hub-workflow`。在 `<home>/config.yaml`、`.agenthub/config.yaml` 或任意 Profile/Project 配置中声明：

```yaml
skills:
  - builtin:agent-hub-workflow
```

升级 `ahub` 后执行 `ahub sync --system`（或 `ahub sync`），即可自动同步到与当前 CLI 一致的最新版技能，无需手动维护副本。

**如何用它快速生成技术栈模板与项目补丁？**
- **目前内置仅此 1 个通用工作流技能**（不内置具体语言/框架的技术栈模板包）。
- **基础骨架由 CLI 生成**：运行 `ahub init --global` 初始化中心库骨架，`ahub project add` 自动生成 `projects/<name>.yaml` 模板。
- **具体内容由 AI 按内置模板生成**：启用 `builtin:agent-hub-workflow` 后，直接向 AI 客户端说明你的技术栈与习惯（如“在 `profiles/ts-cli.yaml` 下生成 TS CLI 规范与常用 MCP”），AI 会依据技能内置的结构规范与 YAML 模板自动生成合规配置。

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

仓库含 `.agenthub/` 时，`doctor --ci` 校验托管块/清单漂移、预算、脚本引用与敏感文件；不含 `.agenthub/` 时进入轻量审计模式，仍会检出明文凭据、内网地址、文档中失效的 npm 脚本引用与托管标记损坏。
