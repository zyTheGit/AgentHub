<!-- BEGIN AGENTHUB -->
# AgentHub Managed Rules (AgentHub)

- Hub: `repo-local`
- Profile: `repo-local`

## [repo-local] 00-project-standards.md (repo-local)

# AgentHub 仓库工程规范

- **技术栈与语言**：TypeScript 严格模式（零 `any` 逃逸）、Zod v4 Schema 校验、Biome 静态检查与 Vitest 测试。
- **单文件体积门禁**：每个源码文件严格控制在 `<= 500` 行（通过 `npm run lint:size` 校验）。
- **跨平台编码**：所有文件读写显式指定 `UTF-8`（无 BOM）+ `LF` 换行归一化。
- **术语中立性**：源码、CLI 文案、测试夹具与文档保持纯粹中立的工程术语。
- **交付验证**：修改源码或配置后运行 `npm run typecheck && npm run lint:size && npm test && npm run build`。
<!-- END AGENTHUB -->
