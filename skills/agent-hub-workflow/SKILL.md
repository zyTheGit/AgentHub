---
name: agent-hub-workflow
description: "统一管理个人与公司项目的 AI 规范、自动学习、审核晋升与全端同步（Claude/Codex/Pi/AGY/Qoder/Trae）。当用户提到初始化规范库、纳管新项目、收割会话踩坑、审核晋升经验、同步全部项目规范、检查配置漂移、换电脑还原配置时使用。"
---

# AgentHub 统一工作流技能

通过单一 CLI（`ahub`）驱动「**一处收集 → 审核晋升 → 一处调整 → 多处同步**」闭环，严格隔离个人资产（`personal`）与公司资产（`company`）。

## 核心红线

- **严禁串库**：公司内网地址、私服配置、业务域术语只能晋升到 `company`，绝不写入 `personal`。
- **严禁绕过审核**：`learn harvest` / `learn distill` 产出的经验必须留在 `.local/pending/`，经用户确认后再执行晋升。
- **严禁污染公司 Git**：公司项目的投影文件统一由 `ahub sync` 托管在 `.git/info/exclude`，不要手动修改团队共享 `.gitignore`。
- **冲突不强覆**：若 `ahub sync` 返回退出码 `3`（手改冲突），先向用户展示 diff 确认，不要擅自加 `--force`。

## 根目录解析与 --home 说明

CLI 按以下 4 级优先级确定 AgentHub 根目录（SoT）：
1. 命令行显式指定：`--home <path>`（最高优先级）
2. 环境变量：`AGENT_HUB_HOME`
3. 机器全局配置：`~/.config/agent-hub/bootstrap.json` 中的 `{"home": "<AGENT_HUB_HOME>"}`
4. 默认回退路径：`~/.config/agent-hub`（支持 `AGENT_HUB_CONFIG_ROOT` 覆盖）

## 标准场景速查

### 1. 初始化与换机还原
```bash
# 首次初始化双 Hub 骨架与本机 machine.local.yaml
ahub hub init --home <AGENT_HUB_HOME>

# 换新电脑：克隆 SoT 仓库后一键重建路径映射、Junction 与全端配置
ahub hub restore --home <AGENT_HUB_HOME>
```

### 2. 纳管新项目（自动识别技术栈并绑定 Profile）
```bash
ahub project add <项目绝对路径> --hub company --profile company-fe-subapp
ahub sync <项目名>
```

### 3. 自动学习闭环（收割 → 提纯 → 审核晋升 → 同步）
```bash
# 第 1 步：多端增量收割（自动脱敏）并提纯至 .local/pending/
ahub learn harvest --since 7d
ahub learn distill

# 第 2 步：交互式审核晋升（由用户决定归属 personal/company 或锻造 Skill）
ahub learn review

# 第 3 步：一键同步到全部关联项目与 6 个内置客户端（及 custom-targets.yaml 扩展目标）
ahub sync --all
```

> 在会话中临时记录单条踩坑时，优先用 stdin 管道避免 Windows 中文乱码：
> `ahub learn add --file - --scope company`

### 4. 日常巡检与防漂移
```bash
# 检查配置漂移、无效脚本引用、失效 Junction、pms-element-ui 源文档变更与待审卡片
ahub doctor --all
```

### 5. 解绑项目、卸载 Hub 与删除待审卡片
```bash
# 解绑单个项目并清理托管块、生成目录、项目级 MCP 投影与状态指纹（保留 Hub 内 overlays）
ahub remove <项目名> --clean

# 换公司/整包卸载：批量解绑关联项目、清理项目与全局软链/MCP 投影（安全保留 SoT 源码目录）
ahub hub remove company --clean

# 从 .local/pending/ 直接删除指定待审经验卡
ahub learn remove <card-id>
```

## Skill 编写核心红线

- 渐进式披露：`SKILL.md` ≤ 120 行，`references/*.md` ≤ 200 行，确定性逻辑下沉到 `scripts/`。
- 配置与凭据外置：严禁硬编码本机绝对路径、IP 或明文凭据；一律使用环境变量或 `${ENV_VAR}`。
- 跨平台编码免疫：脚本显式声明 UTF-8 stdio 与文件读写编码，产物统一使用 UTF-8 + LF。
