import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveFailoverReasonFromError } from "../../../agents/failover-error.js";
import { projectInternalRealtimeVoicePublicConfig } from "../../../talk/provider-internal.js";
import type { CreateTalkRealtimeRelaySessionParams } from "./state.js";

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
    publicError: (error: unknown) =>
      new Error(projectTalkRealtimeRelayProviderError(params.provider.id, opaqueRoute, error)),
    describeProviderFailure: (error: unknown, phase: "connect" | "stream") =>
      describeTalkRealtimeRelayProviderFailure(params.provider.id, phase, error),
  };
}

// Provider identifiers are short tokens. Anything else is provider prose, which can quote
// conversation or route text and stays out of the log.
const PROVIDER_FAILURE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The operator's record of a provider failure: fixed fields and identifiers, never the message. */
function describeTalkRealtimeRelayProviderFailure(
  provider: string,
  phase: "connect" | "stream",
  error: unknown,
): string {
  const failure = asOptionalObjectRecord(asOptionalObjectRecord(error)?.providerFailure);
  const fields = [
    `provider=${provider}`,
    `phase=${phase}`,
    `category=${resolveFailoverReasonFromError(error, provider) ?? "unclassified"}`,
  ];
  for (const key of ["type", "code"] as const) {
    const value = failure?.[key];
    if (typeof value === "string" && PROVIDER_FAILURE_IDENTIFIER.test(value)) {
      fields.push(`${key}=${value}`);
    }
  }
  return `talk relay: realtime provider failed (${fields.join(", ")})`;
}

function projectTalkRealtimeRelayProviderError(
  provider: string,
  opaqueRoute: boolean,
  error: unknown,
): string {
  if (opaqueRoute) {
    return "Realtime provider error.";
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
      return "Realtime provider error.";
  }
}
