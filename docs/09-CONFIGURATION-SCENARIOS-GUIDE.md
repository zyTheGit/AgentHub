# 09 — AgentHub 配置场景全景指南（Configuration Scenarios Guide）

本文档针对 AgentHub 的三层 SoT 架构（System Layer 0、Profile Layer 1、Overlay Layer 2），梳理五类高频实战配置场景，提供标准配置结构、代码示例及运维操作流。

> **安全与通用性约定**：文档内所有示例均使用 `<AGENT_HUB_HOME>`、`<PROJECT_PATH>`、`${ENV_VAR}` 等中立占位符，不包含任何个人或特定机器绝对路径。

---

## 目录

- [一、配置分层全景与解析原理](#一配置分层全景与解析原理)
- [二、场景 1：系统级通用能力配置（System Scope）](#二场景-1系统级通用能力配置system-scope)
  - [1.1 跨平台中立通用规则（Rules）](#11-跨平台中立通用规则rules)
  - [1.2 系统级 Skill 挂载：方式 A（纯资产归位）vs 方式 B（跨域引用）](#12-系统级-skill-挂载方式-a纯资产归位vs-方式-b跨域引用)
  - [1.3 系统级通用 MCP 与 Agent 角色](#13-系统级通用-mcp-与-agent-角色)
- [三、场景 2：个人项目开发配置（Personal Hub）](#三场景-2个人项目开发配置personal-hub)
  - [2.1 工程基线继承与敏捷工作流](#21-工程基线继承与敏捷工作流)
  - [2.2 单项目薄覆盖（Overlay）](#22-单项目薄覆盖overlay)
- [四、场景 3：企业/公司级项目隔离配置（Company Hub）](#四场景-3企业公司级项目隔离配置company-hub)
  - [3.1 物理与逻辑单向隔离红线](#31-物理与逻辑单向隔离红线)
  - [3.2 企业业务专属 Skill 与私有 MCP 局部授权](#32-企业业务专属-skill-与私有-mcp-局部授权)
- [五、场景 4：多端客户端扩展与映射（custom-targets.yaml）](#五场景-4多端客户端扩展与映射custom-targetsyaml)
  - [4.1 单文件模式（如 .cursorrules）](#41-单文件模式如-cursorrules)
  - [4.2 目录分段模式（如 .cursor/rules/*.mdc）](#42-目录分段模式如-cursorrulesmdc)
- [六、场景 5：换机初始化、投影同步与学习闭环](#六场景-5换机初始化投影同步与学习闭环)
  - [5.1 换机与项目注册](#51-换机与项目注册)
  - [5.2 投影同步与诊断（Sync & Doctor）](#52-投影同步与诊断sync--doctor)
  - [5.3 会话反哺与规则沉淀（Learn 闭环）](#53-会话反哺与规则沉淀learn-闭环)

---

## 一、配置分层全景与解析原理

AgentHub 采用正交分层体系，确保用户级全局与项目级配置各司其职，杜绝上下文双投与冗余：

```
┌─────────────────────────────────────────────────────────────┐
│ Layer 0: System Scope (全局底座 / 未纳管目录 / 通用 CLI)      │
│   Source: system/ (或 personal/global)                      │
│   Content: 中立核心习惯 00-core-habits.md、全局通用 Skill/MCP │
└──────────────────────────────┬──────────────────────────────┘
                               │ 正交隔离（零双投，同源差集去重）
┌──────────────────────────────▼──────────────────────────────┐
│ Layer 1: Profile (技术栈基线，通过 extends 链式继承)         │
│   Source: personal/profiles/* 或 company/profiles/*         │
│   Content: 单文件上限、测试驱动、特定语言规范（uv/biome）     │
└──────────────────────────────┬──────────────────────────────┘
                               │ 单仓覆盖（增量覆写）
┌──────────────────────────────▼──────────────────────────────┐
│ Layer 2: Overlay (单项目薄覆盖)                              │
│   Source: personal/overlays/<proj> 或 company/overlays/     │
│   Content: overlay.yaml (覆盖 profile/targets/mcp) + md     │
└─────────────────────────────────────────────────────────────┘
```

---

## 二、场景 1：系统级通用能力配置（System Scope）

系统级配置跨越所有身份（个人/公司）与所有目录生效，是各 AI 客户端的全局底座。

### 1.1 跨平台中立通用规则（Rules）

系统规则位于 `system/rules/`，必须遵循**中立、跨平台、无本机特有路径**原则。

**配置示例 (`system/profile.yaml`)**：
```yaml
id: system
description: "系统级全局通用层（跨场景、跨身份生效的纯净通用底座）"
rules:
  - "00-core-habits.md"
skills: []
mcp: []
agents: []
```

**编写规范 (`system/rules/00-core-habits.md`)**：
- **跨平台识别**：禁止假定宿主一定是 Windows 或 macOS，执行命令前需识别当前 OS 与 Shell。
- **换行与编码**：统一采用 UTF-8（无 BOM）+ LF，仅 `.bat`/`.cmd` 例外使用 CRLF。
- **高危红线**：未经显式指令严禁擅自 Git 提交或执行丢弃未提交改动的命令（`reset --hard` 等）。

---

### 1.2 系统级 Skill 挂载：方式 A（纯资产归位）vs 方式 B（跨域引用）

当需要让某个 Skill（如 `daily-report`）在所有终端全局可用时，支持两种配置方式：

#### 方式 A：纯系统级资产归位（架构最正交）
将 Skill 物理目录放置于 `system/skills/` 下，实现完全自包含。
- **目录结构**：
  ```text
  system/
  ├── profile.yaml
  ├── rules/00-core-habits.md
  └── skills/
      └── daily-report/
          ├── SKILL.md
          └── scripts/
  ```
- **配置 (`system/profile.yaml`)**：
  ```yaml
  skills:
    - "daily-report"   # 默认解析自当前 hub (system)
  ```
- **适用场景**：公共通用的自动化能力，不带有强烈的个人特定目录依赖。

#### 方式 B：跨 Hub 引用个人资产（资产保留在 personal）
若 Skill 包含个人专属脚本或敏感偏好，希望实体留在 `personal/skills/`，但在全局端自动挂载。
- **目录结构**：
  ```text
  personal/skills/daily-report/    # 实体保留在 personal
  system/profile.yaml             # 跨命名空间挂接
  ```
- **配置 (`system/profile.yaml`)**：
  ```yaml
  skills:
    - "personal:daily-report"     # 显式带 personal: 命名空间
  ```
- **适用场景**：资产集中在个人私有仓，但期望在所有客户端获得全局访问权。

---

### 1.3 系统级通用 MCP 与 Agent 角色

在 `system/profile.yaml` 中配置全局可用的 MCP 服务与自定义 Agent 角色：

```yaml
id: system
rules:
  - "00-core-habits.md"
skills:
  - "personal:daily-report"
agents:
  - "general-researcher"        # 指向 system/agents/general-researcher.md
mcp:
  - "filesystem-workspace"      # 引用全局通用安全 MCP
```

---

## 三、场景 2：个人项目开发配置（Personal Hub）

个人项目关注工程敏捷性、单文件体积控制与快速验证。

### 2.1 工程基线继承与敏捷工作流

个人 Profile 采用组合式设计：

1. **`personal-base`** (`personal/profiles/personal-base/profile.yaml`)：
   ```yaml
   id: personal-base
   description: "个人工程基线（代码行数 ≤500 行、确定性脚本优先）"
   rules:
     - "10-personal-engineering"
   ```
2. **`personal-dev`** (`personal/profiles/personal-dev/profile.yaml`)：
   ```yaml
   id: personal-dev
   description: "通用语言开发栈（Python uv / TS Biome）"
   extends:
     - "personal:personal-base"
     - "personal:engineering-workflow"
   rules:
     - "python-uv"
     - "ts-node-biome"
   ```

---

### 2.2 单项目薄覆盖（Overlay）

当具体项目有特殊需求（如需要额外规则、或仅在该项目挂载某 MCP）时，在 `personal/overlays/<project-name>/` 下配置：

**`overlay.yaml` 示例**：
```yaml
hub: personal
profile: personal-dev          # 可按需覆写基础 Profile
targets:                       # 可按需局部裁剪分发目标
  - agy
  - qoder
mcp:
  - "sqlite-local-cache"       # 仅本单仓启用的 MCP
```

**`overlay.md` 示例**：
```markdown
# 业务上下文与局部约束
- 本仓库负责数据清洗中间件。
- 关键约束：所有批处理接口单次入库上限为 500 条。
```

---

## 四、场景 3：企业/公司级项目隔离配置（Company Hub）

涉及商业机密、私有内网环境时，必须保障域安全隔离。

### 3.1 物理与逻辑单向隔离红线

- **Fail-Closed 校验**：`personal` 仓严禁引用 `company` 域的任何资源；系统级 `system` 亦严禁挂接 `company` 资源。
- **零凭据硬编码**：公司数据库连接、Token 必须通过 `${COMPANY_DB_PASSWORD}` 环境变量占位，严禁写入代码或 YAML。

---

### 3.2 企业业务专属 Skill 与私有 MCP 局部授权

公司项目通常需要绑定内网开发规范与专属业务 Skill：

**项目配置绑定 (`.local/machine.local.yaml`)**：
```yaml
projects:
  acme-biz-plan-web:
    hub: company
    path: <WORK_DIR>/acme-biz-plan-web
    profile: company-fe-subapp
    targets:
      - agy
      - qoder-cn
    git_exclude: true          # 将投影文件自动加入 .git/info/exclude，不污染企业 Git
```

**局部专属 MCP 挂载 (`company/overlays/acme-biz-plan/overlay.yaml`)**：
```yaml
hub: company
profile: company-be-java
mcp:
  - "mysql-acme-plan"          # 仅限该项目使用的企业数据库只读查询 MCP
```

---

## 五、场景 4：多端客户端扩展与映射（custom-targets.yaml）

当使用 Cursor、Windsurf、Zed 等尚未内置硬编码支持的 Agent 工具时，通过根目录 `custom-targets.yaml` 免编译声明：

### 4.1 单文件模式（如 .cursorrules）

将所有规则聚合为单文件输出：

```yaml
targets:
  cursor:
    description: "Cursor IDE"
    rules:
      single_file: ".cursorrules"
    mcp:
      path: ".cursor/mcp.json"
      format: "json_mcp_servers"
    skills_dir: ".cursor/skills"
```

### 4.2 目录分段模式（如 .cursor/rules/*.mdc）

将各条规则保持独立文件，并指定 `.mdc` 后缀透传触发元数据：

```yaml
targets:
  cursor-modular:
    description: "Cursor 模块化规则目录模式"
    rules:
      dir: ".cursor/rules"
      ext: ".mdc"
    mcp:
      path: ".cursor/mcp.json"
      format: "json_mcp_servers"
    skills_dir: ".cursor/skills"
```

---

## 六、场景 5：换机初始化、投影同步与学习闭环

### 5.1 换机与项目注册

1. 克隆配置仓：
   ```bash
   git clone <your-git-repo> <AGENT_HUB_HOME>
   ```
2. 建立本地环境配置（`.local/machine.local.yaml`）：
   配置本机路径映射、全局客户端目标（如 `agy`, `qoder`, `claude`）及已有项目映射。
3. 注册新项目：
   ```bash
   ahub project add my-project --path <PROJECT_DIR>/my-project --hub personal --profile personal-dev
   ```

---

### 5.2 投影同步与诊断（Sync & Doctor）

日常配置变更后的投影与健康检查命令：

```powershell
# 1. 模拟预览：检查是否有冲突或未预期变更
ahub sync --all --dry-run

# 2. 正式全量同步：将 Rules、Skills、MCP 投影至各目标
ahub sync --all

# 3. 诊断审计：检查软链状态、重复定义及隔离性
ahub doctor --all
```

---

### 5.3 会话反哺与规则沉淀（Learn 闭环）

从日常 AI 会话中自动提取经验，防止遗忘：

```powershell
# 1. 增量采集最近 7 天的 Agent 对话
ahub learn harvest --since 7d

# 2. AI 萃取与模式识别（生成待审规则卡）
ahub learn distill

# 3. 交互式复审经验并合并入库
ahub learn review

# 4. 再次同步让新规则生效
ahub sync --all
```
