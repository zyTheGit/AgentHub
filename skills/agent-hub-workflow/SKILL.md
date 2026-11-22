---
name: agent-hub-workflow
description: "统一管理个人与公司项目的双层 AI 规范、自动学习、审核晋升、全端同步与公司域卸载（AGY/Qoder/Claude/Codex/Pi/Trae）。当用户提到初始化规范库、纳管新项目、双层同步、旧仓清理迁移、收割会话踩坑、审核晋升经验、健康体检、单库换机还原或卸载公司域时使用。"
---

# AgentHub 统一工作流技能

通过单一 CLI（`ahub`）驱动「**双层正交配置（System Scope ∩ Project Scope = ∅）→ 经验收集审核 → 一处调整多端同步**」闭环，严格隔离 `personal` 与 `company` 双域资产。

## 核心红线

- **严禁串库与跨域泄漏**：系统级（`personal/global/`）仅承载中立通用个人习惯与工具，严禁混入公司业务词条、内网 IP、私服配置或项目型 MCP；`company` 资产只能投影至对应公司项目目录内。
- **双层单槽位零重复**：常驻项目规则唯一写入 `<project>/AGENTS.md` 托管块，模块化 `rules/` 目录仅放 `activation: scoped` 条件规则；已上提系统级的通用 Skills 不再重复挂载到项目。
- **严格尊重 `machine.local.yaml` 生效边界**：日常执行 `advise` / `sync` 或语义去重时，严格以 `machine.local.yaml` 当前启用项目与目标端为唯一边界；严禁在未获用户明确确认前将 `overlays/` 中未注册的历史项目补回 `machine.local.yaml`（仅在用户明确要求全库盘点或换机恢复时使用 `--include-overlays`）。
- **严禁绕过审核**：`learn harvest` / `distill` 产出的经验须留在 `.local/pending/`，经用户确认后再晋升。
- **严禁污染公司 Git**：公司项目投影统一由 `ahub sync` 维护于 `.git/info/exclude`，勿手改团队共享 `.gitignore`。
- **冲突与预算不硬覆**：遇退出码 `3`（手改托管块冲突）或单规则文件超 `24KB` 阻断时，先向用户展示 diff / 拆分建议，不擅自加 `--force`。

## 根目录解析优先级（`--home`）

1. 命令行参数：`--home <path>`（最高优先级）
2. 环境变量：`AGENT_HUB_HOME`
3. 本机引导文件：`~/.config/agent-hub/bootstrap.json` 中的 `{"home": "<AGENT_HUB_HOME>"}`
4. 默认回退路径：`~/.config/agent-hub`（支持 `AGENT_HUB_CONFIG_ROOT` 覆盖）

## 标准场景速查

### 1. 初始化与换机单库还原
```bash
# 首次初始化双 Hub 骨架与本机 machine.local.yaml
ahub hub init --home <AGENT_HUB_HOME>

# 换新电脑还原（支持仅克隆 personal 单库）：重建映射、自动执行 sync --system 并汇总缺失 ${ENV_VAR}
ahub hub restore --home <AGENT_HUB_HOME>
```

### 2. 纳管新项目、配置预检、旧仓迁移与双层同步
```bash
# 只读配置预检（默认严格仅扫描 machine.local.yaml 已配置项目，定位跨层/手写重复提示词）
ahub advise
ahub advise <项目名或路径>
ahub advise --json                    # 输出当前启用项目的结构化报告，供 Agent 做语义去重
ahub advise --json --include-overlays # 全库盘点/换机排查时额外附带 Hub 未注册的 overlays/

# 纳管新项目并同步单项目（若系统级已漂移，末尾自动提示运行 sync --system）
ahub project add <项目路径> --hub company --profile <profile-id>
ahub sync <项目名>

# 日常同步：默认「系统级 + 全部项目」；也可按层单独同步
ahub sync                     # 等同 ahub sync --all
ahub sync --system            # 仅系统级（兼容别名 -g / --global-only）
ahub sync --projects-only     # 仅项目级，不触碰用户主目录

# 旧仓升级迁移：先 Dry-Run 核对历史托管残留命中依据，确认后执行精准回收
ahub sync --prune-legacy --dry-run
ahub sync --prune-legacy
```

### 3. 自动学习闭环（收割 → 提纯 → 审核晋升 → 同步）
```bash
ahub learn harvest --since 7d
ahub learn distill
ahub learn review             # 或 --auto 按置信度批量处理
ahub sync                     # 同步双层配置至全部客户端生效
```

> 会话中临时录入单条踩坑时，优先用 stdin 管道规避 Windows 中文乱码：
> `ahub learn add --file - --scope company`

### 4. 健康体检与门禁巡检
```bash
# 巡检双层 SHA-256 漂移、重复注入、22KB/24KB 与 Token 预算、域隔离审计及待审卡片
ahub doctor --all
ahub doctor --json
```

### 5. 项目解绑、一键卸载公司域与删卡
```bash
# 解绑单项目并按 Manifest 精确清理（托管块外手写内容与非托管技能完好保留）
ahub remove <项目名> --clean

# 一键卸载公司域：先预览影响面，确认后清理投影/状态/待审卡并执行系统级跨域复检
ahub hub detach company --dry-run
ahub hub detach company

# 按 Hub 批量解绑或删除指定待审经验卡
ahub hub remove company --clean
ahub learn remove <card-id>
```

## Skill 编写核心红线

- **渐进式披露与 frontmatter**：`SKILL.md` ≤ 120 行且 `name === 目录名`、`description` 非空；详细参考拆至 `references/*.md`（≤ 200 行），确定性逻辑下沉 `scripts/`。
- **凭据外置与编码统一**：严禁硬编码本机路径、内网 IP 或明文密钥，一律用 `${ENV_VAR}`；全文件采用 UTF-8（无 BOM）+ LF。
