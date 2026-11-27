# AgentHub 中心库目录规范与约束

定义 `<AGENT_HUB_HOME>` 的标准目录布局、各层文件格式契约与隔离/预算红线。CLI 日常同步命令见上级 `SKILL.md`，完整配置模板见 [templates.md](templates.md)。

## 1. 标准目录布局

```text
<AGENT_HUB_HOME>/
├── system/                      # Layer 0：机器级中立底座（仅写入用户主目录）
│   ├── config.yaml              # 声明 rules、skills（支持 builtin:<name> 或 <hub>:<name>）、agents、mcp
│   ├── rules/*.md               # 全局核心习惯（如 00-core-habits.md）
│   ├── skills/ & agents/        # 系统级本地资产（可选）
│   └── mcp.yaml                 # 系统级无状态通用 MCP 注册表
├── hubs/<hub-id>/               # 命名配置库（id 匹配 ^[a-z0-9][a-z0-9-_]*$）
│   ├── hub.yaml                 # Hub 元信息（id、isolated、可选 forbidden_terms）
│   ├── profiles/<profile-id>/   # Layer 2：正交技术栈/能力积木（profile.yaml + rules/*.md）
│   ├── overlays/<project>/      # Layer 3：单仓薄覆盖层（overlay.yaml + overlay.md + 可选 rules/）
│   ├── skills/<skill-name>/     # Skill 目录（含 SKILL.md，可选 references/、scripts/）
│   ├── agents/<agent>.md        # Subagent 角色定义
│   └── mcp/<name>.yaml          # MCP 注册表（servers.<name>）
├── custom-targets.yaml          # 可选：派生自定义 AI 客户端适配
└── .local/                      # 本机运行态（machine.yaml + state/，禁止入 Git）
```

单项目无全局依赖模式可在项目根目录维护 `.agenthub/`（含 `config.yaml`、`rules/`、`skills/`、`agents/`、`mcp/`），并同样支持通过 `builtin:<name>` 引用随 CLI 发布的内置技能。

## 2. 生成与恢复方式

- **从零初始化**：`ahub init --global` 生成 `system/`、`hubs/default/` 与 `.local/machine.yaml`；若需多域分离，在 `hubs/` 下新增命名 Hub 目录并配置 `hub.yaml`。
- **新机恢复**：克隆配置库后执行 `ahub hub restore -H <path>`，自动发现全部 Hub 与 `overlays/` 重建 `.local/machine.yaml` 并同步系统级。
- **纳管项目**：`ahub project add <项目路径> --hub <id> --profile <profile-id>` 自动在目标 Hub 下生成 `overlays/<project>/`。

## 3. 文件格式规范（契约摘要）

- **同构资产字段（`BundleSpec`）**：`system/config.yaml`、`.agenthub/config.yaml`、`profile.yaml`、`overlay.yaml` 共享 `rules`、`skills`、`agents`、`mcp`、`settings`、`ignore` 六类声明字段；跨库引用使用 `<hub-id>:<name>`，随 CLI 内置技能使用 `builtin:<name>`。
- **Profile 正交积木（`profiles/<id>/profile.yaml`）**：必填 `version: 1`、`id`、`description`；按单一能力/技术栈拆分，通过 `extends` 组合，避免把单项目事实硬绑进通用技术栈。
- **Overlay 单仓覆盖（`overlays/<project>/`）**：`overlay.yaml` 声明主 `profile` 与可选 `extends`（按序叠加并自动菱形去重）；`overlay.md` 仅记录项目特有事实（模块边界、端口、校验命令、分支约定），控制在 **≤ 40~60 行**。
- **规则激活模式（`rules/*.md`）**：
  - 常驻规则：无 `globs`（或省略 Frontmatter），合并写入项目 `AGENTS.md` 托管块；
  - 条件规则：Frontmatter 声明 `activation: scoped`、`trigger: glob`、`globs` 与 `description`，自动转译至各客户端条件规则目录。
- **Skill 规范（`skills/<name>/SKILL.md`）**：YAML Frontmatter 必填 `name`（**必须与目录名完全一致**）与非空 `description`；`SKILL.md` **≤ 120 行**，详述与模板拆入 `references/*.md`（**≤ 200 行**）。
- **MCP 注册表（`mcp*.yaml`）**：根键 `servers.<name>`，`stdio` 用 `command`/`args`/`cwd`，`sse`/`http` 用 `url`/`transport`/`headers`，并声明 `enabled`。

## 4. 硬性限制与门禁

- **单向域隔离（`isolated: true`）**：受控隔离 Hub 的任何规则、Skill、Agent、MCP 严禁流入 `system/` 或被 `isolated: false` Hub 引用；跨库 `extends` 仅限引用 `isolated: false` 配置库，且禁止通过 `extends` 引用 `system` 或 `builtin`。
- **敏感词与内网屏蔽**：`system/` 与非隔离 Hub 的 `.md`/`.yaml` 文件严禁出现内网 IP（`10.*` / `172.16-31.*` / `192.168.*`）及隔离库声明的 `forbidden_terms`。
- **凭据与密钥禁令**：所有配置与 Skill 目录严禁存放 `.env`（`.env.example`/`.sample`/`.template`/`.dist` 除外）、`.pem`、`.key`、`credentials.json` 等凭据文件或明文密码；密钥一律使用 `${ENV_VAR}` 占位符。
- **双层正交零重复**：已在 `system/` 挂载的规则、同源 Skill 与等价 MCP 不在项目层重复分发；常驻规则与 `scoped` 规则不双写。
- **上下文预算门禁**：项目合并后单规则文件必须低于 `24KB` 硬红线（`22KB` 预警），System + Project 合并估算 Token 控制在 `8K` 预警线以内（`15K` 高危线）。
- **Git 与编码边界**：全文件使用 UTF-8（无 BOM）+ LF（`.bat`/`.cmd` 除外）；`.local/` 必须被 `.gitignore` 忽略；`isolated: true` 项目默认启用 `git_exclude: true`（写入 `.git/info/exclude`）。

## 5. 变更后校验闭环

修改目录结构、Profile、Overlay 或 Skill 后，必须先预览再体检，全部通过后再同步：

```bash
ahub diff --all
ahub doctor --all
```
