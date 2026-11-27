# AgentHub 配置文件标准模板

## 1. `system/config.yaml`（Layer 0 系统底座）

```yaml
version: 1
description: Layer 0 system-wide baseline
rules:
  - 00-core-habits.md
skills:
  - builtin:agent-hub-workflow
agents: []
mcp: []
```

## 2. `hubs/<hub-id>/hub.yaml`（配置库元信息）

```yaml
version: 1
id: default                   # 必须匹配 ^[a-z0-9][a-z0-9-_]*$，且与目录名一致
isolated: false               # 受控隔离域设为 true，禁止资产流出至 system 或其他 Hub
description: 配置库说明
# forbidden_terms:            # 可选：在非隔离域触发 HUB_TERM_AUDIT 告警的禁用词
#   - internal-keyword
```

## 3. `hubs/<hub-id>/profiles/<profile-id>/profile.yaml`（Layer 2 正交积木）

```yaml
version: 1
id: ts-cli                    # 与目录名一致
description: Node.js ESM + TypeScript + Biome 技术栈
extends:                      # 可选：继承基础积木（菱形依赖会自动去重）
  - default:base
rules:
  - ts-node-biome             # 对应同级 rules/ts-node-biome.md
skills: []
agents: []
mcp: []
```

## 4. `hubs/<hub-id>/overlays/<project>/overlay.yaml`（Layer 3 单仓拼装）

```yaml
version: 1
name: my-project              # 可选，默认取目录名
hub: default                  # 必须与 .local/machine.yaml 所属 Hub 一致（隔离域禁止跨库）
profile: ts-cli               # 主技术栈 Profile
extends:                      # 可选：按序叠加正交能力积木（非隔离库可跨库复用）
  - default:engineering-workflow
targets:                      # 可选：覆盖全局默认客户端列表
  - agy
  - claude
git_exclude: false            # isolated: true 库项目建议为 true（写入 .git/info/exclude）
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

## 7. MCP 注册表（`system/mcp.yaml` 或 `hubs/<id>/mcp/<name>.yaml`）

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
