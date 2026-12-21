import type { BundleSettings } from '../../schema/index.js';

function appendUniqueStrings(target: string[], items: readonly string[] | undefined): void {
  if (!items) {
    return;
  }
  for (const item of items) {
    if (!target.includes(item)) {
      target.push(item);
    }
  }
}

/** 按层顺序合并 BundleSettings：permissions 去重并集，hooks 同名后声明覆盖先声明。 */
export function mergeBundleSettings(
  layers: readonly (BundleSettings | undefined)[],
): BundleSettings | undefined {
  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  const hooks: Record<string, unknown> = {};
  let hasSettings = false;

  for (const layer of layers) {
    if (!layer) {
      continue;
    }
    hasSettings = true;
    appendUniqueStrings(allow, layer.permissions?.allow);
    appendUniqueStrings(ask, layer.permissions?.ask);
    appendUniqueStrings(deny, layer.permissions?.deny);
    if (layer.hooks) {
      for (const [k, v] of Object.entries(layer.hooks)) {
        hooks[k] = v;
      }
    }
  }

  if (!hasSettings) {
    return undefined;
  }

  const hasPermissions = allow.length > 0 || ask.length > 0 || deny.length > 0;
  const hasHooks = Object.keys(hooks).length > 0;
  if (!hasPermissions && !hasHooks) {
    return undefined;
  }

  return {
    ...(hasPermissions
      ? {
          permissions: {
            ...(allow.length > 0 ? { allow } : {}),
            ...(ask.length > 0 ? { ask } : {}),
            ...(deny.length > 0 ? { deny } : {}),
          },
        }
      : {}),
    ...(hasHooks ? { hooks } : {}),
  };
}

/** 按层顺序合并 ignore 列表并去重。 */
export function mergeIgnoreLists(
  layers: readonly (readonly string[] | undefined)[],
): string[] | undefined {
  const out: string[] = [];
  for (const layer of layers) {
    appendUniqueStrings(out, layer);
  }
  return out.length > 0 ? out : undefined;
}
