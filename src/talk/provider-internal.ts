import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  RealtimeVoicePublicClientHints,
  RealtimeVoicePublicProjection,
} from "../plugins/provider-policy-surface.js";
import { resolveBundledProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import type { RealtimeVoiceProviderPlugin } from "../plugins/types.js";
import type {
  RealtimeVoiceBrowserSessionCreateRequest,
  RealtimeVoiceProviderConfiguredContext,
} from "./provider-contexts.js";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBrowserSession,
  RealtimeVoiceProviderCapabilities,
  RealtimeVoiceProviderConfig,
  RealtimeVoiceToolResultOptions,
} from "./provider-types.js";

const INTERNAL_REALTIME_VOICE_PROVIDER = Symbol.for("openclaw.internal.realtime-voice-provider.v1");

export type InternalRealtimeVoiceProviderCapabilities = RealtimeVoiceProviderCapabilities & {
  voices?: readonly string[];
  voiceSelectionPolicy?: "allowlist-default";
  voicesByModel?: Record<string, readonly string[]>;
  modelFamilySettings?: TalkCatalogResult["realtime"]["providers"][number]["modelFamilySettings"];
  supportsAgentConsult?: false;
  supportsPromptedSpeech?: false;
  /** Operator guidance when the model cannot guarantee a configured call opening. */
  initialGreetingUnavailableReason?: string;
  handlesAgentConsult?: boolean;
  supportsGatewayControl?: boolean;
  /** A native WebRTC sender, distinct from the snapshot capability exposed in talk.catalog. */
  supportsWebRTCVideo?: boolean;
  /** A non-default browser signaling protocol must be advertised by the connecting client. */
  browserSessionProtocol?: string;
};

export type InternalRealtimeVoiceToolResultOptions = RealtimeVoiceToolResultOptions & {
  /** The caller heard all of this result. Google Live adds it without prompting a new answer. */
  preferSilent?: boolean;
};

export type InternalRealtimeVoiceBridge = RealtimeVoiceBridge & {
  /**
   * Like `sendUserMessage`, but reports whether the text went out. A text held for a reconnect stays
   * pending until it is sent and rejects when the provider drops it. Aborting takes it back.
   */
  submitUserMessage?: (text: string, options?: { signal?: AbortSignal }) => void | Promise<void>;
  /**
   * Settles once a final tool result that is held for a reconnect was sent, and rejects when the
   * provider drops it. Returns undefined if the provider does not hold one for this call.
   */
  heldToolResultDelivery?: (callId: string) => Promise<void> | undefined;
  /**
   * Takes back a final tool result that is still held for a reconnect. Returns false once it was
   * sent. The pending submission then resolves and the call accepts another result.
   */
  withdrawToolResult?: (callId: string) => boolean;
};

export function resolveRealtimeVoiceProviderBrain(
  capabilities: InternalRealtimeVoiceProviderCapabilities | undefined,
  surface: "browser-session" | "gateway-relay",
): "none" | "agent-consult" {
  if (capabilities?.supportsAgentConsult === false) {
    return "none";
  }
  return surface === "gateway-relay" &&
    capabilities?.supportsToolCalls === false &&
    capabilities.handlesAgentConsult !== true
    ? "none"
    : "agent-consult";
}

export type InternalRealtimeVoiceBrowserSessionCreateRequest =
  RealtimeVoiceBrowserSessionCreateRequest & {
    agentId: string;
    ownerConnId?: string;
    workspaceDir: string;
    initialItems: Array<{
      role: "user" | "assistant";
      text: string;
    }>;
  };

export type InternalRealtimeVoiceProviderApi = {
  /** @deprecated Use isBrowserSessionConfiguredAsync. Compatibility ends 2026-12-31. Removal in the first January 2027 stable release. */
  isBrowserSessionConfigured: (ctx: RealtimeVoiceProviderConfiguredContext) => boolean;
  isBrowserSessionConfiguredAsync?: (
    ctx: RealtimeVoiceProviderConfiguredContext,
  ) => Promise<boolean>;
  resolveBrowserSessionAuthRoute?: (
    ctx: RealtimeVoiceProviderConfiguredContext,
  ) => Promise<"api-key" | "chatgpt-sign-in" | undefined>;
  /** @deprecated Use resolveBrowserSessionCapabilitiesAsync. Compatibility ends 2026-12-31. Removal in the first January 2027 stable release. */
  resolveBrowserSessionCapabilities?: (
    ctx: RealtimeVoiceProviderConfiguredContext & {
      model?: string;
      clientControl?: RealtimeVoiceBrowserSessionCreateRequest["clientControl"];
    },
  ) => InternalRealtimeVoiceProviderCapabilities;
  resolveBrowserSessionCapabilitiesAsync?: (
    ctx: RealtimeVoiceProviderConfiguredContext & {
      model?: string;
      clientControl?: RealtimeVoiceBrowserSessionCreateRequest["clientControl"];
    },
  ) => Promise<InternalRealtimeVoiceProviderCapabilities>;
  /** @deprecated Use isGatewayRelayConfiguredAsync. Compatibility ends 2026-12-31. Removal in the first January 2027 stable release. */
  isGatewayRelayConfigured?: (ctx: RealtimeVoiceProviderConfiguredContext) => boolean | undefined;
  isGatewayRelayConfiguredAsync?: (
    ctx: RealtimeVoiceProviderConfiguredContext,
  ) => Promise<boolean | undefined>;
  isBridgeExpired?: (bridge: RealtimeVoiceBridge) => boolean;
  resolveGatewayRelayCapabilities?: (ctx: {
    cfg?: OpenClawConfig;
    providerConfig: RealtimeVoiceProviderConfig;
    model?: string;
  }) => InternalRealtimeVoiceProviderCapabilities;
  projectPublicProjection?: (ctx: {
    providerConfig: RealtimeVoiceProviderConfig;
    config: RealtimeVoiceProviderConfig;
  }) => RealtimeVoicePublicProjection;
  validateGatewayRelayLaunch?: (ctx: {
    cfg?: OpenClawConfig;
    providerConfig: RealtimeVoiceProviderConfig;
    model?: string;
    autoRespondToAudio?: boolean;
  }) => string | undefined;
  cancelBrowserSession?: (
    request: InternalRealtimeVoiceBrowserSessionCreateRequest,
    session: RealtimeVoiceBrowserSession,
  ) => Promise<void> | void;
};

export function readInternalRealtimeVoiceProviderApi(
  provider: RealtimeVoiceProviderPlugin,
): InternalRealtimeVoiceProviderApi | undefined {
  const value = Reflect.get(provider, INTERNAL_REALTIME_VOICE_PROVIDER) as unknown;
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const api = value as Partial<InternalRealtimeVoiceProviderApi>;
  return typeof api.isBrowserSessionConfigured === "function"
    ? (api as InternalRealtimeVoiceProviderApi)
    : undefined;
}

export function projectInternalRealtimeVoicePublicConfig<
  T extends RealtimeVoiceProviderConfig,
>(params: {
  provider?: RealtimeVoiceProviderPlugin;
  providerId?: string;
  providerConfig: RealtimeVoiceProviderConfig;
  config: T;
}): T {
  return projectInternalRealtimeVoicePublicProjection(params).config;
}

export function projectInternalRealtimeVoicePublicProjection<
  T extends RealtimeVoiceProviderConfig,
>(params: {
  provider?: RealtimeVoiceProviderPlugin;
  providerId?: string;
  providerConfig: RealtimeVoiceProviderConfig;
  config: T;
}): { config: T; clientHints?: RealtimeVoicePublicClientHints } {
  const project =
    (params.provider
      ? readInternalRealtimeVoiceProviderApi(params.provider)?.projectPublicProjection
      : undefined) ??
    (params.providerId
      ? resolveBundledProviderPolicySurface(params.providerId)?.projectRealtimeVoicePublicProjection
      : undefined);
  const projected = project?.({ providerConfig: params.providerConfig, config: params.config });
  if (projected) {
    return {
      ...projected,
      // SAFETY: projections only remove or replace `model`; other fields stay intact.
      config: projected.config as T,
    };
  }
  return { config: params.config };
}

export function resolveInternalRealtimeVoiceGatewayRelayLaunchError(params: {
  provider: RealtimeVoiceProviderPlugin;
  cfg?: OpenClawConfig;
  providerConfig: RealtimeVoiceProviderConfig;
  model?: string;
  autoRespondToAudio?: boolean;
}): string | undefined {
  return readInternalRealtimeVoiceProviderApi(params.provider)?.validateGatewayRelayLaunch?.({
    cfg: params.cfg,
    providerConfig: params.providerConfig,
    model: params.model,
    autoRespondToAudio: params.autoRespondToAudio,
  });
}

export async function cancelInternalRealtimeVoiceBrowserSession(params: {
  provider: RealtimeVoiceProviderPlugin;
  request: InternalRealtimeVoiceBrowserSessionCreateRequest;
  session: RealtimeVoiceBrowserSession;
}): Promise<void> {
  await readInternalRealtimeVoiceProviderApi(params.provider)?.cancelBrowserSession?.(
    params.request,
    params.session,
  );
}
