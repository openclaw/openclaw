/** Pure provider helpers and types for catalogs that must not load session transports. */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginCapabilityCatalogHostContext } from "../plugins/capability-catalog-context.types.js";
import type { RealtimeTranscriptionProviderPlugin } from "../plugins/types.js";
import type { RealtimeTranscriptionProviderConfig } from "../realtime-transcription/provider-types.js";

export { measureTranscriptDeltaBytes } from "../realtime-transcription/transcript-bytes.js";
export type { RealtimeTranscriptionProviderPlugin } from "../plugins/types.js";
export type { RealtimeTranscriptionProviderConfig } from "../realtime-transcription/provider-types.js";
export type { RealtimeTranscriptionWebSocketTransport } from "../realtime-transcription/websocket-session.js";

export function readNestedRealtimeTranscriptionProviderConfig(
  rawConfig: RealtimeTranscriptionProviderConfig,
  providerId: string,
): Record<string, unknown> {
  const raw = asOptionalRecord(rawConfig);
  const providers = asOptionalRecord(raw?.providers);
  return asOptionalRecord(providers?.[providerId] ?? raw?.[providerId] ?? raw) ?? {};
}

export function createRealtimeTranscriptionConfiguredAsync(params: {
  provider: string;
  isConfigured: NonNullable<RealtimeTranscriptionProviderPlugin["isConfigured"]>;
  isProviderAuthProfileConfiguredAsync: PluginCapabilityCatalogHostContext["isProviderAuthProfileConfiguredAsync"];
}): NonNullable<RealtimeTranscriptionProviderPlugin["isConfiguredAsync"]> {
  return async (ctx) =>
    params.isConfigured(ctx) ||
    (ctx.selectedExplicitly === true &&
      (await params.isProviderAuthProfileConfiguredAsync({
        provider: params.provider,
        cfg: ctx.cfg,
        profileTypes: ["api_key"],
      })));
}

export function createRealtimeTranscriptionApiKeyHeadersResolver(params: {
  provider: string;
  label: string;
  cfg: OpenClawConfig | undefined;
  directApiKey: string | null | undefined;
  resolveProviderAuthProfileApiKey: PluginCapabilityCatalogHostContext["resolveProviderAuthProfileApiKey"];
  buildHeaders: (apiKey: string) => Record<string, string>;
  normalizeFallbackKey?: (value: string | undefined) => string | undefined;
}): () => Promise<Record<string, string>> {
  return async () => {
    const fallbackKey = params.directApiKey
      ? undefined
      : await params.resolveProviderAuthProfileApiKey({
          provider: params.provider,
          cfg: params.cfg,
          profileTypes: ["api_key"],
        });
    const apiKey =
      params.directApiKey ||
      (params.normalizeFallbackKey ? params.normalizeFallbackKey(fallbackKey) : fallbackKey);
    if (!apiKey) {
      throw new Error(`${params.label} API key missing`);
    }
    return params.buildHeaders(apiKey);
  };
}

export function readRealtimeTranscriptionErrorDetail(
  value: unknown,
  providerLabel: string,
): string {
  if (typeof value === "string") {
    return value;
  }
  const record = asOptionalRecord(value);
  return (
    normalizeOptionalString(record?.error) ??
    normalizeOptionalString(record?.message) ??
    normalizeOptionalString(record?.code) ??
    `${providerLabel} realtime transcription error`
  );
}
