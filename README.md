# AgentHub (`ahub`)

> **`ruler` and `rulesync` overwrite your `AGENTS.md` and `settings.json`; AgentHub surgically updates only its managed blocks and keys—leaving every handwritten line, custom permission, and private MCP server untouched.**
>
> 以 `AGENTS.md` 为默认主锚点的**手术刀式非破坏 AI 编码配置合成器**——只更新声明过的托管块、JSON 键/权限集合与技能软链，100% 保留项目手写说明、本地环境变量与私有 MCP。

- 📘 **产品与架构规格（v1.0 PRD）**：[docs/PRD.md](./docs/PRD.md)
- 📊 **竞品实测对照（AgentHub vs ruler vs rulesync）**：[docs/COMPETITOR-ANALYSIS.md](./docs/COMPETITOR-ANALYSIS.md)

---

## 核心特性（v1.0）

1. **全栈非破坏合并（Surgical Merge Everywhere）**
   - **规则与忽略文件**：仅改写 `AGENTS.md`、`.cursorignore`、`.claudeignore` 等文件中的 `BEGIN/END AGENTHUB` 托管块，块外手写内容 100% 保留；块内被人工修改时自动检测哈希冲突（拒绝静默覆盖）。
   - **MCP 与客户端 Settings**：按精确 Manifest 追踪托管注入的 MCP Server 键与 `permissions.allow/ask/deny` 条目，保留 `.claude/settings.json` 中的 `env`、`model`、手写权限及 `.mcp.json` 中的本地私有服务。
   - **Skills 实时分发**：Windows 默认使用免管理员权限的 Directory Junction（macOS/Linux 使用 Symlink），改一处处处生效，绝不误删非托管技能目录。
2. **双模同构正交（Repo-local `.agenthub/` + Global Home）**
   - **单仓自包含模式**：仓库内置 `.agenthub/config.yaml` 即可独立运行 `ahub sync` 与 CI 漂移门禁 `ahub doctor --ci`，零本机外置依赖。
   - **本机跨项目中心库模式**：通过 `<AGENT_HUB_HOME>/system/`（全局通用底座）与 `<AGENT_HUB_HOME>/hubs/<id>/`（多命名配置库，支持 `isolated: true` 严格作用域隔离）跨多仓库复用规范基线，系统层与项目层正交零重复注入。
3. **全流程可逆（Adopt → Diff → Sync → Revert → Detach）**
   - 支持从手写 `AGENTS.md` / `.mcp.json` 或 `.ruler/` / `.rulesync/` 原地半收编（`ahub adopt`）、落盘前差异预览（`ahub diff`）、事务快照字节级回滚（`ahub revert`）与按 Manifest 无痕剥离（`ahub detach`）。
4. **14 大主流客户端一等公民支持**
   - 内置适配 `agy`（Antigravity）、`claude`、`codex`、`cursor`、`copilot`、`windsurf`、`qoder` / `qoder-cn`、`trae`、`cline`、`roo`、`gemini`、`pi`、`opencode`，自动转译 `globs` 条件规则 Frontmatter。

---

## 快速开始

### 场景 1：单项目快速接入（零全局配置）

```bash
# 1. 初始化项目内 .agenthub/ 配置
npx @zythegit/agent-hub init

# 2. 预览即将写入 AGENTS.md 托管块与客户端配置的差异
npx @zythegit/agent-hub diff

# 3. 执行非破坏合并落盘
npx @zythegit/agent-hub sync
```

### 场景 2：从现有配置或竞品无损迁入

```bash
# 自动扫描 AGENTS.md / CLAUDE.md / .mcp.json 或 .ruler/ / .rulesync/ 并就地转为托管块
npx @zythegit/agent-hub adopt
```

### 场景 3：GitHub Actions CI 漂移与预算守卫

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

---

## 核心命令速查（v1.0）

| 命令 | 说明 |
| :--- | :--- |
| `ahub init [--global]` | 初始化当前项目的 `.agenthub/` 配置（加 `--global` 初始化本机跨项目中心库） |
| `ahub adopt`（别名 `import`） | 从存量手写规则、MCP 或 `.ruler/` / `.rulesync/` 无损收编 |
| `ahub sync [project] [--diff]` | 手术刀式合并同步（默认同步当前 `.agenthub/` 或全量注册项目；自动生成改前快照） |
| `ahub diff [project]` | 内存计算并输出 Unified Diff 变更预览，零磁盘写入 |
| `ahub revert [tx-id]` | 从本地事务快照字节级还原上一次 `sync` / `adopt` / `detach` |
| `ahub doctor [--ci]` | 漂移校验、块冲突检测、3-gram 重复提示词检查、24KB/Token 预算与 `isolated` 隔离审计 |
| `ahub detach [project \| --hub <id>]` | 按 Manifest 精确剥离托管块、JSON 托管键/权限与软链，保留全部手写内容 |
