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

## 内置工作流技能（随 CLI 自动升级）

`@zythegit/agent-hub` 随包内置了官方工作流与配置结构技能 `agent-hub-workflow`。在 `system/config.yaml` 或 `.agenthub/config.yaml` 中声明：

```yaml
skills:
  - builtin:agent-hub-workflow
```

升级 `ahub` 后执行 `ahub sync --system`（或 `ahub sync`），即可自动同步到与当前 CLI 一致的最新版技能，无需在配置库中手动维护副本。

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
