export {
  type AdoptScanResult,
  type AdoptSourceKind,
  type DetectedMcpItem,
  type DetectedPermissionItem,
  type DetectedRuleItem,
  type HandwrittenAgentsInfo,
  type MarkdownSection,
  scanAdoptCandidates,
  splitMarkdownSections,
} from './detectors.js';
export { type AdoptOptions, type AdoptReport, executeAdopt } from './planner.js';
