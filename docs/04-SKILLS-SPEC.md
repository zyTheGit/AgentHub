# 04 — 技能体系规范文档（Skills Spec）

## 1. 技能资产分级与归属

所有 Skill 遵循「**源码归双 Hub，分发靠 Junction，配置外置本机**」原则：

| 归属 Hub | Skill 名称 | 来源 / 状态 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **`ai-hub-personal`** | `agent-hub-workflow` | **新增**（见 [SKILL.md](../skills/agent-hub-workflow/SKILL.md)） | 指导任意 Agent 执行初始化、自动学习、审核晋升、一键同步与体检 |
| **`ai-hub-personal`** | `daily-report` | **迁入**（现 `~/.agents/skills/daily-report`） | 多仓 Git 日报汇总 + 网页自动填报（保留其优秀的外置配置模式） |
| **`ai-hub-personal`** | `code-review` | **抽取整合**（整合自 `jenkins-config` 与 `AgentForge` 的 `.comate/agents/cr-*.md`） | 多维度代码审查（正确性 / 安全性 / 复用性 / 风格） |
| **`ai-hub-personal`** | `module-splitter` | **抽取整合**（整合自 `AgentForge/.comate/agents/module-splitter.md`） | 针对超过 500 行文件的纯结构拆分与 re-export 导出面保持 |
| **`ai-hub-company`** | `pms-element-ui` | **迁入并刷新**（现 `~/.agents/skills/pms-element-ui`） | `@custom/element-ui` 96 篇组件文档 + Min-Web3 全局 SDK 渐进式速查 |
| **`ai-hub-company`** | `pms-knowledge-updater` | **迁入并升级**（现 `~/.agents/skills/pms-knowledge-updater`） | 增加 Python hash-diff 自动变更检测脚本，移除硬编码绝对路径，改从 `machine.local.yaml` 读取组件库路径 |
| **`ai-hub-company`** | `pms-be-dev` | **抽取整合**（提炼自 `pms-biz-plan/.qoder/skills/pms-biz-plan-dev`） | 后端通用开发流：JDK17、三方言 XML 同步、只读 DB MCP、`TableInfoHelper` 单测、10 步新增模块清单 |
| **`ai-hub-company`** | `pms-fe-dev` | **抽取整合**（提炼自 `materials-web/.qoder/skills/materials-feature-dev` 与双仓规则） | 前端微前端子应用通用开发流：qiankun 契约、换肤变量、`$request` 双环境、按文件增量 lint |

---

## 2. 跨 Agent 标准 Skill 编写红线（融合 `daily-report` 与 `pms-element-ui` 最佳实践）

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

## 3. `pms-knowledge-updater` 自动化增量升级设计

解决当前 `pms-element-ui` 长期滞后（停留在 2026-09-26 vs 源目录 96 篇文档）的痛点：

1. **新增 `scripts/check_diff.py`**：
   - 从 `machine.local.yaml`（或环境变量 `PMS_BASE_ELEMENT_DIR`）定位 `examples/docs/zh-CN/`。
   - 计算所有 `.md` 文件的 SHA-256，与 `pms-element-ui/.sync-manifest.json` 对比，输出精确的 `added / modified / deleted` 文件列表。
2. **接入 `ahub doctor`**：
   - 每次运行 `ahub doctor` 时自动调用轻量 hash 检查；若发现组件库文档有新增或改动，直接提示：`pms-element-ui 有 N 篇源文档待同步，请运行 pms-knowledge-updater`。
3. **消除幻觉校验**：
   - 同步完成后脚本自动统计 `references/` 实际文件数并回写 `README.md` 与 `SKILL.md` 计数，消灭 `88 / 90 / 93 / 96` 数字打架问题。
