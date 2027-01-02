import { mergeDeep } from "openclaw/plugin-sdk/plugin-config-runtime";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES } from "openclaw/plugin-sdk/realtime-voice";
import { normalizeAgentId, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import {
  buildSecretInputSchema,
  hasConfiguredSecretInput,
  normalizeResolvedSecretInputString,
} from "openclaw/plugin-sdk/secret-input";
import {
  canonicalizeMainSessionAlias,
  type SessionScope,
} from "openclaw/plugin-sdk/session-store-runtime";
import { resolveSpeechProviderApiKey } from "openclaw/plugin-sdk/speech-core";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeWebhookPath } from "openclaw/plugin-sdk/webhook-ingress";
import { z } from "zod";
import { TtsConfigSchema } from "../api.js";
import { normalizePhoneNumber } from "./allowlist.js";
import {
  CallCallbacksConfigSchema,
  CallLiveConfigSchema,
  CallReportsConfigSchema,
  CallVoicemailConfigSchema,
} from "./errand-config.js";
import { TWILIO_REGIONS } from "./providers/twilio-region.js";
import { DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS } from "./realtime-defaults.js";
import { isTailscalePortAllowed, VoiceCallTailscaleConfigSchema } from "./tailscale-config.js";

const E164Schema = z
  .string()
  .regex(/^\+[1-9]\d{1,14}$/, "Expected E.164 format, e.g. +15550001234");

const InboundPolicySchema = z.enum(["disabled", "allowlist", "pairing", "open"]);

const SecretInputSchema = buildSecretInputSchema();

const TelnyxConfigSchema = z
  .object({
    apiKey: z.string().min(1).optional(),
    connectionId: z.string().min(1).optional(),
    publicKey: z.string().min(1).optional(),
    noiseSuppression: z.boolean().optional(),
  })
  .strict();
export type TelnyxConfig = z.infer<typeof TelnyxConfigSchema>;

const TwilioConfigSchema = z
  .object({
    accountSid: z.string().min(1).optional(),
    authToken: SecretInputSchema.optional(),
    region: z.enum(TWILIO_REGIONS).optional(),
    record: z.boolean().optional(),
  })
  .strict();

const PlivoConfigSchema = z
  .object({
    authId: z.string().min(1).optional(),
    authToken: z.string().min(1).optional(),
  })
  .strict();
export type PlivoConfig = z.infer<typeof PlivoConfigSchema>;

export type VoiceCallTtsConfig = z.infer<typeof TtsConfigSchema>;

const VoiceCallNumberRouteConfigSchema = z
  .object({
    inboundGreeting: z.string().optional(),
    tts: TtsConfigSchema,
    agentId: z.string().min(1).optional(),
    responseModel: z.string().optional(),
    responseSystemPrompt: z.string().optional(),
    responseTimeoutMs: z.number().int().positive().optional(),
  })
  .strict();

const VoiceCallServeConfigSchema = z
  .object({
    port: z.number().int().positive().default(3334),
    bind: z.string().default("127.0.0.1"),
    path: z.string().min(1).default("/voice/webhook"),
  })
  .strict();

const VoiceCallTunnelConfigSchema = z
  .object({
    provider: z.enum(["none", "ngrok", "tailscale-serve", "tailscale-funnel"]).default("none"),
    ngrokAuthToken: z.string().min(1).optional(),
    ngrokDomain: z.string().min(1).optional(),
    allowNgrokFreeTierLoopbackBypass: z.boolean().default(false),
  })
  .strict();

const VoiceCallWebhookSecurityConfigSchema = z
  .object({
    allowedHosts: z.array(z.string().min(1)).default([]),
    trustForwardingHeaders: z.boolean().default(false),
    trustedProxyIPs: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type WebhookSecurityConfig = z.infer<typeof VoiceCallWebhookSecurityConfigSchema>;

const CallModeSchema = z.enum(["notify", "conversation"]);
export type CallMode = z.infer<typeof CallModeSchema>;

const VoiceCallSessionScopeSchema = z.enum(["per-phone", "per-call", "main"]);

const OutboundConfigSchema = z
  .object({
    defaultMode: CallModeSchema.default("notify"),
    notifyHangupDelaySec: z.number().int().nonnegative().default(3),
  })
  .strict();

const RealtimeToolSchema = z
  .object({
    type: z.literal("function"),
    name: z.string().min(1),
    description: z.string(),
    parameters: z.object({
      type: z.literal("object"),
      properties: z.record(z.string(), z.unknown()),
      required: z.array(z.string()).optional(),
    }),
  })
  .strict();

const VoiceCallProvidersConfigSchema = z
  .record(z.string(), z.record(z.string(), z.unknown()))
  .default({});

const VoiceCallRealtimeToolPolicySchema = z.enum(REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES);
const VoiceCallRealtimeConsultPolicySchema = z.enum(["auto", "substantive", "always"]);

const VoiceCallRealtimeFastContextSourceSchema = z.enum(["memory", "sessions"]);

const VoiceCallRealtimeFastContextConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeoutMs: z.number().int().positive().default(800),
    maxResults: z.number().int().positive().default(3),
    sources: z
      .array(VoiceCallRealtimeFastContextSourceSchema)
      .min(1)
      .default(["memory", "sessions"]),
    fallbackToConsult: z.boolean().default(false),
  })
  .strict();
const VoiceCallRealtimeAgentContextConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxChars: z.number().int().positive().default(6000),
    includeIdentity: z.boolean().default(true),
    includeWorkspaceFiles: z.boolean().default(true),
    files: z.array(z.string().min(1)).default(["SOUL.md", "IDENTITY.md", "USER.md"]),
  })
  .strict();

const VoiceCallRealtimeConsultThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "adaptive",
  "max",
  "ultra",
]);

const ConsultDestination = z.union([
  VoiceCallSessionScopeSchema,
  z.literal("none"),
  z.string().regex(/^agent:[^:\s]+:\S+$/),
]);
const ConsultSessions = z
  .record(
    z.union([E164Schema, z.literal("*")]),
    z
      .object({ inbound: ConsultDestination.optional(), outbound: ConsultDestination.optional() })
      .strict(),
  )
  .refine((routes) => routes["*"]?.inbound && routes["*"].outbound, {
    message: "Set both inbound and outbound defaults under *",
  });

const VoiceCallRealtimeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.string().min(1).optional(),
    streamPath: z.string().min(1).optional(),
    idleHangupMs: z.number().int().positive().optional(),
    instructions: z.string().default(DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS),
    toolPolicy: VoiceCallRealtimeToolPolicySchema.default("safe-read-only"),
    consultPolicy: VoiceCallRealtimeConsultPolicySchema.default("auto"),
    consultThinkingLevel: VoiceCallRealtimeConsultThinkingLevelSchema.optional(),
    consultFastMode: z.boolean().optional(),
    inboundConsultSessionKey: z.string().trim().min(1).optional(),
    consultSessions: ConsultSessions.optional(),
    tools: z.array(RealtimeToolSchema).default([]),
    fastContext: VoiceCallRealtimeFastContextConfigSchema.default(
      VoiceCallRealtimeFastContextConfigSchema.parse({}),
    ),
    agentContext: VoiceCallRealtimeAgentContextConfigSchema.default(
      VoiceCallRealtimeAgentContextConfigSchema.parse({}),
    ),
    providers: z
      .record(
        z.string(),
        z
          .object({
            inputTranscriptionModel: z
              .string()
              .optional()
              .describe(
                "Input transcription model or deployment name. Omit to keep the provider default.",
              ),
          })
          .catchall(z.unknown()),
      )
      .default({}),
  })
  .strict()
  .refine((config) => !config.consultSessions || !config.inboundConsultSessionKey, {
    message: "Choose consultSessions or inboundConsultSessionKey, not both",
    path: ["consultSessions"],
  });
export type VoiceCallRealtimeConfig = z.infer<typeof VoiceCallRealtimeConfigSchema>;

const VoiceCallStreamingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.string().min(1).optional(),
    streamPath: z.string().min(1).default("/voice/stream"),
    providers: VoiceCallProvidersConfigSchema,
    preStartTimeoutMs: z.number().int().positive().default(5000),
    maxPendingConnections: z.number().int().positive().default(32),
    maxPendingConnectionsPerIp: z.number().int().positive().default(4),
    maxConnections: z.number().int().positive().default(128),
  })
  .strict();

const VoiceCallConfigSchema = z
  .object({
    enabled: z.boolean().default(false),

    provider: z.enum(["telnyx", "twilio", "plivo", "mock"]).optional(),

    telnyx: TelnyxConfigSchema.optional(),

    twilio: TwilioConfigSchema.optional(),

    plivo: PlivoConfigSchema.optional(),

    fromNumber: E164Schema.optional(),

    toNumber: E164Schema.optional(),

    inboundPolicy: InboundPolicySchema.default("disabled"),

    allowFrom: z.array(E164Schema).default([]),

    inboundGreeting: z.string().optional(),

    numbers: z.record(E164Schema, VoiceCallNumberRouteConfigSchema).default({}),

    outbound: OutboundConfigSchema.default(OutboundConfigSchema.parse({})),

    reports: CallReportsConfigSchema,
    live: CallLiveConfigSchema,
    callbacks: CallCallbacksConfigSchema,
    voicemail: CallVoicemailConfigSchema,

    maxDurationSeconds: z.number().int().positive().default(300),

    staleCallReaperSeconds: z.number().int().nonnegative().default(120),

    silenceTimeoutMs: z.number().int().positive().default(800),

    transcriptTimeoutMs: z.number().int().positive().default(180000),

    ringTimeoutMs: z.number().int().positive().default(30000),

    maxConcurrentCalls: z.number().int().positive().default(1),

    serve: VoiceCallServeConfigSchema.default(VoiceCallServeConfigSchema.parse({})),

    /** @deprecated Prefer tunnel config. */
    tailscale: VoiceCallTailscaleConfigSchema,

    tunnel: VoiceCallTunnelConfigSchema.default(VoiceCallTunnelConfigSchema.parse({})),

    webhookSecurity: VoiceCallWebhookSecurityConfigSchema.default(
      VoiceCallWebhookSecurityConfigSchema.parse({}),
    ),

    streaming: VoiceCallStreamingConfigSchema.default(VoiceCallStreamingConfigSchema.parse({})),

    realtime: VoiceCallRealtimeConfigSchema.default(VoiceCallRealtimeConfigSchema.parse({})),

    sessionScope: VoiceCallSessionScopeSchema.default("per-phone"),

    publicUrl: z.string().url().optional(),

    skipSignatureVerification: z.boolean().default(false),

    tts: TtsConfigSchema,

    store: z.string().optional(),

    agentId: z.string().min(1).optional(),

    responseModel: z.string().optional(),

    responseSystemPrompt: z.string().optional(),

    responseTimeoutMs: z.number().int().positive().default(30000),
  })
  .strict()
  .refine(isTailscalePortAllowed, {
    path: ["tailscale", "port"],
    message: "Tailscale Funnel HTTPS port must be one of 443, 8443, 10000",
  });

export type VoiceCallConfig = z.infer<typeof VoiceCallConfigSchema>;
const TWILIO_AUTH_TOKEN_PATH = "plugins.entries.voice-call.config.twilio.authToken";

function defaultRealtimeStreamPathForServePath(servePath: string): string {
  const normalized = normalizeWebhookPath(servePath);
  if (normalized.endsWith("/webhook")) {
    return `${normalized.slice(0, -"/webhook".length)}/stream/realtime`;
  }
  if (normalized === "/") {
    return "/voice/stream/realtime";
  }
  return `${normalized}/stream/realtime`;
}

export type VoiceCallStreamExposurePath = {
  publicPath: string;
  localPath: string;
};

export function resolveVoiceCallPublicPathPrefix(
  publicWebhookPath: string,
  localWebhookPath: string,
): string {
  const publicPath = normalizeWebhookPath(publicWebhookPath);
  const localPathIndex = publicPath.indexOf(normalizeWebhookPath(localWebhookPath));
  return localPathIndex > 0 ? publicPath.slice(0, localPathIndex) : "";
}

export function resolveVoiceCallStreamExposurePaths(
  config: VoiceCallConfig,
  webhookPaths: { publicWebhookPath?: string; localWebhookPath?: string } = {},
): VoiceCallStreamExposurePath[] {
  const exposurePaths: VoiceCallStreamExposurePath[] = [];
  const localWebhookPath = webhookPaths.localWebhookPath ?? config.serve.path;
  const publicWebhookPath = webhookPaths.publicWebhookPath ?? config.tailscale.path;
  const publicPathPrefix = resolveVoiceCallPublicPathPrefix(publicWebhookPath, localWebhookPath);
  if (config.realtime.enabled) {
    const localPath = normalizeWebhookPath(
      config.realtime.streamPath ?? defaultRealtimeStreamPathForServePath(config.serve.path),
    );
    exposurePaths.push({
      localPath,
      publicPath: `${publicPathPrefix}${localPath}`,
    });
  }
  if (config.streaming.enabled) {
    const localPath = normalizeWebhookPath(config.streaming.streamPath);
    if (
      !exposurePaths.some((path) => path.localPath === localPath && path.publicPath === localPath)
    ) {
      exposurePaths.push({ localPath, publicPath: localPath });
    }
  }
  return exposurePaths;
}

function resolveVoiceCallNumberRouteKey(
  config: Pick<VoiceCallConfig, "numbers">,
  phone: string | undefined,
): string | undefined {
  const routes = config.numbers;
  if (phone && Object.hasOwn(routes, phone)) {
    return phone;
  }

  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) {
    return undefined;
  }
  return Object.keys(routes).find((routeKey) => normalizePhoneNumber(routeKey) === normalizedPhone);
}

export function resolveVoiceCallNumberRouteKeyForCall(call: {
  direction?: "inbound" | "outbound";
  to?: string;
  metadata?: { numberRouteKey?: unknown };
}): string | undefined {
  if (call.direction !== "inbound") {
    return undefined;
  }
  const storedRouteKey = call.metadata?.numberRouteKey;
  if (typeof storedRouteKey === "string") {
    return storedRouteKey;
  }
  return call.to;
}

export function resolveVoiceCallEffectiveConfig(
  config: VoiceCallConfig,
  phoneOrRouteKey: string | undefined,
) {
  const numberRouteKey = resolveVoiceCallNumberRouteKey(config, phoneOrRouteKey);
  if (!numberRouteKey) {
    return { config };
  }

  const route = config.numbers[numberRouteKey];
  if (!route) {
    return { config };
  }

  const defaultTts = config.tts;
  const routeTts = route.tts;
  return {
    numberRouteKey,
    config: {
      ...config,
      ...route,
      tts:
        !defaultTts && !routeTts
          ? undefined
          : TtsConfigSchema.parse(mergeDeep(defaultTts ?? {}, routeTts ?? {})),
    },
  };
}

function definedConfigEntries(value: unknown): unknown {
  const entries = asOptionalRecord(value);
  return entries
    ? Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry !== undefined))
    : value;
}

export function resolveTwilioAuthToken(
  config: Pick<VoiceCallConfig, "twilio">,
): string | undefined {
  return normalizeResolvedSecretInputString({
    value: config.twilio?.authToken,
    path: TWILIO_AUTH_TOKEN_PATH,
  });
}

export function normalizeVoiceCallConfig(value: unknown): VoiceCallConfig {
  const config = asOptionalRecord(value);
  if (!config) {
    return VoiceCallConfigSchema.parse(value);
  }
  const streaming = asOptionalRecord(config.streaming);
  const realtime = asOptionalRecord(config.realtime);
  const normalized = VoiceCallConfigSchema.parse({
    ...config,
    numbers: definedConfigEntries(config.numbers),
    webhookSecurity: config.webhookSecurity === undefined ? {} : config.webhookSecurity,
    streaming:
      config.streaming === undefined || streaming
        ? { ...streaming, providers: definedConfigEntries(streaming?.providers) }
        : config.streaming,
    realtime:
      config.realtime === undefined || realtime
        ? {
            ...realtime,
            fastContext: realtime?.fastContext === undefined ? {} : realtime.fastContext,
            agentContext: realtime?.agentContext === undefined ? {} : realtime.agentContext,
            providers: definedConfigEntries(realtime?.providers),
          }
        : config.realtime,
  });
  normalized.realtime.streamPath ??= defaultRealtimeStreamPathForServePath(normalized.serve.path);
  return normalized;
}

export function callbacksAdmitted(config: VoiceCallConfig): boolean {
  return (
    config.realtime.enabled && config.inboundPolicy === "allowlist" && config.callbacks.enabled
  );
}

function canonicalConsultPhone(phone?: string): string | undefined {
  if (!phone || !/^\+?[\d ().-]+$/.test(phone.trim())) {
    return undefined;
  }
  return E164Schema.safeParse("+" + normalizePhoneNumber(phone)).data;
}

export function resolveConsultRoute(
  config: VoiceCallRealtimeConfig,
  call: {
    direction: "inbound" | "outbound";
    from: string;
    to: string;
    metadata?: Record<string, unknown>;
  },
): { disabled?: boolean; pinnedKey?: string; scope?: VoiceCallConfig["sessionScope"] } {
  if (typeof call.metadata?.callbackOfCallId === "string") {
    return {};
  }
  const routes = config.consultSessions;
  if (!routes) {
    return {
      pinnedKey: call.direction === "inbound" ? config.inboundConsultSessionKey : undefined,
    };
  }
  const phone = canonicalConsultPhone(call.direction === "inbound" ? call.from : call.to);
  const destination =
    (phone ? routes[phone]?.[call.direction] : undefined) ?? routes["*"]?.[call.direction];
  switch (destination) {
    case "none":
    case undefined:
      return { disabled: true };
    case "main":
    case "per-phone":
    case "per-call":
      return { scope: destination };
    default:
      return { pinnedKey: destination };
  }
}

export type VoiceCallCoreSessionConfig = { mainKey?: string; scope?: SessionScope };

export function resolveVoiceCallSessionKey(params: {
  config: Pick<VoiceCallConfig, "agentId" | "sessionScope">;
  callId: string;
  phone?: string;
  explicitSessionKey?: string;
  mappedConsult?: boolean;
  coreSession?: VoiceCallCoreSessionConfig;
}): string {
  const explicit = params.explicitSessionKey?.trim();
  if (explicit || params.config.sessionScope === "main") {
    const sessionKey = (explicit || "main").trim();
    if (!sessionKey) {
      throw new Error("Voice Call session key cannot be empty");
    }
    const lower = sessionKey.toLowerCase();
    const agentId = normalizeAgentId(params.config.agentId);
    if (lower === "global" || lower === "unknown") {
      return lower;
    }
    const parsedInput = parseAgentSessionKey(sessionKey);
    let normalizedScopedKey: string;
    if (
      parsedInput &&
      normalizeAgentId(parsedInput.agentId) === parsedInput.agentId &&
      parsedInput.agentId === agentId
    ) {
      normalizedScopedKey = `agent:${parsedInput.agentId}:${parsedInput.rest}`;
    } else {
      const wrappedInput = parseAgentSessionKey(`agent:${agentId}:${sessionKey}`);
      if (!wrappedInput) {
        throw new Error("Voice Call session key could not be normalized");
      }
      normalizedScopedKey = `agent:${agentId}:${wrappedInput.rest}`;
    }
    return canonicalizeMainSessionAlias({
      cfg: { session: params.coreSession },
      agentId,
      sessionKey: normalizedScopedKey,
    });
  }
  const prefix = `agent:${normalizeAgentId(params.config.agentId)}:voice${params.mappedConsult ? ":consult" : ""}`;
  if (params.config.sessionScope === "per-call") {
    return `${prefix}:call:${params.callId}`.toLowerCase();
  }
  if (params.mappedConsult) {
    const phone = canonicalConsultPhone(params.phone);
    return phone
      ? `${prefix}:phone:${phone.slice(1)}`
      : `${prefix}:call:${params.callId}`.toLowerCase();
  }
  const normalizedPhone = normalizePhoneNumber(params.phone);
  return (
    normalizedPhone ? `${prefix}:${normalizedPhone}` : `${prefix}:${params.callId}`
  ).toLowerCase();
}

export function resolveVoiceCallConfig(config: VoiceCallConfig): VoiceCallConfig {
  const resolved = {
    ...config,
    tunnel: { ...config.tunnel },
  };

  if (resolved.provider === "telnyx") {
    resolved.telnyx = resolved.telnyx ?? {};
    resolved.telnyx.apiKey =
      resolved.telnyx.apiKey ?? resolveSpeechProviderApiKey(process.env.TELNYX_API_KEY);
    resolved.telnyx.connectionId =
      resolved.telnyx.connectionId ?? resolveSpeechProviderApiKey(process.env.TELNYX_CONNECTION_ID);
    resolved.telnyx.publicKey =
      resolved.telnyx.publicKey ?? resolveSpeechProviderApiKey(process.env.TELNYX_PUBLIC_KEY);
  }

  if (resolved.provider === "twilio") {
    resolved.fromNumber =
      resolved.fromNumber ?? resolveSpeechProviderApiKey(process.env.TWILIO_FROM_NUMBER);
    resolved.twilio = resolved.twilio ?? {};
    resolved.twilio.accountSid =
      resolved.twilio.accountSid ?? resolveSpeechProviderApiKey(process.env.TWILIO_ACCOUNT_SID);
    resolved.twilio.authToken =
      resolved.twilio.authToken ?? resolveSpeechProviderApiKey(process.env.TWILIO_AUTH_TOKEN);
  }

  if (resolved.provider === "plivo") {
    resolved.plivo = resolved.plivo ?? {};
    resolved.plivo.authId =
      resolved.plivo.authId ?? resolveSpeechProviderApiKey(process.env.PLIVO_AUTH_ID);
    resolved.plivo.authToken =
      resolved.plivo.authToken ?? resolveSpeechProviderApiKey(process.env.PLIVO_AUTH_TOKEN);
  }

  resolved.tunnel.ngrokAuthToken =
    resolved.tunnel.ngrokAuthToken ?? resolveSpeechProviderApiKey(process.env.NGROK_AUTHTOKEN);
  resolved.tunnel.ngrokDomain =
    resolved.tunnel.ngrokDomain ?? resolveSpeechProviderApiKey(process.env.NGROK_DOMAIN);

  return resolved;
}

export function validateProviderConfig(config: VoiceCallConfig) {
  const errors: string[] = [];

  if (!config.enabled) {
    return { valid: true, errors: [] };
  }

  if (!config.provider) {
    errors.push("plugins.entries.voice-call.config.provider is required");
  }

  if (!config.fromNumber && config.provider !== "mock") {
    errors.push(
      config.provider === "twilio"
        ? "plugins.entries.voice-call.config.fromNumber is required (or set TWILIO_FROM_NUMBER env)"
        : "plugins.entries.voice-call.config.fromNumber is required",
    );
  }

  const requireCredential = (
    field: string,
    value: string | boolean | undefined,
    envName: string,
  ) => {
    if (!value) {
      errors.push(
        `plugins.entries.voice-call.config.${config.provider}.${field} is required (or set ${envName} env)`,
      );
    }
  };
  if (config.provider === "telnyx") {
    requireCredential("apiKey", config.telnyx?.apiKey, "TELNYX_API_KEY");
    requireCredential("connectionId", config.telnyx?.connectionId, "TELNYX_CONNECTION_ID");
    if (!config.skipSignatureVerification) {
      requireCredential("publicKey", config.telnyx?.publicKey, "TELNYX_PUBLIC_KEY");
    }
  }
  if (config.provider === "twilio") {
    requireCredential("accountSid", config.twilio?.accountSid, "TWILIO_ACCOUNT_SID");
    requireCredential(
      "authToken",
      hasConfiguredSecretInput(config.twilio?.authToken),
      "TWILIO_AUTH_TOKEN",
    );
  }
  if (config.provider === "plivo") {
    requireCredential("authId", config.plivo?.authId, "PLIVO_AUTH_ID");
    requireCredential("authToken", config.plivo?.authToken, "PLIVO_AUTH_TOKEN");
  }

  if (config.realtime.enabled && config.inboundPolicy === "disabled") {
    errors.push(
      'plugins.entries.voice-call.config.inboundPolicy must not be "disabled" when realtime.enabled is true',
    );
  }

  if (config.realtime.enabled && config.streaming.enabled) {
    errors.push(
      "plugins.entries.voice-call.config.realtime.enabled and plugins.entries.voice-call.config.streaming.enabled cannot both be true",
    );
  }

  if (config.streaming.enabled && config.provider && config.provider !== "twilio") {
    errors.push(
      'plugins.entries.voice-call.config.provider must be "twilio" when streaming.enabled is true',
    );
  }

  if (
    config.realtime.enabled &&
    config.provider &&
    config.provider !== "twilio" &&
    config.provider !== "telnyx" &&
    config.provider !== "mock"
  ) {
    errors.push(
      'plugins.entries.voice-call.config.provider must be "twilio", "telnyx", or "mock" when realtime.enabled is true',
    );
  }

  return { valid: errors.length === 0, errors };
}
