/**
 * AgentHub 内置标准配置模板定义
 */

export type TemplateType =
  | 'overlay'
  | 'profile'
  | 'mcp'
  | 'custom-target'
  | 'machine'
  | 'skill'
  | 'rule';

export interface ConfigTemplate {
  readonly id: TemplateType;
  readonly name: string;
  readonly description: string;
  readonly defaultFilename: string;
  readonly content: string;
}

export const BUILTIN_TEMPLATES: Record<TemplateType, ConfigTemplate> = {
  overlay: {
    id: 'overlay',
    name: '项目覆盖配置 (Overlay)',
    description: '单项目薄覆盖层，继承 Profile 并指定生效 targets、mcp 与项目专属规则',
    defaultFilename: 'overlay.yaml',
    content: `# AgentHub 项目级覆盖配置 (Layer 2 Overlay)
# 存放位置推荐: <HUB_DIR>/overlays/<project-name>/overlay.yaml
name: "my-project"
description: "项目覆盖层描述"

# 继承的基线 Profile (如 personal-dev, python-uv 等；支持带域前缀如 personal:personal-dev)
profile: "personal-dev"

# 项目级生效的客户端目标列表
targets:
  - agy
  - claude
  - cursor
  - qoder
  - codex

# 是否在 .git/info/exclude 中忽略托管产物（企业域项目强建议 true）
git_exclude: false

# 项目专属规则文件列表（相对于当前 overlay 目录下的 rules/ 目录或直接文件名）
rules:
  - "00-project-facts.md"

# 项目额外挂载的 Skill 列表
skills: []

# 项目额外启用的 MCP 注册名称（从 mcp/<name>.yaml 拾取）
mcp: []
`,
  },

  profile: {
    id: 'profile',
    name: '技术栈基线配置 (Profile)',
    description: '技术栈与工程基线配置，支持链式继承 (extends)，定义 rules、skills 与 mcp 依赖',
    defaultFilename: 'profile.yaml',
    content: `# AgentHub 技术栈基线配置 (Layer 1 Profile)
# 存放位置推荐: <HUB_DIR>/profiles/<profile-id>/profile.yaml
id: "my-tech-stack"
description: "技术栈基线规范说明"

# 链式继承的父 Profile（例如继承通用个人底座）
extends: []

# 包含的规则文件列表（对应当前 profile 目录下的 rules/*.md）
rules:
  - "10-engineering.md"
  - "20-testing.md"

# 绑定的通用技能列表
skills: []

# 绑定的 MCP 服务名列表
mcp: []

# 绑定的 Agent 角色列表
agents: []
`,
  },

  mcp: {
    id: 'mcp',
    name: 'MCP 注册表配置 (MCP Registry)',
    description: 'Model Context Protocol 服务注册表，支持环境变量占位符与安全隔离',
    defaultFilename: 'mcp.yaml',
    content: `# AgentHub MCP 服务注册表
# 存放位置推荐:
#   - 系统/全局: <HUB_DIR>/global/mcp.yaml
#   - 个人/企业私有池: <HUB_DIR>/mcp/<name>.yaml
servers:
  filesystem:
    command: "npx"
    args:
      - "-y"
      - "@modelcontextprotocol/server-filesystem"
      - "\${PROJECT_PATH}"
    env:
      # 安全红线: 严禁明文硬编码真实密钥，一律采用 \${ENV_VAR} 占位符
      API_TOKEN: "\${MY_API_TOKEN}"
    transport: "stdio"
    enabled: true

  # 示例: HTTP / SSE 远程传输服务
  # remote-service:
  #   url: "http://127.0.0.1:8080/sse"
  #   transport: "sse"
  #   headers:
  #     Authorization: "Bearer \${AUTH_TOKEN}"
  #   enabled: false
`,
  },

  'custom-target': {
    id: 'custom-target',
    name: '自定义客户端映射 (Custom Target)',
    description: '扩展未知或新兴 AI 客户端的投影目标规则与 MCP 格式映射',
    defaultFilename: 'custom-targets.yaml',
    content: `# AgentHub 自定义客户端目标定义
# 存放位置: ~/.config/agent-hub/custom-targets.yaml (或当前 Hub 根目录)
targets:
  windsurf:
    description: "Windsurf IDE 投影规则"
    rules:
      # format 支持 single-file (单文件拼接) 或 split-dir (多文件目录分发)
      format: "single-file"
      filePath: ".windsurfrules"
    skills:
      directory: ".windsurf/skills"
    mcp:
      format: "json-dict"
      filePath: ".windsurf/mcp_config.json"
      jsonPath: "mcpServers"
`,
  },

  machine: {
    id: 'machine',
    name: '本机环境与纳管配置 (Machine Config)',
    description: '单机私有状态与项目绑定注册表，存储于 .local/machine.local.yaml',
    defaultFilename: 'machine.local.yaml',
    content: `# AgentHub 本机私有状态配置
# 存放位置: ~/.config/agent-hub/.local/machine.local.yaml
version: 1
home: "\${AGENT_HUB_HOME}"

hubs:
  personal: "\${AGENT_HUB_HOME}/hubs/personal"
  company: "\${AGENT_HUB_HOME}/hubs/company"
  # 可选独立系统级根目录 (留空则默认回退到 personal/global)
  # system: "\${AGENT_HUB_HOME}/hubs/system"

# 本机默认全局同步的客户端目标
targets:
  global:
    - agy
    - claude
    - cursor
    - qoder
    - codex

# 技能软链模式: Windows 推荐 junction，类 Unix 推荐 symlink (或 copy)
skill_link_mode: "junction"

# 本机纳管的项目映射表 (通常通过 ahub project add 自动写入)
projects: {}
`,
  },

  skill: {
    id: 'skill',
    name: 'AI 技能资产模版 (Skill)',
    description: '标准 AgentHub / Antigravity 技能骨架，包含 SKILL.md 与调用指南',
    defaultFilename: 'SKILL.md',
    content: `---
name: example-skill
description: 简述此技能的用途、解决的问题及适用场景
---

# 示例技能核心说明

## 1. 触发场景与目的
- 场景说明：当用户需要执行 X 任务时触发此技能；
- 目标产出：生成 Y 规格的交付成果。

## 2. 前置约束与准备
- 依赖命令/环境检测；
- 输入参数或上下文检查。

## 3. 标准操作流
1. 步骤一：分析目标结构；
2. 步骤二：执行核心转换或处理；
3. 步骤三：验证交付质量与测试。
`,
  },

  rule: {
    id: 'rule',
    name: '规则规范模版 (Rule)',
    description: '包含 YAML Frontmatter 触发模式的 Markdown 规则文件',
    defaultFilename: '00-sample-rule.md',
    content: `---
# 激活模式: always_on (常驻) 或 conditional (按需/条件匹配)
activation: always_on
trigger:
  # 条件模式下的文件 glob 匹配规则 (按需填写)
  globs:
    - "**/*.ts"
---

# 模块研发规范标题

## 1. 核心约定与原则
- 约定 1：简洁优先，克制抽象，避免过度工程；
- 约定 2：读后改原则（Read Before Edit），严禁盲猜上下文。

## 2. 安全与红线
- 凭据安全：严禁在代码或配置中硬编码明文密钥与内部地址；
- 高危操作：破坏性变更与删除前必须先停手确认。
`,
  },
};

export function listTemplates(): ConfigTemplate[] {
  return Object.values(BUILTIN_TEMPLATES);
}

export function getTemplate(type: string): ConfigTemplate | undefined {
  const normalized = type.trim().toLowerCase() as TemplateType;
  return BUILTIN_TEMPLATES[normalized];
}
