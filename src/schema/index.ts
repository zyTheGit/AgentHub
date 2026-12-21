export {
  type BundleSettings,
  BundleSettingsSchema,
  type BundleSpec,
  BundleSpecSchema,
  type GlobalConfig,
  GlobalConfigSchema,
  type HubId,
  HubIdSchema,
  type SettingsPermissions,
  SettingsPermissionsSchema,
  type SystemConfig,
  SystemConfigSchema,
} from './bundle.js';
export {
  type CustomTargetDefinition,
  CustomTargetDefinitionSchema,
  type CustomTargetMcpFormat,
  CustomTargetMcpFormatSchema,
  type CustomTargetsRegistry,
  CustomTargetsRegistrySchema,
} from './custom-targets.js';
/** @deprecated 过渡期多 Hub 元信息 Schema（#12 移除多 Hub 命令时清理）。 */
export { type HubManifest, HubManifestSchema } from './hub.js';
export {
  DEFAULT_TARGETS,
  type MachineConfig,
  MachineConfigSchema,
  type ProjectBinding,
  ProjectBindingSchema,
  type SkillLinkMode,
  SkillLinkModeSchema,
  type TargetId,
  TargetIdSchema,
  type TargetOptions,
  TargetOptionsSchema,
} from './machine.js';
export {
  type McpRegistry,
  McpRegistrySchema,
  type McpServerConfig,
  McpServerSchema,
  type McpTransport,
  McpTransportSchema,
} from './mcp.js';
/** @deprecated 过渡期旧版 overlay.yaml Schema，扁平中心库由 projects/<name>.yaml 取代。 */
export { type OverlayConfig, OverlaySchema } from './overlay.js';
export { type ProfileConfig, ProfileSchema } from './profile.js';
export { type RepoConfig, RepoConfigSchema } from './project-config.js';
export {
  type ProjectOverrideConfig,
  ProjectOverrideSchema,
} from './project-override.js';
