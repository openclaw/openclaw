import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  getBundledChannelPlugin,
  getBundledChannelSecrets,
  getBundledChannelSetupPlugin,
  getBundledChannelSetupSecrets,
} from "./bundled.js";
import { mergeChannelPlugins, mergeChannelPluginSection } from "./merge-plugin-section.js";
import type { AnyChannelPlugin as ChannelPlugin } from "./types.plugin.js";
import type { ChannelId } from "./types.public.js";

export function getBootstrapChannelPlugin(id: ChannelId): ChannelPlugin | undefined {
  const resolvedId = normalizeOptionalString(id);
  if (!resolvedId) {
    return undefined;
  }
  let runtimePlugin: ChannelPlugin | undefined;
  let setupPlugin: ChannelPlugin | undefined;
  try {
    runtimePlugin = getBundledChannelPlugin(resolvedId);
    setupPlugin = getBundledChannelSetupPlugin(resolvedId);
  } catch {
    return undefined;
  }
  return runtimePlugin && setupPlugin
    ? mergeChannelPlugins(runtimePlugin, setupPlugin, "override")
    : (setupPlugin ?? runtimePlugin);
}

export function getBootstrapChannelSecrets(
  id: ChannelId,
  env?: NodeJS.ProcessEnv,
): ChannelPlugin["secrets"] | undefined {
  const resolvedId = normalizeOptionalString(id);
  if (!resolvedId) {
    return undefined;
  }
  try {
    const runtimeSecrets = getBundledChannelSecrets(resolvedId, env);
    const setupSecrets = getBundledChannelSetupSecrets(resolvedId, env);
    return mergeChannelPluginSection(runtimeSecrets, setupSecrets);
  } catch {
    return undefined;
  }
}
