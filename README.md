# AgentHub (`ahub`)

> 跨 AI 编码客户端（Claude / Codex / Pi / Antigravity / Qoder / Trae 等）的规范同步、经验学习与技能分发平台。

一处维护规范，多处秒级更新；物理隔离个人与公司资产；支持免编译通过配置扩展任意新 Agent。

---

## 安装与运行

### 方式 1：全局安装（推荐）

```bash
npm install -g @zythegit/agent-hub

# 验证安装
ahub --version
# 或
agent-hub --version
```

### 方式 2：免安装直接执行（npx）

```bash
npx @zythegit/agent-hub sync --all
```

### 方式 3：从源码本地构建

```bash
git clone https://github.com/zyTheGit/AgentHub.git
cd AgentHub
npm install
npm run build
npm link
```

---

## 常用命令速查

| 全称命令 | 说明 | 行业常用简写 / 别名 |
| :--- | :--- | :--- |
| `ahub sync --all` | 一键同步全部项目规则与技能 (日常最高频) | `ahub sync -a` / `ahub s` |
| `ahub sync <项目名>` | 仅同步指定的一个项目 | `ahub s <项目名>` |
| `ahub doctor` | 全项目健康体检与配置巡检 | `ahub d` |
| `ahub project list` | 列出当前已纳管的所有项目 | `ahub project ls` |
| `ahub project add <路径>` | 纳管新项目并自动侦测技术栈 | - |
| `ahub remove <项目名> -c` | 快捷解绑项目并安全清理投影生成物 | `ahub rm <项目名> -c` |
| `ahub project remove <项目名> -c` | 解绑项目并安全清理投影生成物 | `ahub project rm <项目名> -c` |
| `ahub hub remove <hub> -c` | 按 Hub (`personal\|company\|all`) 批量解绑并清理投影 | `ahub hub rm <hub> -c` |
| `ahub learn harvest` | 增量脱敏采集多工具近期会话日志 | - |
| `ahub learn distill` | 提纯会话日志为待审经验卡 | - |
| `ahub learn review` | 终端交互式逐条审核经验卡 | - |
| `ahub learn review --auto` | 免交互自动批量审核 (高分晋升, 低分丢弃) | - |
| `ahub learn remove <card-id>` | 从 `.local/pending/` 直接删除指定待审经验卡 | `ahub learn rm <card-id>` |

> 📌 **命令设计原则**：遵循 CLI 行业惯例（如 `git` / `npm` / `docker` / `kubectl`），**文档与帮助全面优先呈现语义明确的全称命令**；仅提供标准动词缩写（如 `list` -> `ls`、`remove` -> `rm`、`--all` -> `-a`），杜绝反直觉的生硬连环缩写。

---

## 核心工作流

### 1. 初始化（首次使用或换机迁移）
```bash
# 首次使用：初始化双 Hub 结构与本机映射
ahub hub init

# 换新电脑：克隆 SoT 仓库后一键重建路径映射与全端软链
ahub hub restore
```

### 2. 纳管新项目
```bash
# 自动检测技术栈（Vue/Spring Boot/TS/Python），自动绑定对应 Profile 与生成覆盖层模版
ahub project add /path/to/project

# 触发首次同步
ahub sync
```

### 3. 会话经验学习闭环
```bash
# 1. 增量采集并强制脱敏 (Token/密码/凭据)
ahub learn harvest --since 7d

# 2. 提纯为经验待审卡片 (存入 .local/pending/)
ahub learn distill

# 3. 审核卡片（支持终端交互确认，或基于置信度一键自动批量处理）
ahub learn review --auto

# 4. 同步至各端生效
ahub sync --all
```

### 4. 项目解绑与整包卸载
```bash
# 方式 A：仅解绑项目，保留项目中的现有文件（支持顶层快捷命令 remove/rm 或 project remove）
ahub remove <项目名>

# 方式 B：解绑并安全清理（剥离托管块，清理生成目录、项目级 MCP 投影与状态指纹）
# （你在托管块与受管 MCP 键之外手写的内容 100% 完好保留！）
ahub remove <项目名> --clean
# 等同于: ahub project remove <项目名> --clean

# 方式 C：换公司/按 Hub 整包卸载（解绑关联项目，清理项目与全局软链/MCP 投影，保留 SoT 源码目录）
ahub hub remove company --clean
```

---

## 免代码扩展新 Agent 工具

如需支持新出的人工智能编码工具（例如 Cursor、Windsurf 等），无需修改源码或重新编译，直接在配置根目录的 `custom-targets.yaml` 中声明：

```yaml
targets:
  cursor:
    description: "Cursor IDE"
    rules:
      single_file: ".cursorrules"
    mcp:
      path: ".cursor/mcp.json"
    skills_dir: ".cursor/skills"
```

保存后直接执行 `ahub sync --all` 即可全局自动生效。

---

## 跨平台说明

- **Windows**：技能通过 Directory Junction (`mklink /J`) 软链分发，改一处处处实时生效，免管理员权限。
- **macOS / Linux**：自动采用原生 Symbolic Link (`ln -s`)。
- **受限环境**：自动降级为带哈希校验的实体拷贝。
