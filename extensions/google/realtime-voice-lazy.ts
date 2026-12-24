import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import { createRealtimeVoiceAudioQueue } from "openclaw/plugin-sdk/realtime-voice-audio-queue";
import { createLazyRealtimeVoiceBridgeLifecycle } from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleEnvApiKey } from "./gemini-auth.js";
import {
  GOOGLE_REALTIME_VOICE_METADATA,
  isGoogleLiveDuplexModel,
  isGoogleLiveTranslateModel,
  withGoogleLiveCapabilities,
} from "./realtime-voice-metadata.js";

const loadGoogleRealtimeVoiceProvider = createLazyRuntimeSurface(
  () => import("./realtime-voice-provider.js"),
  (mod) => mod.buildGoogleRealtimeVoiceProvider(),
);

const GOOGLE_REALTIME_LAZY_MAX_PENDING_USER_MESSAGES = 128;
const GOOGLE_REALTIME_LAZY_MAX_PENDING_USER_MESSAGE_BYTES = 256 * 1024;

type GoogleRealtimeVoiceBridge = RealtimeVoiceBridge & {
  submitUserMessage?: (text: string, options?: { signal?: AbortSignal }) => void | Promise<void>;
  heldToolResultDelivery?: (callId: string) => Promise<void> | undefined;
  withdrawToolResult?: (callId: string) => boolean;
};

function createLazyGoogleRealtimeVoiceBridge(
  req: RealtimeVoiceBridgeCreateRequest,
): GoogleRealtimeVoiceBridge {
  const model = normalizeOptionalString(req.providerConfig.model) ?? "";
  const duplex = isGoogleLiveDuplexModel(model);
  let bridgeReady = false;
  let pendingGreeting: string | undefined;
  const pendingAudio = createRealtimeVoiceAudioQueue("drop-oldest");
  const pendingUserMessages: string[] = [];
  let pendingUserMessageBytes = 0;
  const lifecycle = createLazyRealtimeVoiceBridgeLifecycle({
    label: "Google",
    request: req,
    load: async (request) => (await loadGoogleRealtimeVoiceProvider()).createBridge(request),
    clearPending: () => {
      bridgeReady = false;
      pendingAudio.clear();
      pendingUserMessages.length = 0;
      pendingUserMessageBytes = 0;
      pendingGreeting = undefined;
    },
    onProviderReady: (bridge) => {
      if (bridge) {
        bridgeReady = true;
        flushPending(bridge);
      }
    },
  });
  const requireBridge = () => {
    const bridge = lifecycle.bridge;
    if (!bridge) {
      throw new Error("Google realtime voice bridge is not connected");
    }
    return bridge;
  };
  const flushPending = (loadedBridge: RealtimeVoiceBridge) => {
    if (!lifecycle.isActive()) {
      return;
    }
    for (const audio of pendingAudio.drain()) {
      loadedBridge.sendAudio(audio);
    }
    const userMessages = pendingUserMessages.splice(0);
    pendingUserMessageBytes = 0;
    for (const text of userMessages) {
      loadedBridge.sendUserMessage?.(text);
    }
    if (pendingGreeting !== undefined) {
      const greeting = pendingGreeting;
      pendingGreeting = undefined;
      loadedBridge.triggerGreeting?.(greeting);
    }
  };
  return {
    pacesInputAudio: duplex,
    handlesInputAudioBargeIn: duplex || undefined,
    get outputAudioMode() {
      return (
        lifecycle.bridge?.outputAudioMode ??
        (duplex || isGoogleLiveTranslateModel(model) ? "continuous" : "response")
      );
    },
    get outputAudioTargetMs() {
      return lifecycle.bridge?.outputAudioTargetMs;
    },
    get supportsToolResultContinuation() {
      return lifecycle.bridge?.supportsToolResultContinuation ?? false;
    },
    supportsToolResultSuppression: false,
    announcesResponseStart: false,
    connect: lifecycle.connect,
    sendAudio: (audio) => {
      if (!lifecycle.isActive()) {
        return;
      }
      const bridge = lifecycle.bridge;
      if (bridgeReady && bridge) {
        bridge.sendAudio(audio);
        return;
      }
      pendingAudio.enqueue(audio);
    },
    setMediaTimestamp: () => {},
    sendUserMessage: duplex
      ? undefined
      : (text) => {
          if (!lifecycle.isActive()) {
            return;
          }
          const bridge = lifecycle.bridge;
          if (bridgeReady && bridge) {
            bridge.sendUserMessage?.(text);
            return;
          }
          const messageBytes = Buffer.byteLength(text, "utf8");
          if (
            pendingUserMessages.length >= GOOGLE_REALTIME_LAZY_MAX_PENDING_USER_MESSAGES ||
            pendingUserMessageBytes + messageBytes >
              GOOGLE_REALTIME_LAZY_MAX_PENDING_USER_MESSAGE_BYTES
          ) {
            req.onError?.(
              new Error("Google realtime voice pending user message queue overflow during startup"),
            );
            return;
          }
          pendingUserMessages.push(text);
          pendingUserMessageBytes += messageBytes;
        },
    submitUserMessage: duplex
      ? undefined
      : (text, options) => {
          const bridge: GoogleRealtimeVoiceBridge = requireBridge();
          return bridge.submitUserMessage?.(text, options);
        },
    triggerGreeting: duplex
      ? undefined
      : (instructions) => {
          if (!lifecycle.isActive()) {
            return;
          }
          const bridge = lifecycle.bridge;
          if (bridgeReady && bridge) {
            bridge.triggerGreeting?.(instructions);
            return;
          }
          pendingGreeting = instructions;
        },
    handleBargeIn: duplex
      ? undefined
      : (options) => {
          if (lifecycle.isActive()) {
            requireBridge().handleBargeIn?.(options);
          }
        },
    submitToolResult: (callId, result, options) => {
      if (!lifecycle.isActive()) {
        return undefined;
      }
      return requireBridge().submitToolResult(callId, result, options);
    },
    heldToolResultDelivery: (callId) => {
      const bridge: GoogleRealtimeVoiceBridge | undefined = lifecycle.bridge;
      return bridge?.heldToolResultDelivery?.(callId);
    },
    withdrawToolResult: (callId) => {
      const bridge: GoogleRealtimeVoiceBridge | undefined = lifecycle.bridge;
      return bridge?.withdrawToolResult?.(callId) ?? false;
    },
    acknowledgeMark: () => {},
    close: lifecycle.close,
    isConnected: () => lifecycle.isActive() && (lifecycle.bridge?.isConnected() ?? false),
  };
}

export function createLazyGoogleRealtimeVoiceProvider(): RealtimeVoiceProviderPlugin {
  const resolveConfig: NonNullable<RealtimeVoiceProviderPlugin["resolveConfig"]> = ({
    cfg,
    rawConfig,
  }) => {
    const providers = asOptionalRecord(rawConfig.providers);
    const raw =
      asOptionalRecord(providers?.google) ?? asOptionalRecord(rawConfig.google) ?? rawConfig;
    return {
      ...raw,
      ...(raw.apiKey === undefined
        ? cfg?.models?.providers?.google?.apiKey === undefined
          ? {}
          : {
              apiKey: normalizeResolvedSecretInputString({
                value: cfg.models.providers.google.apiKey,
                path: "models.providers.google.apiKey",
              }),
            }
        : {
            apiKey: normalizeResolvedSecretInputString({
              value: raw.apiKey,
              path: "plugins.entries.voice-call.config.realtime.providers.google.apiKey",
            }),
          }),
    };
  };
  const isConfigured: RealtimeVoiceProviderPlugin["isConfigured"] = ({ cfg, providerConfig }) =>
    Boolean(
      normalizeOptionalString(providerConfig.apiKey) ??
      normalizeOptionalString(cfg?.models?.providers?.google?.apiKey) ??
      resolveGoogleEnvApiKey(),
    );
  return withGoogleLiveCapabilities({
    ...GOOGLE_REALTIME_VOICE_METADATA,
    resolveConfig,
    isConfigured,
    resolveConfigAsync: async (context) => resolveConfig(context),
    isConfiguredAsync: async (context) => isConfigured(context),
    createBridge: createLazyGoogleRealtimeVoiceBridge,
    createBrowserSession: async (req) => {
      const provider = await loadGoogleRealtimeVoiceProvider();
      if (!provider.createBrowserSession) {
        throw new Error("Google realtime voice browser sessions are unavailable");
      }
      return await provider.createBrowserSession(req);
    },
  });
}
