# AgentHub 配置文件标准模板

## 1. `<home>/config.yaml`（Layer 0 全局底座）

```yaml
version: 1
description: Layer 0 global baseline
rules:
  - core/*                      # 通配符：解析 rules/core/ 下所有 .md
skills:
  - builtin:agent-hub-workflow
agents: []
mcp: []
```

## 2. `profiles/<id>.yaml`（Layer 2 单文件技术栈模板）

```yaml
version: 1
id: ts-cli                      # 可选，建议与文件名一致
description: Node.js ESM + TypeScript + Biome 技术栈
extends:                        # 可选：继承基础模板（菱形依赖自动去重）
  - base
rules:
  - ts-node-biome               # 对应 <home>/rules/ts-node-biome.md
skills: []
agents: []
mcp: []
```

## 3. `projects/<name>.yaml`（Layer 3 单文件项目补丁）

```yaml
version: 1
name: my-project                # 可选，默认取文件名
profile: ts-cli                 # 主技术栈模板
extends:                        # 可选：按序叠加正交能力模板
  - engineering-workflow
targets:                        # 可选：覆盖全局默认客户端列表
  - agy
  - claude
git_exclude: false              # 本机专用项目建议 true（写入 .git/info/exclude）
rules:
  - local-debug.md
inline_rules: |
  ## 本机补充
  - 调试端口见本地 .env。
```

## 4. `.agenthub/config.yaml`（Layer 1 项目内基线）

```yaml
version: 1
name: my-project
targets: [claude, cursor]
rules:
  - 00-architecture.md
skills: []
agents: []
mcp: []
settings:
  permissions:
    allow:
      - "Bash(npm test*)"
```

## 5. 条件触发规则 Frontmatter（`rules/*.md`）

```markdown
---
activation: scoped
trigger: glob
globs:
  - "**/*.ts"
  - "**/package.json"
description: "仅在编辑 TypeScript 或 package.json 时按需加载"
---

# 规则标题
```

## 6. Skill Frontmatter（`skills/<skill-name>/SKILL.md`）

```yaml
---
name: my-skill                # 必填，必须与目录名严格一致
description: "适用场景与触发条件描述"  # 必填且非空；纯手动技能可追加 disable-model-invocation: true
---
```

## 7. MCP 注册表（`<home>/mcp.yaml` 或 `.agenthub/mcp.yaml`）

```yaml
servers:
  context7:
    command: npx
    args: ["-y", "@upstash/context7-mcp"]
    enabled: true
  remote-api:
    transport: http
    url: https://api.example.com/mcp
    headers:
      Authorization: "Bearer ${API_TOKEN}"   # 严禁明文密钥
    enabled: true
```

## 8. 本机状态（`.local/machine.yaml`）

```yaml
version: 1
global_targets: [claude, codex]
skill_link_mode: junction
projects:
  my-project:
    path: /path/to/my-project
    profile: ts-cli
    targets: [claude, codex]
    git_exclude: false
```
