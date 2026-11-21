# 05 — 研发实施计划与里程碑（Roadmap）

采用**四阶段渐进交付**策略，每个里程碑均有可独立验证的产出，避免长时间只写框架不落地。

---

## M0：双库建仓与公司现状止血（预计 1~2 天）

**目标**：建立 `ai-hub-personal` 与 `ai-hub-company` 两个规范 SoT 仓库，完成 4 套核心 Profile 的首次抽取，并修复扫描发现的全部高危冲突。

### 交付清单
- [ ] 初始化 `ai-hub-personal`（`global/`、`profiles/personal-dev/`、`skills/`、`overlays/`）
- [ ] 初始化 `ai-hub-company`（`profiles/company-fe-subapp/`、`company-fe-lib/`、`company-be-java/`、`skills/`、`mcp/company.yaml`、`overlays/`）
- [ ] **前端止血**：消除 `pms-biz-plan-web` 的 `npm run format` 冲突与虚假 Jest 注入段；消除 `pms-biz-materials-web` 不存在的 Jest 门禁引用；统一 `createAddButton` 与提交规范
- [ ] **后端补盲**：从 `pms-biz-plan` 抽离 `company-be-java` Profile，为 `pms-common-project` 生成完整规范配置
- [ ] **组件库知识库刷新**：同步 `pms-base-element` 96 篇文档至 `pms-element-ui`，并为 `pms-knowledge-updater` 补充 `check_diff.py` hash 增量检测脚本

---

## M1：统一投影引擎与全端同步（预计 2~3 天）

**目标**：基于 `AgentForge` 内核搭建 `AgentHub`（`ahub`），跑通「初始化 → 纳管项目 → 三层合并 → 7 端同步 → 体检」。

### 交付清单
- [ ] 迁移 `AgentForge` 核心底座（`markers`、事务写入、跨平台锁、Zod Schema、现有 4 端适配器）
- [ ] 实现 **三层 SoT Resolver**（`Global` → `Profile(extends)` → `Project Overlay`）与 `machine.local.yaml` 本机映射加载器
- [ ] 实现 **`hub init / restore / status`** 与 **`project add / list / remove`**（含技术栈自动探测）
- [ ] 新增 3 个客户端适配器：**`agy`**（`.agents/rules/` + `~/.gemini/config/mcp_config.json`）、**`qoder`**（`.qoder/rules/` + `.qoder/agents/` + `.qoder/skills/`）、**`trae`**（`.trae/rules/`）
- [ ] 实现 **Windows Junction `SkillLinker`**（含 Copy 自动降级）、**统一 MCP 矩阵投影**（复用 `jenkins-config` 7 端矩阵）与 **`.git/info/exclude` 托管块**
- [ ] 实现 **`sync --all`** 与增强版 **`doctor`**（脚本真实性校验 + Junction 检查 + 知识源 hash 检查）

### 里程碑验收
- 对全部 11 个仓库执行 `ahub sync --all && ahub doctor --all`，0 error，且所有公司仓库 `git status` 干净。

---

## M2：自动学习闭环合入（预计 2~3 天）

**目标**：移植 `EvoKit v3` 的多源收割、脱敏与提纯能力，与 `AgentForge` 的打分/判重融合成单一 `ahub learn` 闭环。

### 交付清单
- [ ] 移植 `EvoKit` 的 `harvest/adapters.js` 为 TypeScript，覆盖 `claude`/`codex`/`pi`/`qoder`/`trae`，并新增 `agy` 轨迹采集器
- [ ] 移植并增强 `redact.js`（前置脱敏引擎，含内网 IP/Token/密码过滤）
- [ ] 移植 `distill.js` + `agents-cli.js` 外委提纯器，对接 `scoring.ts`（6 信号打分 + 时间衰减）与 `similarity.ts`（CJK trigram 判重），输出标准 `.pending/` 卡片
- [ ] 实现 **`ahub learn review`** 交互式审核流（支持跨库安全告警、晋升至指定 Hub/Profile、晋升后一键 `sync`）
- [ ] 实现 **`ahub learn forge`** 同主题聚簇生成 `SKILL.md` 草案

### 里程碑验收
- 端到端实测：真实多工具会话 → `harvest` 脱敏 → `distill` 进 `.pending/` → `review` 晋升 → `sync --all` 同步全仓生效。

---

## M3：全量验收、迁移演练与旧工具归档（预计 1 天）

### 交付清单
- [ ] 将 `~/.evokit/knowledge/` 历史卡片迁移过审至双 Hub
- [ ] 将 `daily-report`、`pms-element-ui`、`pms-knowledge-updater` 与新抽取的 `code-review`/`module-splitter`/`agent-hub-workflow` 全部纳入双 Hub 池并通过 Junction 分发
- [ ] 临时目录模拟「换新电脑」，验证 `ahub hub restore` + `ahub sync --all` 完整还原能力
- [ ] 全量跑通 `typecheck && lint && test`（含 `lint:size` 500 行门禁）
- [ ] 归档旧版 `EvoKit`，输出最终使用手册
