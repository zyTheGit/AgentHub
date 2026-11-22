# 08 — 工程化 AI 项目开发流程与技能调度指南

本指南定义了在工程化 AI 协作模式下的标准研发流程、技能资产梯队与调用约束，杜绝“边聊边写导致大面积返工”、“无证据猜测性排错”与“上下文过度膨胀”。

---

## 1. 技能资产梯队与调用属性

当前个人知识库（`personal:skills`）已集成 15 项高阶工程化 AI 技能，按影响力和触发频次划分为 P0、P1、P2 三级。

### 1.1 调度机制说明
- **手动显式调用（`disable-model-invocation: true`）**：关键里程碑、重大结构重组或具有强打断性的审讯交互。AI 绝不自主擅自运行，必须由人类通过 Slash 命令（如 `/to-spec`、`/grill-me`）显式触发。
- **程序默认隐式调用（`disable-model-invocation: false`）**：心智模型、编码纪律与辅助工具。当用户任务或环境命中了技能的场景特征（如报错排查、写代码、模块拆分、写 PR）时，AI 自动在后台加载并严格遵守。

### 1.2 技能全景速查表

| 级别 | 技能名称 | 调用机制 | 核心职责 | 典型触发时机 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | **`writing-for-agents`** | 自动隐式 | Agent 规则/技能工程学（渐进披露、Leading Words、信息层级） | 编写或修改 `AGENTS.md`、Skills、Prompts |
| **P0** | **`to-spec`** | **手动显式** (`/to-spec`) | 将会话与需求收敛为正式规范 Spec（User Stories、契约决策） | 需求方案讨论充分后，固化为契约 |
| **P0** | **`to-tickets`** | **手动显式** (`/to-tickets`) | 将 Spec 拆解为纵向切片（Tracer-bullet）原子工单并声明 Blockers | Spec 确认后，拆分单会话可交付工单 |
| **P0** | **`tdd`** | 自动隐式 | 测试驱动开发（红-绿循环），严格在预定接缝（Seam）验证外部行为 | 编写业务逻辑、实现新功能、修复缺陷 |
| **P0** | **`diagnosing-bugs`** | 自动隐式 | 硬核 Bug 诊断循环，Phase 1 必须构建单命令紧致复现环（Tight Red Loop） | 遇到报错、单测失败、性能恶化 |
| **P0** | **`codebase-design`** | 自动隐式 | 深模块架构（Deep Modules）词汇与法则（小接口厚实现、接缝隔离） | 模块设计、文件膨胀拆解、解耦重构 |
| **P1** | **`research`** | 自动隐式 | 派发后台 Agent 研读官方文档、源码一手权威源并沉淀 Markdown | 接入未知第三方库、复杂外部协议调研 |
| **P1** | **`domain-modeling`** | 自动隐式 | 维护统一业务词汇表（`GLOSSARY.md`）与架构决策记录（`ADR`） | 业务术语变更、架构关键技术选型 |
| **P1** | **`grill-me`** / **`grill-with-docs`** | **手动显式** (`/grill-me`) | 审讯式高压质询，逼出设计漏洞、边界状态与并发盲区 | 动手编码前对方案进行边界抗压测试 |
| **P1** | **`setup-ts-deep-modules`** | **手动显式** (`/setup-ts-deep-modules`) | 配置 `dependency-cruiser` 门禁，物理卡死跨模块私有文件引用 | TS 工程初始化或进行架构边界治理 |
| **P1** | **`implement-spec`** | **手动显式** (`/implement-spec`) | 驱动前沿工单的落地实施流程 | 按照工单拓扑推进代码编写 |
| **P1** | **`code-review`** | 自动隐式 | 双轴审查：Standards 轴（工程红线）+ Spec 轴（需求契约） | 提交前审查、PR 审查、阶段性自检 |
| **P2** | **`handoff`** | **手动显式** (`/handoff`) | 压缩当前会话进度与遗留阻断项，生成新会话接力快照 | 达到上下文阈值换脑、长任务跨会话接力 |
| **P2** | **`pr`** | 自动隐式 | 生成包含变更理由、可验证证据与风险清单的标准 PR 描述 | 提出合并请求、提交代码前撰写说明 |
| **P2** | **`prototype`** | 自动隐式 | 构建用后即弃的最小验证原型（Throwaway Prototype）探索状态或交互 | 技术可行性未知、验证状态机手感 |

---

## 2. 核心场景开发流程

```mermaid
flowchart TD
    subgraph S1["场景 1: 项目初始化"]
        A1["明确业务边界"] --> B1["/domain-modeling<br>沉淀 GLOSSARY & ADR"]
        B1 --> C1["/writing-for-agents<br>配置轻量 AGENTS.md"]
        C1 --> D1["/codebase-design<br>划分公共 Seam 与私有实现"]
        D1 --> E1["/setup-ts-deep-modules<br>引入 dependency-cruiser 门禁"]
    end

    subgraph S2["场景 2: 需求研发流水线"]
        A2["模糊想法"] --> B2["/grill-me<br>高压审讯方案漏洞"]
        B2 --> C2["/to-spec<br>收敛需求为正式规范 Spec"]
        C2 --> D2["/to-tickets<br>纵向切片为工单拓扑"]
        D2 --> E2["/tdd<br>红-绿循环驱动编码"]
        E2 --> F2["/code-review<br>双轴审查 (规范 + 契约)"]
        F2 --> G2["/pr<br>标准交付与交接"]
    end

    subgraph S3["场景 3: 确定性 Bug 排查"]
        A3["Bug 报告"] --> B3["/diagnosing-bugs Phase 1<br>构建单命令 100% 确定报错的 Loop"]
        B3 --> C3{"Loop 是否稳定变红?"}
        C3 -- 否 --> D3["严禁改代码！补充断言与 Trace"]
        D3 --> B3
        C3 -- 是 --> E3["二分法定位根因 & 手术刀级修复"]
        E3 --> F3["单命令验证由红转绿 (Green)"]
        F3 --> G3["将复现用例固化为防回归单测"]
    end
```

### 2.1 场景 1：初始化新项目（从 0 到 1 架构立项）
1. **统一领域术语**：使用 `domain-modeling` 建立根目录 `GLOSSARY.md` 与首份架构决策记录（`ADR-0001`）。
2. **配置 Agent 规范**：依据 `writing-for-agents` 原则配置 `AGENTS.md`，核心入口严格控制在 120 行以内，复杂规则与参考资料采用上下文指针（Context Pointer）进行渐进式披露。
3. **划分模块深度**：依据 `codebase-design` 原则，规划深模块（Small Interface + Deep Implementation），明确模块间的公共接缝（Seam），杜绝贫血浅层穿透。
4. **布设架构刚性门禁**：运行 `/setup-ts-deep-modules` 安装架构约束规则，禁止通过相对路径穿透引入子目录私有代码。

### 2.2 场景 2：需求研发流水线（从模糊 Idea 到交付）
1. **方案审讯（Pre-implementation）**：
   - 存在技术不确定时，先用 `prototype` 验证抛弃型模型；
   - 涉及外部复杂库时，自动激活 `research` 查阅一手权威文档；
   - 手动运行 `/grill-with-docs`，由 AI 对方案展开多轮高压盘问，消除并发、异常流与边界盲区，就地沉淀决策到 `ADR`。
2. **契约固化（Spec）**：
   - 讨论成熟后，手动输入 `/to-spec`，生成包含 User Stories、Implementation Decisions、Testing Decisions 与 Out-of-Scope 的正式规范。
3. **纵向工单切片（Tickets）**：
   - 手动输入 `/to-tickets`，将 Spec 拆分成单会话可完全吞吐的垂直工单（Tracer-bullet）。每张工单贯穿各层并明确标注 `Blocked by` 依赖。
4. **测试驱动编码（TDD）**：
   - 按照依赖拓扑领取一张前沿 Ticket；
   - 自动激活 `tdd` 纪律：先在 Seam 处写出失败单测（Red），再写刚刚好的业务代码修通（Green）。严禁横向批量补写无意义测试。
5. **双轴审查与交付（Review & Ship）**：
   - 改动完成后运行 `code-review`，同时检查 Standards 轴（是否遵守单文件 ≤ 500 行、凭据防泄露等红线）与 Spec 轴（是否逐条履约）；
   - 触发 `pr` 技能输出高质量 PR 描述；
   - 若会话上下文接近阈值，运行 `/handoff` 导出清晰上下文切片供新会话读取。

### 2.3 场景 3：确定性 Bug 修复（反盲猜排查）
1. **黄金铁律（无 Loop 不调试）**：
   - 只要用户反馈缺陷，AI 自动进入 `diagnosing-bugs` 模式。
   - **Phase 1** 必须写出一个单命令即可运行的复现载体（单测、HTTP 脚本或 CLI 验证命令），且必须亲眼看到其报错变红（Red）。
   - **红线**：若命令不能稳定复现该 Bug，严禁凭经验猜测修改业务代码。
2. **根因定位与手术刀修复**：
   - 基于确定性红灯信号，通过二分或断点定位真实诱因；
   - 仅对问题核心进行极简修补，不碰邻近无关代码。
3. **闭环固化**：
   - 再次运行复现命令，确认由红转绿；
   - 将该脚本无缝纳入项目常驻自动化测试集，形成防回归资产。

---

## 3. 日常人机协作心智模型对比

| 研发维度 | 传统随性 AI 辅助方式 | 遵循本指南的工程化方式 |
| :--- | :--- | :--- |
| **需求输入** | “帮我写个用户登录和权限管理功能”<br>*(AI 瞬间吐出数百行难以验证的代码)* | 手动 `/grill-me` 逼出安全边界 → `/to-spec` 锁死契约 → `/to-tickets` 切出原子任务 |
| **代码实现** | 一股脑全部生成，人工人肉肉眼找茬 | 遵循 `tdd`，红灯先行，按 Seam 接缝精准验证外部行为 |
| **缺陷排查** | “可能是跨域导致的/可能是版本不兼容，我改下试试” | 强推 `diagnosing-bugs`，先给出 100% 报错的复现命令，不见红不修代码 |
| **架构膨胀** | 随着功能增加单文件突破上千行，逻辑混乱 | 遵循 `codebase-design`（小接口厚实现），`setup-ts-deep-modules` 门禁强行阻断越界引用 |
| **长程任务** | 上下文超长后 AI 遗忘初始设定与关键逻辑 | 适时运行 `/handoff` 进行无损压缩交接，新会话快速继承 |
