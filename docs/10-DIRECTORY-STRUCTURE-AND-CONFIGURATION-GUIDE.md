# 10 — AgentHub 目录结构、配置职责与修改完全实战指南

> **目标读者**：初次接触 AgentHub 或需要日常修改/新增规则、Profile、项目覆盖与 MCP 的开发者。  
> **核心宗旨**：一文说清 AgentHub 的文件放在哪、每个文件起什么作用、常见需求怎么改，以及改完后如何一条命令生效。

---

## 目录

- [一、快速定位：AgentHub 根目录在何处？](#一快速定位agenthub-根目录在何处)
- [二、目录结构全景图（一图看清每个文件）](#二目录结构全景图一图看清每个文件)
- [三、核心配置文件与目录职责详解](#三核心配置文件与目录职责详解)
  - [1. machine.local.yaml（本机唯一私有状态，不入 Git）](#1-machinelocalyaml本机唯一私有状态不入-git)
  - [2. System 根（或 personal/global/：系统通用底座）](#2-system-根或-personalglobal系统通用底座)
  - [3. Profiles 目录（Layer 1：技术栈规范基线）](#3-profiles-目录layer-1技术栈规范基线)
  - [4. Overlays 目录（Layer 2：单项目薄覆盖层）](#4-overlays-目录layer-2单项目薄覆盖层)
  - [5. MCP 注册表与 Skills 池](#5-mcp-注册表与-skills-池)
  - [6. custom-targets.yaml（扩展第三方 AI 客户端）](#6-custom-targetsyaml扩展第三方-ai-客户端)
- [四、手把手实操：日常 6 大修改场景怎么改？](#四手把手实操日常-6-大修改场景怎么改)
  - [场景 1：我想修改/增加全局通用习惯（如中文交互、禁止直接 push）](#场景-1我想修改增加全局通用习惯如中文交互禁止直接-push)
  - [场景 2：我想为新语言/技术栈新建一套规范（如 Python-FastAPI、Vue 3）](#场景-2我想为新语言技术栈新建一套规范如-python-fastapivue-3)
  - [场景 3：我拉取了一个新项目，怎么纳管并添加专属规则？](#场景-3我拉取了一个新项目怎么纳管并添加专属规则)
  - [场景 4：我想配置一个 MCP 服务并注入项目或全局（含安全防泄漏）](#场景-4我想配置一个-mcp-服务并注入项目或全局含安全防泄漏)
  - [场景 5：我想新建一个 AI 技能（Skill）并挂载生效](#场景-5我想新建一个-ai-技能skill并挂载生效)
  - [场景 6：我该如何通过 Git 备份配置并实现跨机器一键还原？](#场景-6我该如何通过-git-备份配置并实现跨机器一键还原)
- [五、修改后一键生效命令速查](#五修改后一键生效命令速查)
- [六、排错与健康诊断（Doctor）](#六排错与健康诊断doctor)

---

## 一、快速定位：AgentHub 根目录在何处？

AgentHub 在本机运行时的**总配置根目录**（简称 `<AGENT_HUB_HOME>`）默认位置如下：

- **Windows**：`C:\Users\<你的用户名>\.config\agent-hub`
- **macOS / Linux**：`~/.config/agent-hub`

> 💡 **如何自定义路径？**
> - 方式 A（环境变量）：设置 `AGENT_HUB_CONFIG_ROOT=/custom/path`
> - 方式 B（CLI 参数）：任何命令均可追加 `-H <dir>`，例如 `ahub -H /path/to/hub sync`

---

## 二、目录结构全景图（一图看清每个文件）

执行 `ahub hub init` 后，根目录 **`agent-hub/`** 下会直接生成以下结构（**注意：磁盘上没有 `hubs` 这一层文件夹，`personal`、`company`、`.local` 直接平铺在 `agent-hub` 根目录下**）：

```text
~/.config/agent-hub/                    # ★ 根目录名称为 agent-hub
│
├── README.md                           # ★ 配置中心开箱说明与高频命令速查 (ahub hub init 自动生成)
│
├── .local/                             # [本机独占私有状态] 严禁提交至 Git
│   ├── machine.local.yaml              # ★ 本机路径映射、启用的客户端与项目注册表
│   ├── pending/                        # learn 自学习子系统采集的待审核经验卡片
│   └── state/                          # 投影 Manifest 与指纹缓存目录
│
├── personal/                           # 【个人私有 Hub】建议直接初始化为个人 Git 仓库
│   ├── README.md                       # 个人 Hub 仓库说明与使用导引
│   ├── hub.yaml                        # Hub 标识元信息 (id: personal)
│   ├── global/                         # 系统级回退底座（未配独立 system 时作为 Layer 0）
│   │   ├── profile.yaml                # 系统底座清单 (声明 rules/skills/mcp)
│   │   ├── rules/                      # 通用核心习惯 (如 00-core-habits.md)
│   │   └── mcp.yaml                    # 全局通用无状态 MCP
│   ├── profiles/                       # Layer 1：个人技术栈规范目录
│   │   └── personal-dev/               # 示例技术栈 Profile
│   │       ├── profile.yaml            # 继承关系与规则清单
│   │       └── rules/                  # 对应技术栈规则 (如 python-uv.md, ts-biome.md)
│   ├── skills/                         # 个人专属 Skill 资产池 (一处维护, 软链分发)
│   │   └── agent-hub-workflow/
│   └── overlays/                       # Layer 2：个人各项目单仓覆盖层
│       └── my-blog/                    # 对应名为 my-blog 的项目
│           ├── overlay.yaml            # 单项目薄覆盖定义
│           └── rules/                  # 项目专属规则 (如 00-facts.md)
│
├── company/                            # 【企业/公司 Hub】建议直接初始化为公司内网私有 Git 仓库
│   ├── README.md                       # 企业 Hub 仓库说明与安全合规红线警示
│   ├── hub.yaml                        # Hub 标识元信息 (id: company)
│   ├── profiles/                       # Layer 1：企业技术栈 (如 company-web-app)
│   ├── skills/                         # 企业内部专属技能 (如 acme-ui-docs)
│   ├── agents/                         # 企业专属角色定义
│   ├── mcp/                            # 企业受控 MCP (如 company.yaml 内部数据库)
│   └── overlays/                       # Layer 2：企业各微服务/前端项目覆盖层
│       └── shop-web/
│           └── overlay.yaml
│
├── system/                             # 【可选：独立纯净系统底座】(未配置时默认回退到 personal/global/)
│   ├── profile.yaml                    # Layer 0 规范定义
│   ├── rules/                          # 00-core-habits.md 等
│   ├── skills/                         # daily-report 等全局通用技能
│   └── mcp.yaml                        # 全局通用 MCP
│
└── custom-targets.yaml                 # [可选] 扩展未知 AI 客户端投影映射 (如 Cursor/Windsurf)
```

---

## 三、核心配置文件与目录职责详解

### 1. `machine.local.yaml`（本机唯一私有状态，不入 Git）

- **路径**：`~/.config/agent-hub/.local/machine.local.yaml`
- **作用**：记录当前这台电脑的私有状态。换电脑时只需重建该文件，所有项目即可一键还原。
- **核心字段解析**：
  ```yaml
  version: 1
  home: "~/.config/agent-hub"
  hubs:
    personal: "~/.config/agent-hub/personal"
    company:  "~/.config/agent-hub/company"
    system:   "~/.config/agent-hub/system"          # 可选：独立系统根目录
  targets:
    global: [agy, claude, cursor, qoder, codex]    # 本机默认全局同步的客户端
  skill_link_mode: junction                         # 全局默认软链模式：junction（免管理员软链）或 copy（实体哈希拷贝）
  projects:                                         # 本机所有纳管项目映射表
    shop-web:
      hub: company                                  # 归属 Hub
      path: "D:/work/shop-web"                      # 项目本机绝对物理路径
      profile: company-web-app                      # 继承的技术栈 Profile
      targets: [agy, qoder, claude]
      git_exclude: true                             # 自动将投影文件加至 .git/info/exclude
      skill_link_mode: junction                     # 可选：项目级统一软链模式覆盖
      target_overrides:                             # 可选：单 Target 细粒度配置覆盖
        agy:
          skill_link_mode: copy                     # agy 在 Windows 下自动默认 copy（避开 Go IsDir 缺陷），亦可显式指定
        qoder:
          skill_link_mode: junction                 # 其余 Target 保持使用 junction 享受实时改动联动
  ```

---

### 2. System 根（或 `personal/global/`：系统通用底座）

- **路径**：`system/` 或 `personal/global/`
- **作用**：**Layer 0 机器级全局底座**。凡是这里的规则与技能，在当前机器上的**所有项目目录、甚至临时新开的无项目目录**都会生效。
- **准入准则**：
  - **必须中立**：仅放置跨语言跨项目的沟通纪律（中文回复、读后改、禁擅自提交）；
  - **严禁公司敏感内容**：零公司术语、零内网 IP、零凭据。

---

### 3. Profiles 目录（Layer 1：技术栈规范基线）

- **路径**：`<hub>/profiles/<profile-id>/`（如 `personal/profiles/...`、`company/profiles/...`）
- **作用**：沉淀某一类特定技术栈的通用规范，供多个同类项目复用（例如前端通用规范、Go 后端通用规范）。
- **文件组成**：
  - `profile.yaml`：配置文件。声明继承父 Profile（`extends`）及包含哪些 rules、skills、mcp。
  - `rules/*.md`：具体规则正文。
- **配置示例 (`profile.yaml`)**：
  ```yaml
  id: python-fastapi
  description: "Python FastAPI 后端工程基线"
  extends: []                         # 可继承其它 Profile，如 ["personal:personal-base"]
  rules:
    - "fastapi-routes.md"
    - "pydantic-models.md"
  skills:
    - "code-review"                   # 绑定通用技能
  mcp: []
  ```

---

### 4. Overlays 目录（Layer 2：单项目薄覆盖层）

- **路径**：`<hub>/overlays/<project-name>/`（如 `personal/overlays/...`、`company/overlays/...`）
- **作用**：每个纳管项目的专属定制层。遵循“薄覆盖”原则（通常 ≤60 行），仅补充当前项目特定的端口、架构边界、专属 MCP。
- **配置示例 (`overlay.yaml`)**：
  ```yaml
  name: "shop-web"
  profile: "company-web-app"          # 继承的技术栈基线
  description: "电商前台 Web 项目"
  targets: [agy, qoder, claude]
  git_exclude: true                   # 保持团队 git status 干净
  rules:
    - "00-project-facts.md"           # 本项目专属事实（端口、服务依赖）
  skills: []                          # 本项目独有技能
  mcp:
    - "company-order-db"              # 本项目独享的 MCP（从 mcp/company.yaml 拾取）
  ```

---

### 5. MCP 注册表与 Skills 池

- **全局通用 MCP**：写在 `system/mcp.yaml` 或 `personal/global/mcp.yaml`。
- **受控业务 MCP**：写在 `company/mcp/company.yaml`，必须由各项目的 `overlay.yaml` 显式按需引用，**绝不流入全局**。
- **Skills 物理池**：放置于 `<hub>/skills/<skill-name>/`（如 `personal/skills/`、`company/skills/`），每个技能包含标准的 `SKILL.md`，由 AgentHub 自动以软链分发至各客户端目录。

---

### 6. `custom-targets.yaml`（扩展第三方 AI 客户端）

- **路径**：`~/.config/agent-hub/custom-targets.yaml`
- **作用**：当出现新的 AI 工具（如 Windsurf）时，无需改动源码，配置即可直接完成适配。

---

## 四、手把手实操：日常 6 大修改场景怎么改？

### 场景 1：我想修改/增加全局通用习惯（如中文交互、禁止直接 push）

> **目标**：让所有项目（个人和公司）的 AI 助手都遵守这一条核心纪律。

1. **找到文件**：
   - 打开 `personal/global/rules/00-core-habits.md`（或 `system/rules/00-core-habits.md`）；
2. **编辑规则**：
   直接使用 Markdown 编写或追加你的要求，例如：
   ```markdown
   ## 7. 终端命令规范
   - 严禁执行未经确认的数据库 drop 或 rm -rf 命令；
   - 优先使用 UTF-8 无 BOM 编码读写文件。
   ```
3. **执行生效**：
   ```bash
   ahub sync --system
   ```
   > 立即自动同步至全局客户端（如 `~/.gemini/config/plugins/agenthub-global/` 等）。

---

### 场景 2：我想为新语言/技术栈新建一套规范（如 Python-FastAPI、Vue 3）

> **目标**：新建一套技术栈规范，后续所有该类项目直接复用，不重复写规则。

1. **使用模板命令快速生成 Profile 骨架**：
   ```bash
   # 进入 personal 或 company 的 profiles 目录
   cd ~/.config/agent-hub/personal/profiles
   mkdir -p vue-frontend/rules

   # 使用脚手架生成 profile.yaml
   ahub template new profile ./vue-frontend/profile.yaml
   ```
2. **编辑 `vue-frontend/profile.yaml`**：
   ```yaml
   id: vue-frontend
   description: "Vue 3 + Vite + TypeScript 前端开发规范"
   rules:
     - "vue-components.md"
   skills:
     - "code-review"
   ```
3. **在 `vue-frontend/rules/vue-components.md` 写入规则**：
   ```bash
   ahub template new rule ./vue-frontend/rules/vue-components.md
   ```
4. **验证 Profile 合法性**：
   ```bash
   ahub doctor
   ```

---

### 场景 3：我拉取了一个新项目，怎么纳管并添加专属规则？

> **目标**：把本地已有的项目 `D:/projects/my-app` 交给 AgentHub 管理。

1. **自动纳管与技术栈侦测**：
   ```bash
   ahub project add D:/projects/my-app --hub personal
   ```
   > AgentHub 会自动探测项目语言，绑定最匹配的 Profile，并在 `personal/overlays/my-app/` 自动生成覆盖层模板。
2. **定制当前项目的专属覆盖（可选）**：
   打开 `personal/overlays/my-app/overlay.yaml`，如果需要补充专属事实，在 `overlays/my-app/rules/00-project-facts.md` 补充端口、模块边界等信息。
3. **一键同步投影进项目**：
   ```bash
   ahub sync my-app
   ```
   > 项目根目录会自动生成或更新 `AGENTS.md`、`.agents/`、`.qoder/` 等客户端规范，托管块外的手写内容 100% 完好保留。

---

### 场景 4：我想配置一个 MCP 服务并注入项目或全局（含安全防泄漏）

> **目标**：让项目能使用 Filesystem 或 SQLite 等 MCP 辅助开发。

1. **若是全局通用工具**（个人所有目录都可用）：
   - 打开 `personal/global/mcp.yaml`（或 `system/mcp.yaml`），按以下格式配置：
     ```yaml
     servers:
       filesystem:
         command: "npx"
         args: ["-y", "@modelcontextprotocol/server-filesystem", "${PROJECT_PATH}"]
         env:
           API_TOKEN: "${MY_TOKEN}"    # ★ 严禁明文密码！必须使用 ${ENV_VAR} 占位符
         transport: "stdio"
         enabled: true
     ```
   - 执行 `ahub sync --system` 生效。
2. **若是公司内网/单项目专用工具**（严禁进入全局）：
   - 打开 `company/mcp/company.yaml`，定义 `company-order-db`；
   - 打开该项目的 `overlay.yaml`，在 `mcp:` 字段下列入 `- "company-order-db"`；
   - 执行 `ahub sync <项目名>` 生效。
   > AgentHub 会为该项目生成专享工作区插件，绝不向系统全局 `mcp_config.json` 写入，彻底切断内网信息泄漏。

---

### 场景 5：我想新建一个 AI 技能（Skill）并挂载生效

> **目标**：新增一个自定义指令技能（例如自动生成 API 变更日志的 `api-changelog`）。

1. **生成技能模板骨架**：
   ```bash
   cd ~/.config/agent-hub/personal/skills
   mkdir -p api-changelog
   ahub template new skill ./api-changelog/SKILL.md
   ```
2. **编写 `SKILL.md`**：
   根据模板说明，填写 `description`、触发时机与标准执行步骤；确定性执行逻辑（如 Python / Node 脚本）放置于 `api-changelog/scripts/` 下。
3. **挂载技能**：
   - 若要全局可用：在 `personal/global/profile.yaml` 的 `skills:` 列表中加入 `- "api-changelog"`；
   - 若仅某个技术栈可用：在对应 `profiles/<id>/profile.yaml` 的 `skills:` 加入；
4. **执行同步**：
   ```bash
   ahub sync
   ```

---

### 场景 6：我该如何通过 Git 备份配置并实现跨机器一键还原？

> **目标**：换了一台新电脑，如何在 1 分钟内完全还原所有规则与软链？

1. **平时备份配置（在原电脑）**：
   - 将 `personal` 目录关联到个人的私有 GitHub/GitLab 仓库并定期提交；
   - 将 `company` 目录关联到公司的内网私有 GitLab 仓库并定期提交；
   - **注意**：`.local/` 目录不需要提交（由系统自动生成）。
2. **新电脑一键还原（在新电脑）**：
   ```bash
   # 1. 克隆你的个人 SoT 仓库
   git clone git@github.com:yourname/ai-hub-personal.git ~/.config/agent-hub/personal

   # 2. 运行一键还原命令（纯个人库也能成功还原）
   ahub hub restore

   # 3. 关联你的本地项目
   ahub project add /path/to/my-project
   ahub sync
   ```

---

## 五、修改后一键生效命令速查

修改了不同位置的配置后，运行对应的命令即可精准刷新：

| 修改了什么？ | 推荐执行的生效命令 | 耗时与影响 |
| :--- | :--- | :--- |
| **修改了全局习惯 / 全局 Skill / 全局 MCP** | `ahub sync --system` (简写: `ahub sync -g`) | < 1 秒，仅刷新全局客户端配置 |
| **修改了某一个项目的 overlay 或该项目 Profile** | `ahub sync <项目名>` (简写: `ahub s <项目名>`) | < 1 秒，仅更新该单项目目录 |
| **批量修改了技术栈总库，想让所有项目同步** | `ahub sync` (日常最高频，等同于 `ahub sync -a`) | 全量先刷新系统级，再顺序刷新所有纳管项目 |
| **只想批量刷新项目，不碰主目录全局配置** | `ahub sync --projects-only` | 仅刷新 projects |
| **不知道改的 YAML 对不对、有没有格式错漏** | `ahub doctor` (简写: `ahub d`) | 只读体检，无任何写入副作用 |

---

## 六、排错与健康诊断（Doctor）

每次手动修改配置后，建议运行健康巡检：

```bash
ahub doctor
```

巡检器会自动检测：
1. **SoT 规则漂移与手工篡改**：检测托管块内的内容是否被手工改乱；
2. **跨层重复注入**：检测是否有同名规则在 System 和 Project 同时生效（杜绝 Token 双倍浪费）；
3. **域隔离红线**：检测个人项目是否非法引用了公司域资产，或全局目录是否泄漏了企业内网 MCP；
4. **Token / 文件体积预算**：规则正文超过 24KB 或 20,000 Token 上限时提前预警；
5. **软链有效性**：检测 Windows Junction 或 Symlink 是否失效断链。
