# AgentHub 扁平中心库目录规范与约束

定义 `<AGENT_HUB_HOME>` 的标准目录布局、各层文件格式契约与正交/预算红线。CLI 日常同步命令见上级 `SKILL.md`，完整配置模板见 [templates.md](templates.md)。

## 1. 标准目录布局

```text
<AGENT_HUB_HOME>/
├── config.yaml                  # Layer 0：全局底座（BundleSpec + version/description/extends）
├── rules/                       # 统一规则池，可含子目录 core/、ts/ ...
├── skills/<name>/SKILL.md       # 统一技能池
├── agents/*.md                  # 统一 Subagent 池
├── mcp.yaml                     # 统一 MCP 注册表（servers.<name>）
├── profiles/<id>.yaml           # Layer 2：单文件技术栈模板
├── projects/<name>.yaml         # Layer 3：单文件项目补丁
├── custom-targets.yaml          # 可选：派生自定义 AI 客户端适配
└── .local/                      # 本机运行态（machine.yaml + state/，禁止入 Git）
```

单项目无全局依赖模式可在项目根目录维护 `.agenthub/`（含 `config.yaml`、`rules/`、`skills/`、`agents/`、`mcp.yaml`），并同样支持通过 `builtin:<name>` 引用随 CLI 发布的内置技能。

## 2. 生成与恢复方式

- **从零初始化**：`ahub init --global` 生成 `config.yaml`、`rules/core/00-core-habits.md`、`profiles/default.yaml` 与 `.local/machine.yaml`。
- **新机恢复**：克隆配置库后执行 `ahub restore -H <path>`，从 `projects/*.yaml` 重建 `.local/machine.yaml` 并提示缺失的 `${ENV_VAR}`。
- **纳管项目**：`ahub project add <项目路径> --profile <profile-id>` 自动生成 `projects/<name>.yaml` 并触发首次同步。

## 3. 文件格式规范（契约摘要）

- **同构资产字段（`BundleSpec`）**：`<home>/config.yaml`、`.agenthub/config.yaml`、`profiles/<id>.yaml`、`projects/<name>.yaml` 共享 `rules`、`skills`、`agents`、`mcp`、`settings`、`ignore` 六类声明字段；统一资产池内使用相对路径或通配符（`*`、`dir/*`、`dir/**`），技能可使用 `builtin:<name>`；已移除跨库 `<hub>:<asset>` 前缀解析。
- **技术栈模板（`profiles/<id>.yaml`）**：必填 `version: 1`，可选 `id`、`description`、`extends`；按单一能力/技术栈拆分，通过单文件 `extends` 组合，避免把单项目事实硬绑进通用模板。
- **单仓补丁（`projects/<name>.yaml`）**：可选 `name`、`profile`、`extends`、`targets`、`git_exclude`、`inline_rules`；`inline_rules` 仅记录项目特有事实（模块边界、端口、校验命令、分支约定），控制在 **≤ 40~60 行**。
- **规则激活模式（`rules/*.md`）**：
  - 常驻规则：无 `globs`（或省略 Frontmatter），合并写入项目 `AGENTS.md` 托管块；全局底座常驻规则只写入用户主目录。
  - 条件规则：Frontmatter 声明 `activation: scoped`、`trigger: glob`、`globs` 与 `description`，自动转译至各客户端条件规则目录。
- **Skill 规范（`skills/<name>/SKILL.md`）**：YAML Frontmatter 必填 `name`（**必须与目录名完全一致**）与非空 `description`；`SKILL.md` **≤ 120 行**，详述与模板拆入 `references/*.md`（**≤ 200 行**）。
- **MCP 注册表（`mcp.yaml`）**：根键 `servers.<name>`，`stdio` 用 `command`/`args`/`cwd`，`sse`/`http` 用 `url`/`transport`/`headers`，并声明 `enabled`。

## 4. 硬性限制与门禁

- **全局正交零重复**：全局底座挂载的规则、同源 Skill/Agent 与同名 MCP 不在项目层重复分发；常驻规则与 `scoped` 规则不双写；全局 `config.yaml` 绝不进入项目 `AGENTS.md`。
- **内网地址屏蔽**：全局中心库与随仓配置的 `.md`/`.yaml` 文件严禁出现内网 IP（`10.*` / `172.16-31.*` / `192.168.*`），`ahub doctor` 会给出 `HUB_TERM_AUDIT` / `CI_PRIVATE_IP_LEAK` 告警。
- **凭据与密钥禁令**：所有配置与 Skill 目录严禁存放 `.env`（`.env.example`/`.sample`/`.template`/`.dist` 除外）、`.pem`、`.key`、`credentials.json` 等凭据文件或明文密码；密钥一律使用 `${ENV_VAR}` 占位符。
- **空匹配诊断**：通配符/精确引用零命中不抛错，但 `ahub doctor` 会给出 `ASSET_REF_NO_MATCH` 警告，帮助发现拼写或路径错误。
- **上下文预算门禁**：项目合并后单规则文件必须低于 `24KB` 硬红线（`22KB` 预警），全局+项目合并估算 Token 控制在 `8K` 预警线以内（`15K` 高危线）。
- **Git 与编码边界**：全文件使用 UTF-8（无 BOM）+ LF（`.bat`/`.cmd` 除外）；`.local/` 必须被 `.gitignore` 忽略；本机专用项目启用 `git_exclude: true` 时由 `ahub sync` 写入 `.git/info/exclude`。

## 5. 变更后校验闭环

修改目录结构、Profile、Project 或 Skill 后，必须先预览再体检，全部通过后再同步：

```bash
ahub diff --all
ahub doctor
```
