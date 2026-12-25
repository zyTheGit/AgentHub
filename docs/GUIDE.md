# AgentHub 使用指南：同步原理与配置文件详解

> 本文面向开发者与终端用户，完整说明 **AgentHub (`ahub`) 是如何同步配置的**、**每个配置文件的含义与写法**，以及日常高频场景的操作步骤。

---

## 一、同步是怎么工作的？

AgentHub 的核心设计原则是**「手术刀式非破坏合并（Surgical Merge）」**：只更新自己托管的那部分内容，绝不覆盖你在项目里手写的说明、自定义环境变量或私有 MCP 服务。

### 1. 两种工作模式

你可以按团队或个人习惯二选一，也可以**同时叠加使用**：

1. **单项目模式（`.agenthub/`）**：配置直接放在当前项目的 `.agenthub/` 目录里，跟随项目 Git 仓库走。团队成员拉下代码就能直接 `ahub sync`，也能在 CI 中跑 `ahub doctor --ci`。
2. **全局中心库模式（Global Home，如 `~/.config/agent-hub`）**：把所有项目共用的习惯、技术栈规范（Profile）、通用 Skills 和单项目微调（Project）集中放在一台电脑的一个扁平中心目录里，一次修改，批量同步到本机几十个项目。

### 2. 分层与合成顺序（如何做到不重复注入？）

当一个项目同时存在多层配置时，AgentHub 按**从通用到具体**的 4 层结构合成：

```text
Layer 0: 全局底座 (config.yaml)      ──▶ 仅写入用户主目录（~/.claude/、~/.qoder/、~/.gemini/ 等）
                                          绝不重复复制进各个项目！

Layer 1: 项目共享 (.agenthub/)       ──┐
Layer 2: 技术栈基线 (profiles/*.yaml) ─┼─▶ 合并去重后，写入当前项目目录
Layer 3: 本机单仓覆盖 (projects/*.yaml)┘   （AGENTS.md 托管块、条件 rules/、MCP、Settings）
```

- **全局层与项目层正交**：全局 `config.yaml` 里的规则和技能只写一次到用户主目录，**不会**被重复复制进项目 `AGENTS.md`，避免浪费 AI 上下文 Token。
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

## 二、配置文件是什么意思？（大白话完整说明）

很多同学第一次看这么多 YAML 文件会有点懵。其实一句话就能分清它们谁是谁：

| 你想解决什么问题？ | 该看 / 该改哪个文件 | 大白话一句话解释 |
| :--- | :--- | :--- |
| **只管当前这一个项目**，想跟同事一起提交到 Git | `.agenthub/config.yaml` | 项目的“AI 说明书”，团队共用 |
| **全电脑所有项目都想生效**的个人习惯（不管哪个仓库） | `config.yaml`（Global Home 根目录） | 装在用户主目录的“个人通用习惯” |
| **一套规范复用给一类项目**（比如所有 TS 项目都用它） | `profiles/<栈>.yaml` | 技术栈“共享模板”，改一处全同步 |
| **某个纳管项目要临时加点私货**（不想污染共享模板） | `projects/<项目>.yaml` | 单个项目的“本机微调补丁” |
| **给 AI 接外部工具/数据源**（GitHub、数据库、文档等） | `mcp.yaml` | 外部工具的“接线表” |
| **记下这台电脑启用了哪些客户端、项目放哪儿** | `.local/machine.yaml` | 本机“通讯录”（自动维护，不入 Git） |
| **用的魔改版客户端，主目录位置和官方不一样** | `custom-targets.yaml` | 3 行配置把内置客户端换个目录 |

---

### 1. 通用 6 大块：几乎所有配置文件里都能写的字段

在 AgentHub 里，不管是全局 `config.yaml`、`.agenthub/config.yaml`、`profiles/<栈>.yaml` 还是 `projects/<项目>.yaml`，里面声明“要发什么东西”的字段**全都长一个样**，学会这 6 个就通吃所有文件：

```yaml
rules:                           # 1. 给 AI 看的文字规矩（放统一 rules/ 目录下，支持子目录与通配符）
  - "core/*"                     #    匹配 rules/core/ 下所有规则文件
  - "ts/strict.md"               #    也可精确指定相对路径
skills:                          # 2. 给 AI 装的技能包目录（放统一 skills/ 目录下）
  - "code-review"                #    本地技能直接写目录名（也支持通配符 "*"）
  - "builtin:agent-hub-workflow" #    用 ahub 自带的官方技能，加 "builtin:"
agents:                          # 3. 专职小助手 / Subagent（放统一 agents/ 目录下，支持通配符）
  - "reviewer.md"
mcp:                             # 4. 要开启的外部工具名（具体参数去 mcp.yaml 找，支持 "*"）
  - "context7"
settings:                        # 5. 客户端自身的权限开关和 Hook
  permissions:
    allow: ["Bash(npm test*)"]   #    放行：AI 可以直接跑，不用每次问你
    ask: ["Bash(git push*)"]     #    询问：AI 想跑前必须先弹窗让你点确认
    deny: ["Read(.env*)"]        #    禁止：死活不准 AI 读或执行
  hooks: {}                      #    原生 Hook 配置（原样合并进支持的客户端设置里）
ignore:                          # 6. 不让 AI 读取的文件或目录（会同步进 .claudeignore 等）
  - "secrets/**"
  - "dist/**"
```

> **大白话提醒**：以上 6 个字段**全部都是可选的**。不需要哪个就别写，或者留空 `[]`，AgentHub 不会报错。

> **按客户端限定 Skill**：`skills` 条目也支持对象写法 `{ path, targets }`，仅分发到 `targets` 列出的客户端（与当前层的 `targets` / `global_targets` 取交集；省略 `targets` 表示全部目标客户端）：
>
> ```yaml
> skills:
>   - "collaboration/daily-report"            # 全部目标客户端
>   - path: "domain/example-skill"
>     targets: [claude]                       # 仅分发到 Claude
>   - path: "domain/*"                    # 通配符批量匹配，匹配到的每个技能都只发给 claude
>     targets: [claude]
> ```
>
> - `path` 与字符串条目使用同一套通配符语义（`*` 单层、`**` 递归、`?` 单字符），匹配结果按相对路径字典序展开，每个技能都继承该条目的 `targets`。
> - `targets` 只做收窄，不会启用当前层未配置的客户端；项目级去重时，只有系统级同源 Skill 覆盖项目全部目标客户端才会被视为已挂载。
> - 适用于全局 `config.yaml`、Profile、项目覆盖与 `.agenthub/config.yaml`。当某客户端不再出现在 `targets` 中时，下次 `ahub sync` 会按 Manifest 自动回收该客户端上的旧链接。
> - 暂不支持单条声明内列举多个显式路径（如 `paths: [a, b]`）；请使用通配符或拆成多条。

---

### 2. 项目内配置：`.agenthub/config.yaml`（单项目团队共享）

放在项目根目录下，适合跟代码一起 `git push`。

```yaml
version: 1                       # 配置格式版本，固定写 1 即可
name: "my-ts-app"                # 可选：给项目起个别名，默认用文件夹名字
targets:                         # 要把配置同步给哪些 AI 客户端（不写则用默认 6 个）
  - claude
  - cursor
  - agy
skill_link_mode: junction        # 可选：Skills 怎么放过去。"junction"（软链接，省空间且实时生效，推荐）或 "copy"（复制一份）
target_overrides:                # 可选：单独给某个客户端改分发方式（比如某个客户端不认软链，就只对它改 copy）
  cursor:
    skill_link_mode: copy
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

---

### 3. 规则文件怎么写触发条件？（`rules/*.md` 的头部标签）

规则就是普通的 Markdown 文件。文件最开头可以用 `---` 包一段标签（Frontmatter），用来告诉 AgentHub **“这条规矩什么时候生效”**：

1. **什么都不写（或写 `activation: always`）**：代表**常驻规矩**，每次都会合并写进项目根目录的 `AGENTS.md`，AI 随时都能看到。
2. **写了 `globs`（路径匹配）**：代表**按文件触发**。只有当 AI 正在看或改符合路径的文件时，才加载这条规矩，省 Token！AgentHub 会自动把它转译成 Cursor 的 `.mdc`、Claude 的 `.claude/rules/*.md`、Copilot 的 `.instructions.md` 等各自要求的格式。
3. **写了 `manual: true`（或 `activation: scoped`）**：代表**按需手动触发**，不常驻塞进 `AGENTS.md`。

```markdown
---
description: TypeScript 编码规范        # 一句话告诉 AI 这条规矩是干嘛的（强烈建议写上）
globs:                                   # 哪些文件生效（支持单个字符串或列表）
  - "src/**/*.ts"
  - "tests/**/*.ts"
# manual: false                          # 可选：设为 true 表示仅按需触发
# activation: scoped                     # 可选："always"（常驻）或 "scoped"（条件/按需）；写了 globs 会自动变成 scoped
---

- 禁止使用 `any`，外部输入统一使用 Zod 校验。
```

---

### 4. MCP 工具接线表：`mcp.yaml`

`config.yaml` / `profiles/*.yaml` / `projects/*.yaml` 里只写工具名字（比如 `mcp: ["context7"]`），具体的启动命令或网址写在中心库或 `.agenthub/` 根目录的 `mcp.yaml` 里。

MCP 服务分两种常见写法：**本地命令行启动（stdio）** 和 **远程网址连接（http / sse）**：

```yaml
servers:
  # 写法 A：本地命令行工具（最常见，如 npx / uvx 启动的本地服务）
  context7:
    command: npx                         # 启动命令
    args: ["-y", "@upstash/context7-mcp"] # 命令参数列表
    cwd: "."                             # 可选：子进程工作目录
    env:                                 # 可选：传给工具的环境变量
      API_KEY: "${CONTEXT7_API_KEY}"     # ⚠️ 密钥必须写 ${环境变量名}，严禁写死明文密码！
    enabled: true                        # 开关：设为 false 可暂时禁用但不删配置

  # 写法 B：远程 HTTP / SSE 服务
  team-docs:
    transport: http                      # 传输类型：stdio | sse | http
    url: "https://mcp.example.com/docs"  # 服务端地址
    headers:                             # 可选：HTTP 请求头（同样支持 ${ENV_VAR} 占位符）
      Authorization: "Bearer ${DOCS_MCP_TOKEN}"
    enabled: true
```

---

### 5. 全局中心库配置文件（运行 `ahub init --global` 生成）

```text
<AGENT_HUB_HOME>/                # 默认 ~/.config/agent-hub（可通过 bootstrap.json 或 -H 指定）
├── config.yaml                  # 全局底座：声明全机默认生效的规则、技能与通用 MCP
├── rules/                       # 统一规则池：支持按子目录分类（如 rules/core/、rules/ts/）
├── skills/                      # 统一技能池：<skill-name>/SKILL.md
├── agents/                      # 统一 Subagent 池：*.md
├── mcp.yaml                     # 统一 MCP 服务注册表
├── profiles/                    # 技术栈共享模板（单文件：profiles/ts-cli.yaml）
├── projects/                    # 单项目微调补丁（单文件：projects/my-app.yaml）
├── custom-targets.yaml          # 可选：派生定制版客户端主目录
└── .local/
    ├── machine.yaml             # 本机私有状态：启用的全局客户端 + 本机项目物理路径映射（不入 Git）
    └── state/                   # 托管指纹、Manifest 与快照
```

下面逐个说明这些文件的字段含义：

#### (1) `config.yaml`（全机通用底座）
管全电脑所有客户端的默认配置（比如 `~/.claude/`、`~/.gemini/`）。支持 `version`（固定 `1`）、`description`（中文备注）、`extends`（可选继承列表）以及通用 6 大块。
- 常见用法：在 `rules` 里写 `"core/*"`，在 `skills` 里写 `builtin:agent-hub-workflow`，升级 `ahub` 后跑一次 `ahub sync --system` 就能自动更新全局底座与自带工作流技能。

#### (2) `profiles/<name>.yaml`（技术栈共享模板）
多个同类项目绑定同一个 Profile 后，改一处就能批量同步全部项目。所有规则和技能均从根目录的 `rules/`、`skills/` 统一引用。
```yaml
version: 1
id: ts-cli                       # 模板 ID（一般和文件名一致）
description: "TypeScript CLI 规范"
extends:                         # 可选：继承其他模板
  - "base"
# 下面接着写通用 6 大块（rules / skills / agents / mcp / settings / ignore）
```

#### (3) `projects/<project>.yaml`（单项目微调补丁）
当某个项目用了共享 Profile，但自己还需要一点专属规则、专属 MCP，或者想换个目标客户端列表时，全写在这里，不用动共享模板。
```yaml
version: 1
name: "payment-service"          # 可选：项目展示名
profile: backend-java            # 必填：主技术栈 Profile
extends:                         # 可选：在主 Profile 基础上再叠加其他共享模板
  - "engineering-workflow"
targets: [claude, agy]           # 可选：覆盖该项目的目标客户端列表
git_exclude: true                # 可选：设为 true 时，把本机同步出的文件自动写进 .git/info/exclude，不弄脏 git status
inline_rules: |                  # 可选：少量单项目备注可直接内联，无需单独在 rules/ 建文件
  - 本机调试端口使用 8081。
# 下面可继续写通用 6 大块（rules / skills / agents / mcp / settings / ignore）
```
> **合并顺序大白话（谁覆盖谁？）**：
> `.agenthub/`（项目自带） → 主 `profile`（及其继承链） → `projects/<project>.yaml` 中的 `extends` → 本项目的规则/覆盖项。
> 越靠后的优先级越高：同名的技能、Agent、MCP、Hook 以后者为准；规则按层追加；权限（`permissions`）和忽略（`ignore`）会自动去重合并。

#### (4) `.local/machine.yaml`（本机私有小本本，严禁提交到 Git）
由 `ahub init --global` 和 `ahub project add` 自动生成维护，记录**当前这台电脑**的物理路径和偏好。换新电脑时只需克隆配置库仓库，跑一次 `ahub restore` 就能重建本机映射。
```yaml
version: 1
global_targets: [claude, codex, agy]       # 全局 config.yaml 要同步给哪些客户端
skill_link_mode: junction                  # 本机默认技能分发方式：junction（软链）或 copy（拷贝）
projects:                                  # 本机纳管的所有项目清单
  my-app:
    path: "/path/to/my-app"                # 项目在这台电脑上的真实路径
    profile: ts-cli                        # 绑定的 Profile
    targets: [claude, cursor, agy]         # 该项目要同步的客户端
    git_exclude: true                      # 是否写入 .git/info/exclude
    skill_link_mode: junction              # 可选：单独覆盖本项目的技能分发方式
    target_overrides:                      # 可选：单独覆盖某客户端（如 cursor: { skill_link_mode: copy }）
      cursor:
        skill_link_mode: copy
```

#### (5) `custom-targets.yaml`（可选：自定义客户端目录变体）
如果你用的是某个内置客户端的定制版/内部版（功能一样，只是配置目录名字不同），用 3 行配置就能派生出来：
```yaml
version: 1
targets:
  my-qoder:
    extends: qoder                         # 基于哪个内置客户端派生
    home_root: "~/.my-qoder"               # 它的用户主目录配置放在哪
    description: "团队定制版 Qoder"         # 可选说明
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
# 1. 初始化全局中心库（或在新电脑 clone 仓库后执行 ahub restore）
ahub init --global

# 2. 将本地项目注册到指定技术栈 Profile
ahub project add D:/projects/my-app --profile ts-cli

# 3. 修改全局规则或 Profile 后，一键预览并全量同步
ahub diff --all
ahub sync
ahub doctor

# 4. 不再托管某个项目
ahub detach my-app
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
