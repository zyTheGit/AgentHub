# AgentHub (`ahub`)

> 跨 AI 编码客户端（Antigravity / Qoder / Claude / Codex / Pi / Trae 等）的双层规范投影、经验学习与技能分发平台。

系统级与项目级双层正交零双投；Always-On 单槽位消除重复上下文；物理隔离个人（`personal`）与公司（`company`）双域资产；支持免编译配置扩展任意新客户端及变体。

> 📘 **深入设计文档与复制即用示例**：
> - 🔰 **从零上手与配置实战指南**：[docs/10-DIRECTORY-STRUCTURE-AND-CONFIGURATION-GUIDE.md](./docs/10-DIRECTORY-STRUCTURE-AND-CONFIGURATION-GUIDE.md)（★ **新手必读**：目录结构、文件职责与日常 6 大配置场景保姆级修改指南）
> - 五大实战配置场景全景指南（含跨 Hub 挂载、个人与公司隔离）：[docs/09-CONFIGURATION-SCENARIOS-GUIDE.md](./docs/09-CONFIGURATION-SCENARIOS-GUIDE.md)
> - 双层 SoT 配置、产物对照与端到端命令流：[docs/07-BEST-PRACTICES-EXAMPLES.md](./docs/07-BEST-PRACTICES-EXAMPLES.md)
> - 架构技术设计与数据模型：[docs/02-ARCHITECTURE.md](./docs/02-ARCHITECTURE.md)
> - 系统与项目双层正交 PRD：[docs/06-SYSTEM-AND-PROJECT-SCOPE-PRD.md](./docs/06-SYSTEM-AND-PROJECT-SCOPE-PRD.md)

---

## 安装与运行

### 方式 1：全局安装（推荐）

```bash
npm install -g @zythegit/agent-hub

# 验证安装（支持全套别名：-v, -V, --version, version, v）
ahub -v
# 或
agent-hub -v
```

### 方式 2：免安装直接执行（npx）

```bash
npx @zythegit/agent-hub sync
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

| 全称命令 | 说明 | 常用简写 / 别名 |
| :--- | :--- | :--- |
| `ahub sync` / `ahub sync --all` | **默认先同步系统级（Layer 0），再同步全部项目** | `ahub s` / `ahub sync -a` |
| `ahub sync --system` | 仅同步系统级配置（Rules / Skills / Agents / System MCP） | `ahub sync -g` / `--global-only` |
| `ahub sync --projects-only` | 仅批量同步所有项目，不触碰用户主目录 | - |
| `ahub sync <项目名>` | 仅同步指定单个项目（系统级漂移时末尾提示） | `ahub s <项目名>` |
| `ahub sync --prune-legacy --dry-run` | 升级迁移：预览并按特征清理历史托管残留（绝不误伤非托管资产） | - |
| `ahub advise [项目或路径]` | 只读预检技术栈与配置，智能定位跨层重复提示词 | `ahub adv` |
| `ahub doctor` | 全量健康体检（双层漂移、重复注入、24KB/Token 预算与域隔离审计） | `ahub d` |
| `ahub hub restore` | 新机还原本机映射（支持纯 `personal` 单库）并自动同步系统级 | - |
| `ahub hub detach company --dry-run` | 一键卸载公司域预览（含投影/状态清理、跨域复检与 AGY 提醒） | - |
| `ahub project list` | 列出当前已纳管的所有项目 | `ahub project ls` |
| `ahub project add <路径>` | 纳管新项目并自动侦测技术栈 | - |
| `ahub remove <项目名> --clean` | 解绑项目并按 Manifest 精确清理投影与状态指纹 | `ahub rm <项目名> -c` |
| `ahub hub remove <hub> --clean` | 按 Hub（`personal\|company\|all`）批量解绑并清理投影 | `ahub hub rm <hub> -c` |
| `ahub template list` | 列出所有内置标准配置模板（overlay/profile/mcp/rule 等） | `ahub tpl ls` |
| `ahub template show <type>` | 在终端直接输出指定配置规范模板（支持管道重定向） | `ahub tpl show` / `tpl cat` |
| `ahub template new <type> [路径]` | 快捷在指定路径生成规范配置文件模板（自带 `-f` 防覆写保护） | `ahub tpl new` / `tpl create` |
| `ahub learn harvest` / `distill` / `review` | 增量脱敏采集会话 → 提纯待审卡片 → 交互或 `--auto` 审核晋升 | - |
| `ahub learn remove <card-id>` | 从 `.local/pending/` 删除指定待审经验卡 | `ahub learn rm <card-id>` |
| `ahub version` | 查看当前 AgentHub CLI 版本号 | `ahub v` / `-v` / `-V` |

> 📌 **命令设计原则**：遵循 CLI 行业惯例，文档与帮助优先展示语义明确的全称命令，辅以标准动词/参数缩写（如 `sync` → `s`、`doctor` → `d`、`list` → `ls`、`remove` → `rm`、`template` → `tpl`）。

---

## 核心工作流

> 💡 **不知道如何编写或修改配置文件？**  
> 请查阅手把手保姆级实战指南：[docs/10-DIRECTORY-STRUCTURE-AND-CONFIGURATION-GUIDE.md](./docs/10-DIRECTORY-STRUCTURE-AND-CONFIGURATION-GUIDE.md)，内含完整目录结构图解、每个文件职责及日常 6 大修改场景（改全局习惯、建新技术栈、接入新项目、配置 MCP、新建 Skill、跨机 Git 备份）。

### 1. 初始化与换机还原（支持纯个人单库）
```bash
# 首次使用：初始化双 Hub 骨架与本机映射
ahub hub init

# 换新电脑：克隆 SoT 仓后一键还原（仅克隆 personal 仓亦可成功），
# 自动串联 ahub sync --system 并汇总缺失的 ${ENV_VAR} 环境变量清单
ahub hub restore
```

### 2. 配置模板脚手架与接入预检
```bash
# 查看内置 7 大标准配置模板（overlay / profile / mcp / custom-target / machine / skill / rule）
ahub template list

# 快速导出标准项目覆盖配置模板
ahub template show overlay > overlays/my-project/overlay.yaml

# 快速新建规范技术栈基线或模块规则
ahub template new profile ./profiles/my-stack/profile.yaml
ahub template new rule ./rules/00-my-rule.md

# 项目接入前技术栈只读预检（自动推荐 Profile 并探测重复提示词）
ahub advise /path/to/project
```

### 3. 旧仓迁移与日常双层同步
```bash
# 从旧版升级时：先预览历史重复规则/错放 MCP 清理依据，确认后执行
ahub sync --prune-legacy --dry-run
ahub sync --prune-legacy

# 纳管新项目并绑定共享技术栈 Profile（例如前端通用规范）
ahub project add /path/to/shop-web --hub company --profile company-web-app
ahub project add /path/to/admin-web --hub company --profile company-web-app

# 日常最高频：系统级 + 全部纳管项目一次同步到位（修改总库后批量推送到各项目）
ahub sync

# 仅批量同步所有项目（不触碰系统全局目录）
ahub sync --projects-only

# 仅更新指定项目
ahub sync shop-web

# 仅更新全局习惯 / 通用 Skill / 系统级 MCP
ahub sync --system
```

### 4. 会话经验学习闭环
```bash
# 1. 多端增量采集并强制脱敏（Token / 密码 / 凭据）
ahub learn harvest --since 7d

# 2. 提纯为待审经验卡（存入 .local/pending/）
ahub learn distill

# 3. 审核晋升（支持终端交互确认，或 --auto 按置信度批量处理）
ahub learn review --auto

# 4. 双层同步至各端生效，并运行健康体检
ahub sync && ahub doctor --all
```

### 5. 解绑项目与一键卸载公司域
```bash
# 解绑单个项目并按 Manifest 精确清理（托管块外手写内容与非托管技能 100% 完好保留）
ahub remove <项目名> --clean

# 一键卸载公司域：先预览影响面，确认后清理公司项目投影/状态/经验卡并完成跨域复检
ahub hub detach company --dry-run
ahub hub detach company

# 校验剩余个人项目健康
ahub doctor --all && ahub sync
```

---

## 免代码扩展客户端与变体

在配置根目录的 `custom-targets.yaml` 中，可通过 `extends` + `home_root` 一行适配内置客户端变体，或通过 `system` / `project` 声明全新工具（向下兼容 v1 扁平字段）：

```yaml
targets:
  # 一行继承内置 qoder 并重定向主目录（适配 Qoder CN 版）
  qoder-cn:
    description: "Qoder CN IDE / CLI"
    extends: qoder
    home_root: "~/.qoder-cn"

  # 声明全新客户端（示例：Cursor）
  cursor:
    description: "Cursor IDE"
    project:
      rules:
        single_file: ".cursorrules"
        dir: ".cursor/rules"
        ext: ".mdc"
      mcp:
        path: ".cursor/mcp.json"
        local_path: ".cursor/mcp.local.json"
      skills_dir: ".cursor/skills"
```

保存后执行 `ahub sync` 即可生效。更多完整示例见 [docs/07-BEST-PRACTICES-EXAMPLES.md](./docs/07-BEST-PRACTICES-EXAMPLES.md)。

---

## 跨平台说明

- **Windows**：Skills 通过 Directory Junction（`mklink /J`）软链分发，改一处处处实时生效，免管理员权限。
- **macOS / Linux**：自动采用原生 Symbolic Link（`ln -s`）。
- **受限环境**：自动降级为带 `.agenthub-skill-manifest.json` 校验清单的实体拷贝。
