import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveFailoverReasonFromError } from "../../../agents/failover-error.js";
import { projectInternalRealtimeVoicePublicConfig } from "../../../talk/provider-internal.js";
import type { CreateTalkRealtimeRelaySessionParams } from "./state.js";

export const UNCLASSIFIED_PROVIDER_ERROR = "Realtime provider error.";

export function resolveTalkRealtimeRelayPresentation(
  params: Pick<
    CreateTalkRealtimeRelaySessionParams,
    | "provider"
    | "providerConfig"
    | "model"
    | "voice"
    | "clientCapabilities"
    | "voiceSelectionVoices"
  >,
) {
  const providerModel = normalizeOptionalString(params.providerConfig.model);
  const model =
    normalizeOptionalString(params.model) ?? providerModel ?? params.provider.defaultModel;
  const voice =
    normalizeOptionalString(params.voice) ?? normalizeOptionalString(params.providerConfig.voice);
  const voices = [...(params.voiceSelectionVoices ?? [])];
  const publicModel = projectInternalRealtimeVoicePublicConfig({
    provider: params.provider,
    providerConfig: params.providerConfig,
    config: { model },
  }).model;
  const opaqueRoute = Boolean(model && publicModel !== model);
  return {
    publicModel,
    voice,
    selection: {
      provider: params.provider.id,
      model: publicModel,
      voice,
      voices,
      canChange:
        params.clientCapabilities?.includes("voice-selection") === true && voices.length > 0,
    },
    launch: { provider: params.provider.id, model: providerModel ?? model },
    reconnectFailureMessage: (detail?: string) => {
      if (detail?.includes("reason=max-duration")) {
        return "Realtime provider session reached its time limit, and a replacement could not start. Start a new Talk session.";
      }
      return !opaqueRoute && detail?.includes("sessionResumption=false")
        ? "Realtime provider connection dropped, and session resumption is off. Start a new Talk session. To reconnect after future drops, enable sessionResumption, which lets the provider retain the conversation."
        : "Realtime provider connection dropped, and the session could not be resumed. Start a new Talk session.";
    },
    publicError: (error: unknown) =>
      new Error(projectTalkRealtimeRelayProviderError(params.provider.id, opaqueRoute, error)),
  };
}

function projectTalkRealtimeRelayProviderError(
  provider: string,
  opaqueRoute: boolean,
  error: unknown,
): string {
  if (opaqueRoute) {
    return UNCLASSIFIED_PROVIDER_ERROR;
  }
  switch (resolveFailoverReasonFromError(error, provider)) {
    case "auth":
    case "auth_permanent":
      return "Realtime provider authentication failed. Check the provider credentials and try again.";
    case "format":
    case "model_not_found":
      return "Realtime session configuration was rejected. Check the provider and model settings.";
    case "rate_limit":
    case "billing":
      return "Realtime provider cannot start this session right now. Try again later.";
    case "timeout":
    case "overloaded":
    case "server_error":
      return "Realtime provider is unavailable. Try again later.";
    default:
      return UNCLASSIFIED_PROVIDER_ERROR;
  }
}
