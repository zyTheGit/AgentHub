# 03 — 工具合并与代码复用方案

本方案明确 `AgentForge`、`EvoKit v3` 与 `jenkins-config` 的代码级合并边界，最大化复用已验证的工程资产，避免重复造轮子。

---

## 1. 技术栈选型（底座决策）

- **主底座**：以 **`AgentForge`** 的 TypeScript 工程体系为唯一代码底座：
  - Node.js `>=20.19` + TypeScript `~5.9`（严格模式）
  - Zod v4（所有 YAML/JSON Schema 校验）
  - Commander v14 + `@clack/prompts`（CLI 与交互审核）
  - Handlebars + `yaml`（模板与配置序列化）
  - Biome（Lint/Format）+ Vitest（单元测试）+ esbuild/Bun（单文件打包）
  - 单文件 ≤ 500 行门禁（`scripts/check-file-size.mjs`）

---

## 2. 模块级复用与迁移映射表

### 2.1 直接继承自 `AgentForge`

| 原模块路径 | 复用方式 | 改造说明 |
| :--- | :--- | :--- |
| `core/markers.ts`、`core/errors.ts`、`core/env.ts` | **直接复用** | 托管块指纹、错误码体系（冲突码 3）、环境探测直接保留 |
| `infra/fsutil.ts`、`infra/host.ts`、`infra/real-host.ts`、`infra/ui.ts` | **直接复用** | 原子写入、跨平台目录锁（含 WSL2 `pidSpaceIdOf`）、LF 归一化、终端 UI |
| `core/adapters/*`（`loader/projector/resolve/containment/gate`） | **扩展复用** | 在现有 `claude`/`codex`/`pi`/`opencode` 基础上，新增 `agy`、`qoder`、`trae` 三个适配器 + `.git/info/exclude` 写入器 |
| `core/learning/scoring.ts`、`similarity.ts`、`store.ts` | **融合复用** | 保留 6 信号打分、时间衰减（30/90/180 天）、CJK trigram 判重，作为 `distill` 后的质量过滤引擎 |
| `core/doctor/*` | **扩展复用** | 增加 `package.json` 脚本真实性检查、Junction 有效性检查、外部知识源 hash 滞后检测 |
| `schema/profile.ts`、`schema/learning.ts`、`schema/manifest.ts` | **扩展复用** | 新增 `hub.yaml`、`machine.local.yaml` 与 `profile.extends` 三层继承 Schema |

### 2.2 移植自 `EvoKit v3`

| 原模块路径 | 复用方式 | 改造说明（JS → TS） |
| :--- | :--- | :--- |
| `harvest/adapters.js` | **核心移植** | 移植 11 源会话日志发现与解析器（重点覆盖 Claude、Codex zstd、Pi、Qoder、Trae），补充 **Antigravity (`agy`)** 轨迹解析器（`<appDataDir>/brain/*/transcript.jsonl`） |
| `redact.js` | **核心移植** | 移植采集前置脱敏正则与脱敏策略，补充南网/公司内网 IP 与自定义敏感词脱敏规则 |
| `distill.js` + `agents-cli.js` | **核心移植** | 移植“外委本机 CLI 提纯”执行器，支持选择 `claude`/`codex`/`pi`/`agy` 作为提纯模型，输出统一 Zod 校验的 `.pending/` 卡片 |
| `cluster.js` + `knowledge-cards.js` | **核心移植** | 移植双时态字段（`validFrom`/`validUntil`）、`.pending/` 状态机与 `forge` 聚簇生成 `SKILL.md` 逻辑 |
| `syncers.js`（Junction 逻辑） | **精华抽取** | 抽取 Windows `junction` 创建/校验/重建逻辑，合入 `AgentHub` 的 `SkillLinker` |
| `schedule/*` | **可选延后** | 定时自动 `harvest` 任务封装，放在 M2 后期或通过系统定时任务/Agent `/schedule` 触发 |

### 2.3 复用自 `jenkins-config`

| 资产 | 复用方式 |
| :--- | :--- |
| 7 大客户端 MCP 配置路径与键名矩阵（`mcpServers` vs `mcp_servers` vs `servers`，`env` vs `environment`，TOML vs JSON） | 直接沉淀为 `AgentHub` 的 `core/mcp/client-matrix.ts`，一次写对所有客户端 MCP 投影 |

---

## 3. 重叠能力的收敛决策

| 重叠点 | `AgentForge` 原做法 | `EvoKit v3` 原做法 | 合并后的统一决策 |
| :--- | :--- | :--- | :--- |
| **经验录入来源** | 手动 `learn --file -` + Codex hook | 11 源定时/手动 `harvest` 扫会话日志 | **双入口汇入同一 `.pending/`**：支持 `learn harvest`（自动扫多端）和 `learn add`（手动/hook 实时录） |
| **经验存储位置** | `.agentforge/learnings/`（单项目） | `~/.evokit/knowledge/`（全局单根） | **草稿放本机 `.pending/`，晋升进双 Hub**：审核通过后按域写入 `ai-hub-personal` 或 `ai-hub-company` 对应 Profile，天然 Git 版本化 |
| **Skills 分发方式** | 实体 Copy | Windows Junction 软链 | **默认 Junction（实时生效）+ 自动 Copy 降级**（WSL2/不支持场景），由 `machine.local.yaml` 控制 |
| **规则同步保护** | Marker 指纹 + 事务回滚 | `evokit-managed` 托管块 | **统一采用 `AgentForge` 事务化 Marker 内核**（更严谨、支持回滚与冲突退出码） |

---

## 4. `EvoKit` 与现有资产的平滑迁移计划

1. **并行过渡期（M0 ~ M2）**：不删除原 `EvoKit` 与 `AgentForge` 仓库，保持原样可随时对照；所有新开发在 `AgentHub`（或 `AgentForge` 新分支）进行。
2. **数据迁移脚本（M3）**：
   - 将 `~/.evokit/knowledge/` 已有卡片与 `.evokit/knowledge/` 历史卡片导入 `.pending/`，走一次 `ahub learn review` 归入 `ai-hub-personal` 或 `ai-hub-company`。
   - 将 `~/.agents/skills/` 中的 `daily-report`、`pms-element-ui`、`pms-knowledge-updater` 分别迁入 `ai-hub-personal/skills/` 与 `ai-hub-company/skills/`，原位置由 `ahub sync` 自动接管为 Junction。
3. **退役归档（M3 验收后）**：确认 `ahub` 全流程跑通 1 周无回退后，将 `EvoKit` 标记归档（只读保留）。
