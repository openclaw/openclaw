import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";

type ResolveKey = PluginCapabilityCatalogHostContext["resolveApiKeyForProvider"];

export async function isXaiVoiceProfileConfigured(
  resolveKey: ResolveKey,
  params: Pick<Parameters<ResolveKey>[0], "cfg" | "agentDir"> & { profileId: string },
): Promise<boolean> {
  try {
    return Boolean((await resolveKey({ provider: "xai", ...params, lockedProfile: true })).apiKey);
  } catch {
    // Readiness is a predicate; requests retain the auth owner's precise failure.
    return false;
  }
}
