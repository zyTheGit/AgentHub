# 07 — 系统级与项目级双层配置最佳实践与权威示例

本文档配套 [06-SYSTEM-AND-PROJECT-SCOPE-PRD.md](./06-SYSTEM-AND-PROJECT-SCOPE-PRD.md)，提供可直接复制落地的双层 SoT 目录结构、配置文件、客户端投影产物对照以及端到端 CLI 命令流。所有示例均与 `ahub` 现行 Schema、投影引擎及校验门禁严格一致。

> **安全红线**：以下全部示例严格遵循「零明文密钥、零内网 IP、零个人本机绝对路径」原则；任何环境变量与敏感凭据统一使用 `${ENV_VAR}` 占位符。

---

## 1. 完整双层 SoT 目录树示例

```text
<AGENT_HUB_HOME>/
├── custom-targets.yaml                   # 免编译扩展新客户端或变体（如 qoder-cn / cursor）
├── .local/                               # 仅本机生效（绝不入 Git）
│   ├── machine.local.yaml                # 本机路径映射、global targets 与 skill_link_mode
│   ├── pending/                          # learn distill 待审经验卡
│   └── state/
│       ├── fingerprints/                 # __global__.json 与 <project>.json SHA-256 指纹
│       ├── manifests/                    # __global__.json 与 <project>.json 精确托管清单
│       └── harvested/                    # 会话采集增量游标与脱敏记录
├── personal/                             # 个人私有 Git 仓（可单库独立还原）
│   ├── hub.yaml
│   ├── global/                           # Layer 0：System Scope（仅允许 personal 域）
│   │   ├── profile.yaml                  # 显式声明系统级 rules / skills / agents
│   │   ├── mcp.yaml                      # 系统级通用 MCP 唯一数据源
│   │   └── rules/
│   │       ├── 00-core-habits.md
│   │       └── 15-coding-and-debugging.md
│   ├── profiles/                         # Layer 1：个人技术栈 Profile（Project Scope）
│   │   ├── personal-base/
│   │   │   ├── profile.yaml              # 单文件 ≤500 行等仅适用个人仓的工程基线
│   │   │   └── rules/10-personal-engineering.md
│   │   └── personal-dev/
│   │       ├── profile.yaml
│   │       └── rules/{python-uv.md,ts-node-biome.md}
│   ├── skills/                           # 系统级通用 Skills（由 global/profile.yaml 显式挂接）
│   │   ├── agent-hub-workflow/SKILL.md
│   │   ├── code-review/SKILL.md
│   │   ├── daily-report/SKILL.md
│   │   └── module-splitter/SKILL.md
│   ├── mcp/                              # 可选：按需在项目显式引用的非全局个人 MCP
│   └── overlays/<project>/               # Layer 2：单项目薄覆盖（overlay.yaml + overlay.md）
└── company/                              # 公司内网 Git 仓（严格隔离，绝不流入系统级）
    ├── hub.yaml
    ├── profiles/
    │   ├── company-api-service/{profile.yaml,rules/*.md}
    │   ├── company-ui-lib/{profile.yaml,rules/*.md}
    │   └── company-web-app/{profile.yaml,rules/*.md}
    ├── skills/                           # 公司专属 Skills（仅项目级挂载）
    │   ├── acme-web-dev/SKILL.md
    │   └── acme-ui-docs/SKILL.md
    ├── agents/                           # 公司专属角色（仅项目级挂载）
    │   └── company-web-reviewer.md
    ├── mcp/                              # 业务/内网型 MCP（仅经 Profile/Overlay 授权单仓）
    │   └── postgres-acme-order.yaml
    └── overlays/<project>/{overlay.yaml,overlay.md}
```

---

## 2. 系统级配置最佳实践（Layer 0）

### 2.1 `personal/global/profile.yaml`

显式声明跨项目与未纳管目录生效的个人规则与通用技能；废除对 `personal/skills/*` 的全量盲扫，`agents` 为空数组时不建目录。

```yaml
id: global
description: "机器级中立通用层（跨项目与未纳管目录生效的个人核心习惯与通用技能）"
rules:
  - "00-core-habits"
  - "15-coding-and-debugging"
skills:
  - daily-report
  - code-review
  - module-splitter
  - agent-hub-workflow
agents: []
```

### 2.2 `personal/global/mcp.yaml`

系统级 MCP 唯一数据源，仅允许无内网依赖、无单仓副作用的个人通用工具；敏感凭据一律使用 `${ENV_VAR}`。

```yaml
# 无全局 MCP 时保持 servers: {} 即可
servers:
  context7:
    command: npx
    args:
      - "-y"
      - "@upstash/context7-mcp"
    enabled: true
  github:
    command: npx
    args:
      - "-y"
      - "@modelcontextprotocol/server-github"
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_PERSONAL_ACCESS_TOKEN}"
    enabled: true
```

---

## 3. 项目级 Profile、条件规则与 Overlay 最佳实践

### 3.1 项目 Profile（已移除系统级个人 Skills）

```yaml
# personal/profiles/personal-dev/profile.yaml
id: personal-dev
description: "个人通用开发 Profile（Python uv / TypeScript ESM Biome）"
extends:
  - "personal:personal-base"
rules:
  - "python-uv"
  - "ts-node-biome"
```

```yaml
# company/profiles/company-web-app/profile.yaml
id: company-web-app
description: "公司前端 Web 应用 Profile（React + Next.js）"
extends:
  - "personal:global"       # 向下兼容保留；解析时仅记入 inheritedSystem，不重复并入项目 AGENTS.md
rules:
  - "01-routing-contract"
  - "02-ui-and-theming"
skills:
  - acme-ui-docs
  - acme-web-dev
agents:
  - company-web-reviewer
```

### 3.2 条件触发规则（Scoped Rule Frontmatter）

默认无 frontmatter 或 `activation: always` 的规则仅合并进 `<project>/AGENTS.md` 单槽位；声明 `activation: scoped`（或提供非空 `globs` / `manual: true`）时才按文件投影至 `.agents/rules/`、`.qoder/rules/`、`.claude/rules/`。

```markdown
---
activation: scoped
globs:
  - "db/migrations/**/*.sql"
  - "internal/repository/**/*.sql"
description: "SQL 迁移脚本编写约束"
---

# SQL 迁移条件规则

- 严禁直接拼接未参数化的用户输入；所有动态查询参数必须使用预编译占位符。
```

### 3.3 `overlay.yaml`（含 `extra_skills` / `extra_mcp`）与业务 MCP 声明

```yaml
# company/overlays/order-service/overlay.yaml
name: order-service
hub: company
profile: company-api-service
extra_skills:
  - acme-docs-sync
extra_mcp:
  - postgres-acme-order
git_exclude: true
```

```yaml
# company/mcp/postgres-acme-order.yaml
servers:
  postgres-acme-order:
    command: npx
    args:
      - "-y"
      - "@modelcontextprotocol/server-postgres"
    cwd: "./tools/mcp-bridge"
    env:
      NODE_ENV: "${NODE_ENV}"                       # 同名透传：AGY Plugin 自动剥离由子进程继承
      PG_HOST: "${ORDER_DB_HOST}"                   # 非同名映射：AGY Plugin 转为 variables
      PG_PASSWORD: "${ORDER_DB_PASSWORD}"           # 命中敏感词：自动标记 sensitive: true
      PG_READONLY: "true"
    enabled: true
  order-docs-http:
    url: "https://docs.internal.example/mcp"
    transport: http
    headers:
      Authorization: "Bearer ${ORDER_API_TOKEN}"    # HTTP Header 占位符同步抽取为 variables
    enabled: true
```

---

## 4. `custom-targets.yaml` 扩展 `qoder-cn` 与自定义客户端

支持通过 `extends` 继承内置客户端并通过 `home_root` 一行重定向用户主目录；同时支持 `system` / `project` v2 双层覆写，且 100% 向下兼容 v1 扁平字段。

```yaml
targets:
  # 推荐：继承内置 qoder，仅覆写用户主目录以适配 Qoder CN 变体
  qoder-cn:
    description: "Qoder CN IDE / CLI"
    extends: qoder
    home_root: "~/.qoder-cn"

  # 完整自定义客户端示例（v2 system / project 双层配置）
  cursor:
    description: "Cursor IDE"
    home_root: "~/.cursor"
    system:
      skills_dir: "~/.cursor/skills"
      mcp:
        path: "~/.cursor/mcp.json"
        format: "json_mcp_servers"
        root_key: "mcpServers"
    project:
      rules:
        single_file: ".cursorrules"
        dir: ".cursor/rules"
        ext: ".mdc"
      skills_dir: ".cursor/skills"
      mcp:
        path: ".cursor/mcp.json"
        local_path: ".cursor/mcp.local.json"
        format: "json_mcp_servers"
```

在 `.local/machine.local.yaml` 的 `targets.global` 与项目 `targets` 中加入 `qoder-cn` 后，`ahub sync` 即可自动投影至 `~/.qoder-cn/{AGENTS.md,skills/,agents/,settings.json}` 及项目侧路径。

---

## 5. 客户端投影产物精确对比

### 5.1 `agy` 系统级独占 Plugin（`~/.gemini/config/plugins/agenthub-global/`）

- 规则采用独占插件目录 `overwrite` 策略（不写 `~/.gemini/GEMINI.md`，亦无托管块注释噪声）；
- Skills 仅软链至 `~/.gemini/config/skills/<skill>/`（不再冗余双链 `~/.agents/skills/`）；
- 系统级 MCP 仅通过托管键合并进 `~/.gemini/config/mcp_config.json`（绝不写入任何项目/公司 MCP）。

```json
// ~/.gemini/config/plugins/agenthub-global/plugin.json
{
  "name": "agenthub-global",
  "description": "AgentHub Layer 0 System Rules (managed by ahub)"
}
```

```markdown
<!-- ~/.gemini/config/plugins/agenthub-global/rules/AGENTS.md -->
# AgentHub System Rules (Layer 0)

- Hub: `personal`
- Scope: `system`
- Skills: `daily-report`, `code-review`, `module-splitter`, `agent-hub-workflow`

## [global] 00-core-habits.md (personal:global)
...
```

### 5.2 `agy` 项目级 Workspace Plugin MCP（方案 A 对比）

项目 MCP 隔离在 `<project>/.agents/plugins/agenthub-proj-<slug>-<hash6>/`（`<hash6>` 为 `sha256("${hub}:${projectName}")` 前 6 位，如 `company:order-service` → `b1f244`，跨机与重跑 `sync` 均保持稳定）。对照 3.3 节 `postgres-acme-order.yaml` 的实际投影结果：

- `type` 键自动剥离；`sse` 传输自动拦截告警跳过；相对 `cwd` 自动解析为项目绝对路径；
- **同名透传** `NODE_ENV: "${NODE_ENV}"` 自动从 `env` 剥离，由子进程直接继承宿主环境；
- **非同名引用与 HTTP Header** 保留 `${VAR}` 占位符并抽取去重生成 `variables`（零明文落盘）。

```json
// <project>/.agents/plugins/agenthub-proj-order-service-b1f244/plugin.json
{
  "name": "agenthub-proj-order-service-b1f244",
  "description": "AgentHub Project MCP Plugin (order-service)"
}
```

```json
// <project>/.agents/plugins/agenthub-proj-order-service-b1f244/mcp_config.json
{
  "mcpServers": {
    "postgres-acme-order": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres"],
      "cwd": "/workspace/order-service/tools/mcp-bridge",
      "env": {
        "PG_HOST": "${ORDER_DB_HOST}",
        "PG_PASSWORD": "${ORDER_DB_PASSWORD}",
        "PG_READONLY": "true"
      }
    },
    "order-docs-http": {
      "url": "https://docs.internal.example/mcp",
      "headers": {
        "Authorization": "Bearer ${ORDER_API_TOKEN}"
      }
    }
  },
  "variables": [
    {
      "name": "ORDER_API_TOKEN",
      "description": "MCP server \"order-docs-http\" variable for header:Authorization",
      "sensitive": true
    },
    {
      "name": "ORDER_DB_HOST",
      "description": "MCP server \"postgres-acme-order\" variable for PG_HOST",
      "sensitive": false
    },
    {
      "name": "ORDER_DB_PASSWORD",
      "description": "MCP server \"postgres-acme-order\" variable for PG_PASSWORD",
      "sensitive": true
    }
  ]
}
```

### 5.3 `qoder` 系统级与项目级产物对比

| 作用域 | 规则落点 | MCP 落点与合并策略 |
| :--- | :--- | :--- |
| **系统级** | `~/.qoder/AGENTS.md`（`<!-- BEGIN AGENTHUB -->` 托管块，保留块外手写内容） | `~/.qoder/settings.json`（仅增删顶层 `mcpServers` 托管键，绝不覆盖用户其他设置） |
| **项目级** | Always-On 仅写 `<project>/AGENTS.md`；`.qoder/rules/` 仅存 `scoped` 规则 | `git_exclude: true` → `<project>/.qoder/settings.local.json`<br>`git_exclude: false` → `<project>/.mcp.json`（与 `claude` 自动去重合并） |

```json
// ~/.qoder/settings.json（宿主共享文件：非托管字段完好保留）
{
  "theme": "dark",
  "mcpServers": {
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"]
    }
  }
}
```

```json
// <project>/.qoder/settings.local.json（git_exclude: true 私有项目落点，自动纳入 .git/info/exclude）
{
  "mcpServers": {
    "postgres-acme-order": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres"],
      "cwd": "./tools/mcp-bridge",
      "env": {
        "NODE_ENV": "${NODE_ENV}",
        "PG_HOST": "${ORDER_DB_HOST}",
        "PG_PASSWORD": "${ORDER_DB_PASSWORD}",
        "PG_READONLY": "true"
      }
    },
    "order-docs-http": {
      "type": "http",
      "url": "https://docs.internal.example/mcp",
      "headers": {
        "Authorization": "Bearer ${ORDER_API_TOKEN}"
      }
    }
  }
}
```

---

## 6. 端到端最佳实践命令流

### 6.1 旧仓首次升级双层架构（安全清理历史残留）

```bash
# 1. 先 Dry-Run 预览每一项待清理的历史托管残留及特征命中依据（绝不误删非托管技能）
ahub sync --prune-legacy --dry-run

# 2. 确认清单无误后执行迁移与双层同步（建立精确 Manifest，消除重复注入与错放 MCP）
ahub sync --prune-legacy

# 3. 执行全量健康体检（校验零重复注入、零跨域泄漏、字节 < 24KB 与预算安全）
ahub doctor --all
```

### 6.2 日常同步高频命令

```bash
# 默认：先同步系统级（Layer 0），再批量同步全部项目（等同 ahub sync --all）
ahub sync

# 仅同步系统级（修改 00-core-habits / 通用 Skill / global/mcp.yaml 后秒级生效）
ahub sync --system          # 兼容别名：ahub sync -g / ahub sync --global-only

# 仅批量同步所有项目，不触碰用户主目录
ahub sync --projects-only

# 仅同步指定单个项目（若检测到系统级漂移，末尾自动提示运行 ahub sync --system）
ahub sync order-service
```

### 6.3 新机纯个人单库极速还原

```bash
# 仅克隆 personal 仓即可还原，无需挂载 company/ 目录
git clone <YOUR_PERSONAL_HUB_REPO> <AGENT_HUB_HOME>/personal

# 自动重建 machine.local.yaml、串联 ahub sync --system，并汇总缺失的 ${ENV_VAR} 清单
ahub hub restore --home <AGENT_HUB_HOME>

# 若仅想重建本机映射而不立即同步系统级，追加 --no-sync
ahub hub restore --home <AGENT_HUB_HOME> --no-sync
```

### 6.4 一键卸载公司域（零残留闭环）

```bash
# 1. 先 Dry-Run 预览将被清理的全部公司项目投影、本地状态、待审经验卡与 AGY Plugin 清单
ahub hub detach company --dry-run

# 2. 确认无误后执行：自动清理公司项目投影、.git/info/exclude、machine 注册、state/pending 数据，
#    并自动运行系统级跨域复检（确认用户主目录 company 资产归零），同时保留 company SoT 目录供备份
ahub hub detach company

# 3. 按终端输出提醒，在 AGY 插件界面清除公司项目 Workspace Plugin 曾填写的 variables 授权状态
# 4. 校验剩余个人项目全部健康
ahub doctor --all && ahub sync
```

---

## 7. 多项目共享配置实战机制（从 Hub 到 Projects）

### 7.1 运转机制与数据流向

AgentHub 采用「**公共规范总库 + 本机花名册 + 自动投影**」模型，实现同一技术栈规范在多个仓库间零重复维护：

```mermaid
sequenceDiagram
    autonumber
    actor Dev as 开发者
    participant Machine as machine.local.yaml (本机花名册)
    participant Hub as Hub (规范总库 profile.yaml)
    participant ProjA as 项目 A (如 shop-web)
    participant ProjB as 项目 B (如 admin-web)

    Dev->>Machine: 声明多个项目绑定同一 Profile (如 company-web-app)
    Dev->>Hub: (可选) 修改或升级公共技术栈规则
    Dev->>ProjA: 执行 ahub sync (或 ahub sync --projects-only)
    Note over Machine,Hub: 1. 读取本机映射，定位各项目物理路径与绑定的 Profile
    Note over Hub,ProjA: 2. 将全局与 Profile 规则解析为标准 Markdown 内容
    Note over ProjA,ProjB: 3. 分别写入各项目 AGENTS.md 托管块并更新 exclude 规则
    ProjA-->>Dev: 两项目同时生效，且绝不改动项目自定义的手写代码
```

### 7.2 本机多项目绑定示例 (`.local/machine.local.yaml`)

多个项目可通过绑定相同 `profile` 实现规则共用；项目本地私有事实（端口、服务名）由单项目 `overlay.md` 承载：

```yaml
version: 1
projects:
  # 共享前端技术栈规范
  shop-web:
    hub: company
    path: C:/zy/work/shop-web
    profile: company-web-app
    targets: [agy, qoder, claude]
    git_exclude: true

  admin-web:
    hub: company
    path: C:/zy/work/admin-web
    profile: company-web-app
    targets: [agy, qoder, claude]
    git_exclude: true

  # 共享后端 API 技术栈规范
  order-service:
    hub: company
    path: C:/zy/work/order-service
    profile: company-api-service
    targets: [agy, qoder, codex]
    git_exclude: true
```

### 7.3 投影与托管块安全保证
执行 `ahub sync` 时，AgentHub 仅更新目标项目 `AGENTS.md` 中 `<!-- BEGIN AGENTHUB -->` 与 `<!-- END AGENTHUB -->` 之间的托管内容，并在 `.local/state/fingerprints/` 记录 SHA-256 校验和。若用户在项目中有专属说明，直接写在标记外部即可，AgentHub 绝不覆盖或删除。

