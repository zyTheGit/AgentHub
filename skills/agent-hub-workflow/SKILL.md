---
name: agent-hub-workflow
description: "统一管理个人与公司项目的 AI 规范、自动学习、审核晋升与全端同步（Claude/Codex/Pi/AGY/Qoder/Trae）。当用户提到初始化规范库、纳管新项目、收割会话踩坑、审核晋升经验、同步全部项目规范、检查配置漂移、换电脑还原配置时使用。"
---

# AgentHub 统一工作流技能

通过单一 CLI（`ahub`）驱动「**一处收集 → 审核晋升 → 一处调整 → 多处同步**」闭环，严格隔离个人资产（`ai-hub-personal`）与公司资产（`ai-hub-company`）。

## 核心红线

- **严禁串库**：公司内网地址、私服配置、业务域术语只能晋升到 `ai-hub-company`，绝不写入 `ai-hub-personal`。
- **严禁绕过审核**：`learn harvest` / `learn distill` 产出的经验必须留在 `.pending/`，经用户确认后再执行晋升。
- **严禁污染公司 Git**：公司项目的投影文件统一由 `ahub sync` 托管在 `.git/info/exclude`，不要手动修改团队共享 `.gitignore`。
- **冲突不强覆**：若 `ahub sync` 返回退出码 `3`（手改冲突），先向用户展示 diff 确认，不要擅自加 `--force`。

## 标准场景速查

### 1. 初始化与换机还原
```bash
# 首次初始化个人库、公司库与本机 machine.local.yaml
ahub hub init

# 换新电脑：克隆 SoT 仓库后一键重建路径映射、Junction 与全端配置
ahub hub restore
```

### 2. 纳管新项目（自动识别技术栈并绑定 Profile）
```bash
ahub project add <项目绝对路径> --hub company --profile company-fe-subapp
ahub sync <项目名>
```

### 3. 自动学习闭环（收割 → 提纯 → 审核晋升 → 同步）
```bash
# 第 1 步：多端增量收割（自动脱敏）并提纯至 .pending/
ahub learn harvest --since 7d
ahub learn distill

# 第 2 步：交互式审核晋升（由用户决定归属 personal/company 或锻造 Skill）
ahub learn review

# 第 3 步：一键同步到全部关联项目与 7 端客户端
ahub sync --all
```

> 在会话中临时记录单条踩坑时，优先用 stdin 管道避免 Windows 中文乱码：
> `ahub learn add --file - --scope company`

### 4. 日常巡检与防漂移
```bash
# 检查配置漂移、无效脚本引用、失效 Junction 与 pms-element-ui 源文档变更
ahub doctor --all
```

## 详细参考

- 架构与 7 端适配矩阵：见 [02-ARCHITECTURE.md](../../docs/02-ARCHITECTURE.md)
- Skill 编写红线与目录规范：见 [04-SKILLS-SPEC.md](../../docs/04-SKILLS-SPEC.md)
