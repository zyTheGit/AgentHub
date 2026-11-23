# 04 — 技能体系规范文档（Skills Spec）

## 1. 技能资产分级与归属

所有 Skill 遵循「**源码归 Hub（`system` / `personal` / `company`），分发靠 Junction/Symlink，配置外置本机**」原则：

| 归属 Hub / 域 | Skill 名称 | 来源 / 状态 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **`system`** (或 `personal`) | `agent-hub-workflow` | **新增**（见 [SKILL.md](../skills/agent-hub-workflow/SKILL.md)） | 指导任意 Agent 执行初始化、自动学习、审核晋升、一键同步与体检 |
| **`system`** (或 `personal`) | `daily-report` | **迁入**（现 `~/.agents/skills/daily-report`） | 多仓 Git 日报汇总 + 网页自动填报（保留其优秀的外置配置模式） |
| **`system`** (或 `personal`) | `code-review` | **抽取整合**（整合自 `jenkins-config` 与 `AgentForge` 的 `.comate/agents/cr-*.md`） | 多维度代码审查（正确性 / 安全性 / 复用性 / 风格） |
| **`system`** (或 `personal`) | `module-splitter` | **抽取整合**（整合自 `AgentForge/.comate/agents/module-splitter.md`） | 针对超过 500 行文件的纯结构拆分与 re-export 导出面保持 |
| **`ai-hub-company`** | `acme-ui-docs` | **迁入并刷新**（示例 `~/.agents/skills/acme-ui-docs`） | `@acme/ui-kit` 96 篇组件文档 + 前端全局 SDK 渐进式速查 |
| **`ai-hub-company`** | `acme-docs-sync` | **迁入并升级**（示例 `~/.agents/skills/acme-docs-sync`） | 增加 Python hash-diff 自动变更检测脚本，移除硬编码绝对路径，改从 `machine.local.yaml` 读取组件库路径 |
| **`ai-hub-company`** | `acme-api-dev` | **抽取整合**（提炼自 `acme-order-api/.qoder/skills/acme-order-api-dev`） | 后端通用开发流：Go/Node 服务规范、OpenAPI 契约同步、只读 DB MCP、集成单测清单 |
| **`ai-hub-company`** | `acme-web-dev` | **抽取整合**（提炼自 `admin-web/.qoder/skills/admin-feature-dev` 与双仓规则） | 前端 Web 应用通用开发流：路由契约、Design Tokens 主题变量、HTTP SDK、按文件增量 lint |

---

## 2. 跨 Agent 标准 Skill 编写红线（融合 `daily-report` 与 `acme-ui-docs` 最佳实践）

1. **渐进式披露行数红线**：
   - `SKILL.md`：核心入口，严格控制在 **≤ 120 行**（理想 ≤ 80 行），只放触发词、核心原则、标准流程与索引链接。
   - `references/*.md`：按主题拆分详细参考，单文件 **≤ 200 行**。
   - 确定性逻辑（文件扫描、hash 对比、Git 操作、格式化写入）**全部下沉到 `scripts/`**（Python `uv`/标准库 或 Node ESM），禁止让 LLM 手工拼复杂命令。
2. **配置与凭据零污染**：
   - Skill 目录内**严禁写死本机绝对路径、账号密码、内网敏感凭据**。
   - 统一按优先级解析配置：`CLI 参数` > `环境变量` > `~/.config/agent-hub/machine.local.yaml` > 默认值。
3. **Windows 编码免疫**：
   - 所有脚本显式声明 `UTF-8` stdio 与文件读写编码；多行中文正文一律经临时文件或 stdin 传递，禁止内联命令行参数（规避 Windows GBK 乱码）。
4. **Frontmatter 最小兼容集**：
   - 仅使用各工具普遍识别的标准 YAML Frontmatter（`name`、`description`，可选 `allowed-tools`），确保在 Claude / Codex / Pi / AGY / Qoder / Trae 下均能正常解析。

---

## 3. `acme-docs-sync` 自动化增量升级设计

解决当前 `acme-ui-docs` 长期滞后（停留在旧快照 vs 源目录 96 篇文档）的痛点：

1. **新增 `scripts/check_diff.py`**：
   - 从 `machine.local.yaml`（或环境变量 `ACME_UI_KIT_DIR`）定位 `docs/components/`。
   - 计算所有 `.md` 文件的 SHA-256，与 `acme-ui-docs/.sync-manifest.json` 对比，输出精确的 `added / modified / deleted` 文件列表。
2. **接入 `ahub doctor`**：
   - 每次运行 `ahub doctor` 时自动调用轻量 hash 检查；若发现组件库文档有新增或改动，直接提示：`acme-ui-docs 有 N 篇源文档待同步，请运行 acme-docs-sync`。
3. **消除幻觉校验**：
   - 同步完成后脚本自动统计 `references/` 实际文件数并回写 `README.md` 与 `SKILL.md` 计数，消灭 `88 / 90 / 93 / 96` 数字打架问题。

---

## 4. 跨平台技能分发模式（Skill Link Mode）

### 4.1 Junction 软链 vs Copy 实体拷贝对比

AgentHub 支持两种技能投影分发模式：

| 模式 | 跨盘支持 | 实时改动联动 | 免管理员权限 | Agent CLI (Go/agy) 兼容性 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`junction`** | ✅ 支持 | ✅ **实时同步** | ✅ 免管理员 | ❌ **Windows 下易漏检** | 类 Unix / macOS；以及 Windows 下的 Claude / Qoder / Cursor 等客户端 |
| **`copy`** | ✅ 支持 | 🟡 需 `sync` 更新 | ✅ 免管理员 | ✅ **100% 全兼容** | **Windows 下的 Antigravity (`agy`)** 等基于 Go 语言扫描的 CLI |

> **关于 `agy` 在 Windows 下的底层特性**：
> Antigravity CLI (`agy`) 为 Go 编写的二进制程序。在 Windows 下，Go 标准库 `os.ReadDir` 将 Junction 标记为 Symlink，其 `entry.IsDir()` 返回 `false`，导致逐个技能建 Junction 时会被扫描器忽略。
> **因此，AgentHub 内置规则将 Windows 下的 `agy` 技能链接模式默认设为 `copy`**。

### 4.2 细粒度优先级级联（Cascade Fallback）

当分发项目技能时，每个 Target 的生效模式按以下优先级从高到低决定：
1. **单 Target 专属覆盖**：`projects.<name>.target_overrides.<targetId>.skill_link_mode`
2. **项目级统一覆盖**：`projects.<name>.skill_link_mode`
3. **Target 平台内置偏好**：如 `agy` 在 `win32` 平台自动声明偏好 `copy`
4. **本机全局默认值**：`machine.local.yaml` 顶层的 `skill_link_mode`（默认 `junction`）

当多个 Target 共享同一物理目录（如 `.agents/skills`）且策略发生冲突时，AgentHub 采用“**安全优先升级**”原则：任一 Target 声明 `copy`，该目录即采用带 Manifest 校验的实体拷贝模式，确保所有关联工具均可正常扫描。

### 4.3 实体拷贝安全保护（Skill Manifest）

在 `copy` 模式下，每个投影目录根部会自动生成 `.agenthub-skill-manifest.json`：
- 记录所有文件的完整 SHA-256 哈希值与 `sourceDir` 溯源；
- 同步时进行增量哈希比对，无变动时跳过磁盘 IO；
- `ahub remove` 或变更清理时严格校验 Manifest，**绝不误删用户自建的未托管技能**。
