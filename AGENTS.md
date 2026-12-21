# AgentHub (`ahub`) — Project Agent Guide

AgentHub 是一个跨 AI 编码客户端的**非破坏配置合成器**（Node.js >= 20.19, TypeScript ESM CLI, `esbuild` 打包至 `dist/ahub.js`）。本文件仅记录无法从配置文件直接推断的架构不变量、工程门禁与文档指针。

## 核心设计不变量（Surgical Merge）

改动同步、收编、剥离或校验逻辑时，必须始终维持以下不变量：

- **非破坏边界**：Markdown / TOML / Ignore 仅改写 `BEGIN/END AGENTHUB` 托管块；JSON（MCP、Settings）仅增删 Manifest 登记的托管键与 `permissions.allow/ask/deny` 条目；块外手写内容、私有服务与本地 `env`/`model` 必须原样保留。
- **冲突保护**：托管块更新前通过 LF 归一化后的 SHA-256 指纹校验；检测到用户手工改写且未传 `--force` 时，抛出 `AgentHubError('CONFLICT', ..., EXIT_CODES.CONFLICT)`（退出码 `3`）。
- **零写盘预览与可回滚**：`ahub diff` 全程在内存计算，禁止写盘；`sync` / `adopt` / `detach` 写盘前须写入字节级事务快照以支持 `ahub revert`。
- **凭据占位符原样透传**：`${ENV_VAR}` 占位符保持字面量，禁止在同步产物中展开明文凭据。
- **跨平台分发**：Skills 软链在 Windows 使用免管理员权限的 Directory Junction，POSIX 使用 Symlink；所有文本读写显式使用 `utf8`（无 BOM）并以 `normalizeLf` 归一化为 `LF`。

## 架构分层与边界

- `src/commands/`：Commander CLI 参数解析与交互编排，保持薄层，不承载核心合并算法。
- `src/core/sot/`：配置源加载与 4 层合成解析（全局 `config.yaml` → `.agenthub/` → `profiles/*.yaml` → `projects/*.yaml`）；全局 `config.yaml` 仅投影到用户主目录，不混入项目 `AGENTS.md`。
- `src/core/sync/`：投影器、托管块/JSON/Settings 合并、Manifest 追踪、事务快照与清理。
- `src/core/adopt/`：手写配置及 `.ruler/` / `.rulesync/` 无损收编探测与规划。
- `src/core/doctor/`：漂移、冲突、去重、上下文预算与安全审计。
- `src/schema/`：Zod v4 Schema 定义与类型导出（单一数据契约源）。
- `src/infra/`：文件系统、目录锁、Shell 与终端 UI 原语。

## 编码门禁与约定

- **单文件体积硬门禁**：`src/` 下每个 `.ts` 文件严格 `<= 500` 行（`npm run lint:size` 校验，450 行预警）。超限时按职责拆分模块并保持对外导出面不变，通过结构拆分而非删注释达标。
- **TypeScript & ESM**：严格模式（`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`），零 `any` 逃逸；相对路径导入必须带 `.js` 扩展名；新增配置结构必须经 Zod v4 Schema 校验。
- **错误处理**：可预期错误统一抛出 `src/core/errors.ts` 的 `AgentHubError` 并附带 `EXIT_CODES` 与可操作 `hint`。
- **测试隔离**：单测与 E2E 须使用临时目录并隔离环境变量，严禁读写宿主机的真实 `~/.config/agent-hub` 或客户端全局目录。
- **术语中立性**：源码、CLI 文案、测试夹具与文档保持纯粹中立的工程术语。
- **版本同步**：发布版本以 `package.json` 为准，修改版本时同步检查 `src/version.ts` 回退值。

## 验证清单

修改源码、Schema 或构建配置后，交付前依次通过：

```bash
npm run typecheck
npm run lint:size
npm test
npm run build
```

> 仅针对本次改动文件可额外运行 `npx biome check <files>`；CI 完整门禁见 `.github/workflows/agenthub-check.yml`（测试使用 `npx vitest run --configLoader native`）。

## 深入参考指针（按需读取）

- **同步原理、4 层合成与配置字段**：修改 `sot/` 或 `sync/` 语义前读 [docs/GUIDE.md](docs/GUIDE.md)。
- **产品需求与范围边界**：评估新命令、目标客户端或行为变更时读 [docs/PRD.md](docs/PRD.md)。
- **Issue / Triage / Domain 工程技能约定**：使用工程流技能或管理 GitHub Issues 时读 [docs/agents/README.md](docs/agents/README.md)（索引 `issue-tracker.md`、`triage-labels.md`、`domain.md`）。
