---
name: agent-hub-workflow
description: "通过 AgentHub (ahub) 统一管理跨 AI 客户端的扁平中心库 4 层正交配置（全局底座 config.yaml / .agenthub / profiles / projects），支持 14+ 内置客户端及自定义派生。当用户提到初始化 .agenthub/ 或 Global Home、新建或重构 config.yaml/profiles/projects/rules/skills/agents/mcp 目录与 YAML 配置、无损收编存量配置（adopt）、纳管新项目、预览 diff、全端同步、事务回滚（revert）、健康体检与 CI 门禁（doctor）、查看支持客户端（targets）、换机还原（restore）或解绑剥离（detach）时使用。"
---

# AgentHub 统一工作流技能

通过单一 CLI（`ahub`）驱动「**扁平中心库 4 层正交合成（全局底座 `config.yaml` → `.agenthub/` → `profiles/<id>.yaml` → `projects/<name>.yaml`）→ 内存预览 → 手术刀式非破坏同步 → 快照可回滚**」闭环，全局底座与项目层严格正交去重。

## 核心红线

- **全局底座仅投影用户主目录**：`<home>/config.yaml` 与根资产池的 rules/skills/agents/mcp 只写入 `~/.claude/`、`~/.gemini/` 等用户目录，绝不混入项目 `AGENTS.md`；项目层自动剔除与全局同源/同名的资产。
- **单槽位零重复**：常驻规则唯一写入 `<project>/AGENTS.md` 托管块（Claude 通过 `CLAUDE.md` 自动 `@AGENTS.md` 引用），带 `globs` / `activation: scoped` 的条件规则自动转译至各端 `rules/` 目录。
- **严禁破坏手写内容与盲目强覆**：Markdown/TOML/Ignore 仅改写 `BEGIN/END AGENTHUB` 托管块，JSON 仅增删 Manifest 登记键与托管权限条目；遇退出码 `3`（手改托管块冲突）或单规则文件超 `24KB` 阻断时，先运行 `ahub diff` 展示差异或拆分建议，不擅自加 `--force`。
- **严格尊重 `.local/machine.yaml` 边界**：日常同步与体检严格以 `.local/machine.yaml` 中已注册项目及目标端为准，不擅自补录未注册的 `projects/*.yaml`。
- **凭据外置与无痕 Git 隔离**：`${ENV_VAR}` 占位符原样透传，严禁写入明文凭据；本机专用项目通过 `git_exclude: true` 由 `ahub sync` 自动维护 `.git/info/exclude`，勿污染团队 `.gitignore`。
- **空匹配可诊断**：通配符或精确引用零命中不阻断同步，但 `ahub doctor` 会给出 `ASSET_REF_NO_MATCH` 警告，应据此修正拼写或路径。

## 根目录解析优先级（`-H, --home`）

1. 命令行参数：`-H / --home <dir>`（最高优先级）
2. 环境变量：`AGENT_HUB_HOME`
3. 本机引导文件：`~/.config/agent-hub/bootstrap.json` 中的 `{"home": "<AGENT_HUB_HOME>"}`
4. 默认回退路径：`~/.config/agent-hub`（支持 `AGENT_HUB_CONFIG_ROOT` 覆盖）

## 标准场景速查

### 1. 初始化、无损收编与换机还原
```bash
# 单项目模式：在当前仓库初始化 .agenthub/（跟随 Git，适合团队共享与 CI）
ahub init --targets claude,cursor,agy

# 存量项目无损收编：从手写 AGENTS.md / .mcp.json / .ruler / .rulesync 导入 .agenthub/
ahub adopt                           # 交互式勾选；加 -y 自动收编全部，--from 指定来源

# 扁平中心库模式：初始化 Global Home（config.yaml、rules/、profiles/、.local/machine.yaml）
ahub init --global -H <AGENT_HUB_HOME>

# 换机还原：从 projects/*.yaml 重建 .local/machine.yaml，并提示缺失 ${ENV_VAR}
ahub restore -H <AGENT_HUB_HOME>
ahub targets                         # 查看默认启用及全部内置/自定义客户端 (支持 --default / --json)
```

### 2. 纳管项目、零写盘预览与多端同步
```bash
# 纳管本地项目并绑定单文件技术栈模板（自动生成 projects/<name>.yaml 并首次同步）
ahub project add <项目路径> --profile <profile-id>
ahub project list                    # 列出已纳管项目 (别名: ls)

# 先预览再落盘：内存计算 Unified Diff（零磁盘写入）
ahub diff                            # 含 .agenthub/ 优先本地，否则预览全局底座 + 所有项目
ahub diff <项目名>                   # 或使用 ahub sync --diff

# 同步投影：支持按层、按项目或本地单仓模式
ahub sync                            # 含 .agenthub/ 优先本地同步，否则等同 --all (别名: s)
ahub sync <项目名>                   # 仅同步单项目（全局底座漂移时末尾自动提醒）
ahub sync --system                   # 仅同步 Layer 0 全局底座（兼容别名 -g / --global-only）
ahub sync --projects-only            # 仅批量同步所有纳管项目，不触碰用户主目录
ahub sync --local                    # 强制使用当前目录 .agenthub/（零 Global Home 依赖）
ahub sync --dry-run                  # 模拟运行，核对写入、去重与预算评估
```

### 3. 健康体检与 CI 漂移门禁
```bash
# 全量体检：双层 SHA-256 漂移、3-gram 重复注入、22KB/24KB 与 Token 预算、安全审计、空匹配诊断
ahub doctor                          # 等同 --all (别名: d)；可指定 [project] 或加 --json
ahub doctor --ci                     # 零 Global Home 依赖：含 .agenthub/ 时校验工作区一致性，
                                     # 否则执行通用轻量审计（凭据/内网地址/脚本引用/预算/托管标记）
```

### 4. 事务回滚与项目解绑
```bash
# 每次 sync / adopt / detach 写盘前均自动保存字节级快照（保留最近 10 笔）
ahub revert --list                   # 列出近期事务快照
ahub revert [tx-id]                  # 默认原子回滚最近一笔事务

# 安全解绑与投影剥离（块外手写内容、私有 MCP 与非托管技能 100% 保留）
ahub detach --local --dry-run        # 预览剥离当前仓库 .agenthub/ 投影
ahub detach <项目名> [--dry-run]     # 解绑单项目并清理托管投影
```

## 目录规范与配置模板（按需读取）

- 新建或重构 `<home>/config.yaml`、`rules/`、`skills/`、`agents/`、`mcp.yaml`、`profiles/`、`projects/`，或核对正交去重与上下文预算红线时，先读取 [references/structure.md](references/structure.md)。
- 编写 `config.yaml`、`profiles/<id>.yaml`、`projects/<name>.yaml`、`.agenthub/config.yaml`、条件规则 Frontmatter 或 `mcp.yaml` 时，参考 [references/templates.md](references/templates.md)（支持通过 `builtin:<name>` 直接引用随 CLI 发布的内置技能）。

## Skill 编写核心红线

- **渐进式披露与 frontmatter**：`SKILL.md` ≤ 120 行且 `name === 目录名`、`description` 非空；详细参考拆至 `references/*.md`（≤ 200 行），确定性逻辑下沉 `scripts/`。
- **凭据外置与编码统一**：严禁硬编码本机路径、内网 IP 或明文密钥，一律用 `${ENV_VAR}`；全文件采用 UTF-8（无 BOM）+ LF。
