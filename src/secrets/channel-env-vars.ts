import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { appendUniqueEnvVarCandidates } from "../shared/env-var-candidates.js";

type ChannelEnvVarLookupParams = {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
};

function resolveChannelEnvVars(
  params?: ChannelEnvVarLookupParams,
): Record<string, readonly string[]> {
  const snapshot = resolvePluginMetadataSnapshot({
    config: params?.config,
    env: params?.env ?? process.env,
  });
  const candidates: Record<string, string[]> = {};
  for (const plugin of snapshot.plugins) {
    const channelId = plugin.packageChannel?.id?.trim();
    const channelEnv = plugin.packageChannel?.configuredState?.env;
    if (!channelId || !channelEnv) {
      continue;
    }
    appendUniqueEnvVarCandidates(candidates, channelId, [
      ...(channelEnv.allOf ?? []),
      ...(channelEnv.anyOf ?? []),
    ]);
  }
  return candidates;
}

export function getChannelEnvVars(channelId: string, params?: ChannelEnvVarLookupParams): string[] {
  const channelEnvVars = resolveChannelEnvVars(params);
  const envVars = Object.hasOwn(channelEnvVars, channelId) ? channelEnvVars[channelId] : undefined;
  return [...(envVars ?? [])];
}

export function listKnownChannelEnvVarNames(params?: ChannelEnvVarLookupParams): string[] {
  return uniqueStrings(Object.values(resolveChannelEnvVars(params)).flat());
}
