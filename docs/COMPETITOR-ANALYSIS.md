# 竞品对照：AgentHub vs ruler vs rulesync

> 调研日期：2026-11-23。来源为各项目 README 全文（不是营销页），以及 `gh repo view` / `gh api` 的元数据。
> 结论会随竞品迭代失效，引用前请复核。

## TL;DR

这不是空白赛道。`intellectronica/ruler`（~3.0k★）与 `dyoshikawa/rulesync`（~1.6k★）已覆盖「跨 AI 编码客户端统一规范分发」这件事多年，且在客户端覆盖度上大幅领先。

AgentHub 真正可守的差异化只有三条，其中最该主打的是**托管块合并**。

## 竞品元数据

| | AgentHub | ruler | rulesync |
|---|---|---|---|
| 仓库 | `zyTheGit/AgentHub` | `intellectronica/ruler` | `dyoshikawa/rulesync` |
| Stars | 0 | ~2,998 | ~1,638 |
| 首个提交 | 2026-11 | 2025-05 | 2025-06 |
| 最近推送 | 2026-11 | 2026-11 | 2026-11 |
| License | package.json 声明 MIT，**仓库无 LICENSE 文件** | MIT | MIT |
| 状态自述 | v0.2.4 | "Beta Research Preview" | — |
| npm | `@zythegit/agent-hub` | `@intellectronica/ruler` | `rulesync` |
| 其它分发 | — | npm / npx | npm / Homebrew / 单文件 install.sh |
| 文档 | 中文 10 篇 + 193 行 README | README + CI + 演示 GIF | 独立文档站 + DeepWiki |
| 社区收录 | — | — | Awesome Claude Code、Awesome Gemini CLI |

## 功能对照表

### 配置来源与分层

| 能力 | AgentHub | ruler | rulesync |
|---|---|---|---|
| 单一 SoT | Hub 仓（`~/.agent-hub/hubs/<hub>`） | `.ruler/` 目录 | `.rulesync/` 目录 |
| 全局层 | **Layer 0 恒生效**，项目在其上叠加 | `ruler init --global` → `~/.config/ruler`，**回退式**：找到本地 `.ruler/` 就整体丢弃全局 | `--global` 模式：同一份源头另行导出到用户级路径 |
| 项目级增量 | `overlay.yaml` / `overlay.md` 按项目覆盖 profile 与 targets | nested `.ruler/`（`--nested`）：项目内多组件叠加，标记为实验性 | `--input-roots`：多源树按相对路径覆盖，不同文件名则追加（实测） |
| 全局与项目在同一文件中合成 | ✅ `<!-- BEGIN AGENTHUB -->` 单托管块 | ❌（要么全局要么本地，二选一） | ✅ 可做到：把机器级目录作为第一个 `--input-roots`（实测） |
| 组织级多域隔离 | ✅ `personal` / `company` 物理分库、跨域复检 | ❌ | ❌ |

> **关键澄清**：竞品并非没有全局层。ruler 的全局是回退默认值（有本地 `.ruler/` 就整体丢弃全局）；rulesync 的 global 是另一个输出目标。
>
> 但 rulesync 的 `--input-roots` 实际能做到「机器级基线 + 项目增量 + 同文件合成」——把共享目录作为第一个 source tree 即可。**所以「双层合成」也不是 AgentHub 独有的**，见下方实测记录。

### 实测记录（rulesync 43.11.0，2026-11-23）

在隔离临时目录中实测，结论如下：

| 场景 | 结果 |
|---|---|
| `CLAUDE.md` 已有手写内容 → `generate` | **整文件被替换**，手写内容全部丢失，无 `.bak` 备份 |
| `.claude/settings.json` 已有 `env` 字段 | **`env` 字段被删除**（该字段不在 rulesync 的 permission/hooks 模型中） |
| `.claude/settings.json` 中 `permissions.allow` 的自定义条目 | **被覆盖**，仅保留 `.rulesync/permissions.jsonc` 中声明的条目 |
| `.claude/settings.json` 中 `permissions.ask` 的自定义条目 | **被覆盖** |
| `.claude/settings.json` 中 `model` 字段 | 保留 |
| `.mcp.json` 中的自定义 MCP server（`my-internal-tool`） | **被删除**，输出只含 `mcp.jsonc` 中声明的 server |
| 多个 `--input-roots`，同名文件 | 后者**整体替换**前者（不做合并） |
| 多个 `--input-roots`，不同文件名 | 按 root 顺序**追加**拼接到 `CLAUDE.md` |
| 第一个 `--input-roots` 指向机器级共享目录 | 正常工作，机器基线+项目规则合成到同一 `CLAUDE.md` |

补充：`--input-roots` 为空格分隔的多参数（逗号分隔会被当成单个路径）；Windows 下 `outputRoot` 需为反斜杠归一化的绝对路径。

**对第 1 条差异化的影响**：rulesync 会无备份地静默删除手写配置，这一点比 ruler 更严重（ruler 至少会留 `.bak`）。所以「托管块合并」这条护城河**成立且比预期更强**。

### 写入策略

| 能力 | AgentHub | ruler | rulesync |
|---|---|---|---|
| 写入方式 | **托管块合并**，块外手写内容 100% 保留 | **整文件覆盖**，仅有 `.bak` 备份 | **整文件覆盖，无备份**（实测，见下文） |
| 可逆性 | `remove --clean` / `hub detach` 按 Manifest 精确清理 | ✅ `revert`（`--keep-backups`、按 agent 选择性回滚） | 未提 |
| dry-run | ✅ | ✅ | `generate --delete` 可预览 |
| gitignore 管理 | ✅ | ✅ 含 `--gitignore-local`（写 `.git/info/exclude`） | ✅ |

### 分发内容

| 能力 | AgentHub | ruler | rulesync |
|---|---|---|---|
| Rules | ✅ | ✅ | ✅ |
| Skills | ✅ 软链/Junction + manifest 校验，**改动实时生效** | ✅ 复制到 19 个 agent 原生目录（实验性） | ✅ |
| MCP | ✅ 系统级 + 项目级双层 | ✅ **仅项目内**，明确「绝不写 home」 | ✅ |
| Subagents | ✅（agy 保留名单机制） | ✅ 实验性，6 个 target | ✅ |
| Commands / Hooks / Permissions / Ignore | 部分 | — | ✅ 全矩阵 |

### 客户端覆盖

| | AgentHub | ruler | rulesync |
|---|---|---|---|
| 内置 target 数 | **7**（claude, codex, pi, agy, qoder, qoder-cn, trae） | **33** | **65+**（含 plugin 变体） |
| 新增客户端方式 | ✅ `custom-targets.yaml` + `extends` + `home_root`，一行继承内置变体 | ❌ 硬编码，需改源码 | ❌ 硬编码，需改源码 |
| 内置 target 在竞品中的覆盖 | — | Antigravity、Trae、Pi 均已支持（无 Qoder） | **全部已支持**（Antigravity IDE/CLI、Qoder、Trae、Pi、Codex、Claude） |

> **「支持小众客户端」这个卖点不成立**：rulesync 已覆盖 AgentHub 全部 7 个内置 target。真正的差异只剩「加新客户端不用改代码」——但该优势只在新客户端尚未被竞品收录时兑现，而那个窗口期通常很短。

### 工程能力

| 能力 | AgentHub | ruler | rulesync |
|---|---|---|---|
| 反向导入现有配置 | ❌ | ❌ | ✅ `import --targets claudecode` / `convert` |
| 接入前技术栈预检 | ✅ `advise` | ❌ | ❌ |
| 漂移体检 / 双投去重 | ✅ `doctor`（24KB / Token 预算、域隔离审计） | ❌（依赖 CI 跑 apply 比对 git diff） | ❌ |
| 配置模板脚手架 | ✅ `template`（7 类） | ❌ | `init` 仅生成骨架 |
| 会话经验学习闭环 | ✅ `learn harvest/distill/review` | ❌ | ❌ |
| 换机还原 | ✅ `hub restore` | ❌ | ❌ |

## 可守的三条差异化

### 1. 托管块合并（应主打，实测已加强）

ruler 的行为是「备份成 `.bak` 然后**替换整个文件**」。项目里手写在 `CLAUDE.md` 的说明、团队自定义段落，`ruler apply` 一次就被冲掉。

rulesync 更彻底：**连备份都没有**，且会连带删除 `settings.json` 的自定义权限条目、`env` 字段和 `.mcp.json` 里的第三方 MCP server（见实测记录）。

AgentHub 只重写 `<!-- BEGIN AGENTHUB -->` 到 `<!-- END AGENTHUB -->` 之间的内容。

**一句话定位（建议直接放进 README 首段）：**

> ruler / rulesync 会重写你的 `CLAUDE.md`；AgentHub 只改托管块，剩下的字是你自己的。

这条的优势在于：不需要用户理解架构、装完就能验证、且触发场景是「日更」而非「一次性迁移」。实测后这条是三条差异化里**唯一可以被单次操作验证**的。

### 2. 组织级多域物理隔离

`personal` / `company` 分库，`hub detach company` 带跨域复检。竞品连这个概念都没有。对有「公司规范不得进入个人项目」合规要求的团队是真需求——但对个人开发者是零价值的复杂度。

### 3. 配置驱动扩展 target

`custom-targets.yaml` 里 `extends: qoder` + `home_root` 一行即可适配变体。竞品需要改源码。**价值有限**：竞品每新增一个 target 都是在上游 README 里维护 deprecation 说明（见 rulesync 的 Continue / Roo / Reasonix 段），说明维护成本主要不在「加」而在「持续跟踪」，而这部分 AgentHub 并没有替用户承担。

## 明确落后的四条

1. **客户端覆盖** 7 vs 65。且 rulesync 的表格细到每个 target 的 deprecation 与拆分（`kiro-cli` / `kiro-ide`、`antigravity-ide` / `antigravity-cli`）。AgentHub 目前在「客户端行为差异」上的建模深度不在同一量级。
2. **反向导入**缺失。迁移的唯一入口，竞品一行命令完成，AgentHub 需要手工搬运。不做这个，用户没有换的理由。
3. **回滚**：ruler 的 `revert` 是完整产品能力。AgentHub 的 `remove --clean` 是解绑语义，不是「撤销上一次 apply」。
4. **CI 漂移守卫的可复制性**：ruler 直接给出可粘贴的 GitHub Action。AgentHub 的 `doctor` 能力更强却没有对外提供 CI 片段。

## 建议动作（按性价比排序）

1. **补 `import`**：从现有 `CLAUDE.md` / `.cursorrules` / `AGENTS.md` 收编到 Hub。迁移入口，最高优先级。
2. **README 顶部加英文一句话定位 + 与竞品的差异段**，并附上对照表链接到本文档。主动对比优于被用户发现没人做。
3. **提供可粘贴的 CI 片段**，把 `ahub doctor` 作为 gate。
4. 补齐 **LICENSE 文件**（与 package.json 声明一致）。

## 建议不要当卖点的

- 「支持多客户端」——竞品基线，且覆盖数远超。
- 「支持 Skills 分发」——ruler 与 rulesync 均已支持。
- 「支持小众客户端（Qoder / Trae / Antigravity）」——rulesync 全部已覆盖。
- 「双层正交 / 全局 + 项目合成」——rulesync 用 `--input-roots` 已可做到，实测通过。这条只能作为「实现方式不同」的说明，不能当作能力差异来卖。

## 复核方式

```bash
gh api repos/intellectronica/ruler --jq '{stars:.stargazers_count,pushed:.pushed_at}'
gh api repos/dyoshikawa/rulesync --jq '{stars:.stargazers_count,pushed:.pushed_at}'
gh api repos/intellectronica/ruler/readme --jq .content | base64 -d | head -60
```

复测写入策略（约 3 分钟，全部在临时目录内，不污染项目）：

```bash
T=$(mktemp -d) && cd "$T" && git init -q .
printf '# 手写内容\n\n这句话应当被保留。\n' > CLAUDE.md
npx -y rulesync@latest init
# 写入带 frontmatter 的 .rulesync/rules/overview.md 后
npx -y rulesync@latest generate --targets claudecode
cat CLAUDE.md    # 观察手写内容是否还在
```

## 变更记录

- 2026-11-23：初版；同日补入 rulesync 43.11.0 实测记录，并据此下调「双层合成」的差异化评级。
