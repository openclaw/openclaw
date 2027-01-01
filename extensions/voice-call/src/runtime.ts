import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/gateway-runtime";
import type { PluginLogger, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync,
  consultRealtimeVoiceAgent,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  resolveRealtimeVoiceAgentConsultToolsAllow,
  resolveRealtimeVoiceFastContextConsult,
  sessionWorkTargetFromEntry,
  type RealtimeVoiceAgentConsultTranscriptEntry,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "openclaw/plugin-sdk/routing";
import type { OpenClawPluginApi } from "../api.js";
import { resolveCallRealtimeProvider } from "../fast-context-api.js";
import { buildCallBriefInstructions } from "./call-brief.js";
import { createCallDeliveryRuntime } from "./call-delivery-runtime.js";
import {
  ensureRequiredCallSession,
  readCallSessionCreation,
  resolveCallSessionCreation,
} from "./call-session-creation.js";
import { readCallToolPolicyCeilingSessionKey } from "./call-tool-policy-ceiling.js";
import type { VoiceCallConfig } from "./config.js";
import {
  resolveConsultRoute,
  resolveVoiceCallEffectiveConfig,
  resolveVoiceCallNumberRouteKeyForCall,
  resolveVoiceCallSessionKey,
  resolveVoiceCallStreamExposurePaths,
  resolveTwilioAuthToken,
} from "./config.js";
import { CallManager } from "./manager.js";
import type { VoiceCallProvider } from "./providers/base.js";
import type { TwilioProvider } from "./providers/twilio.js";
import { buildRealtimeVoiceInstructions } from "./realtime-agent-context.js";
import {
  realtimeConversationUnavailableReason,
  resolveVoiceCallRealtimeTools,
} from "./realtime-call-control.js";
import {
  DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS,
  NO_CONSULT_INSTRUCTIONS,
} from "./realtime-defaults.js";
import { resolveCallAgentId, resolveVoiceCallAgentId } from "./resolve-call-agent-id.js";
import { resolveVoiceResponseModel } from "./response-model.js";
import { setVoiceCallStateRuntime, type VoiceCallStateRuntime } from "./runtime-state.js";
import type { TelephonyTtsRuntime } from "./telephony-tts.js";
import { createTelephonyTtsProvider } from "./telephony-tts.js";
import { startTunnel, type TunnelResult } from "./tunnel.js";
import { TerminalStates, type CallRecord, type ToolHandlerContext } from "./types.js";
import {
  isProviderUnreachableWebhookUrl,
  providerRequiresPublicWebhook,
} from "./webhook-exposure.js";
import { VoiceCallWebhookServer } from "./webhook.js";
import { cleanupTailscaleExposure, setupTailscaleExposure } from "./webhook/tailscale.js";

export type VoiceCallRuntime = {
  config: VoiceCallConfig;
  manager: CallManager;
  webhookServer: VoiceCallWebhookServer;
  stop: () => Promise<void>;
};

const REALTIME_VOICE_CONSULT_SYSTEM_PROMPT = [
  "You are the configured OpenClaw agent receiving delegated requests from a live phone voice bridge.",
  "Act on behalf of the caller using the normal available tools when the caller asks you to do work.",
  "Prioritize completing the user's request and returning a fast, speakable result over exhaustive investigation.",
  "For tool-backed status checks, prefer one or two bounded read-only queries before answering.",
  "This consult is bound to the current phone call. Use voice_call end_call to hang up; no other voice_call action or call is permitted.",
  "The delegated input is the other party's latest words and the transcript shows both sides. Act on that context: when the Agent line says it is hanging up, do exactly that; when both sides have said goodbye or the other party asks to end the call, hang up with end_call.",
  "Do not print secret values or dump environment variables; only check whether required configuration is present.",
  "Be accurate, brief, and speakable.",
].join(" ");

function mapVoiceCallConsultTranscript(
  call: CallRecord,
  context: ToolHandlerContext,
): RealtimeVoiceAgentConsultTranscriptEntry[] {
  const transcript: RealtimeVoiceAgentConsultTranscriptEntry[] = call.transcript.map((entry) => ({
    role: entry.speaker === "bot" ? "assistant" : "user",
    text: entry.text,
  }));
  const partial = context.partialUserTranscript?.trim();
  if (partial && transcript.at(-1)?.text !== partial) {
    transcript.push({ role: "user", text: partial });
  }
  return transcript;
}

async function resolveProvider(
  config: VoiceCallConfig,
  log: PluginLogger,
): Promise<VoiceCallProvider> {
  const allowNgrokFreeTierLoopbackBypass =
    config.tunnel.provider === "ngrok" &&
    isLoopbackHost(config.serve.bind) &&
    config.tunnel.allowNgrokFreeTierLoopbackBypass;

  const seconds = Math.floor(config.ringTimeoutMs / 1000);
  const ringTimeoutSec = Math.max(config.provider === "telnyx" ? 5 : 1, Math.min(seconds, 600));
  if (
    (config.provider === "twilio" || config.provider === "telnyx") &&
    ringTimeoutSec * 1000 !== config.ringTimeoutMs
  ) {
    log.warn(
      `[voice-call] ${config.provider} will use ${ringTimeoutSec}s for ringTimeoutMs=${config.ringTimeoutMs}.`,
    );
  }

  switch (config.provider) {
    case "telnyx": {
      const { TelnyxProvider } = await import("./providers/telnyx.js");
      return new TelnyxProvider(config.telnyx ?? {}, {
        ringTimeoutSec,
        skipVerification: config.skipSignatureVerification,
      });
    }
    case "twilio": {
      const { TwilioProvider } = await import("./providers/twilio.js");
      return new TwilioProvider(
        {
          accountSid: config.twilio?.accountSid,
          authToken: resolveTwilioAuthToken(config),
          region: config.twilio?.region,
          record: config.twilio?.record,
        },
        {
          ringTimeoutSec,
          allowNgrokFreeTierLoopbackBypass,
          publicUrl: config.publicUrl,
          skipVerification: config.skipSignatureVerification,
          streamPath: config.streaming?.enabled ? config.streaming.streamPath : undefined,
          webhookSecurity: config.webhookSecurity,
        },
      );
    }
    case "plivo": {
      const { PlivoProvider } = await import("./providers/plivo.js");
      return new PlivoProvider(
        {
          authId: config.plivo?.authId,
          authToken: config.plivo?.authToken,
        },
        {
          publicUrl: config.publicUrl,
          skipVerification: config.skipSignatureVerification,
          ringTimeoutSec: Math.max(1, seconds),
          webhookSecurity: config.webhookSecurity,
        },
      );
    }
    case "mock": {
      const { MockProvider } = await import("./providers/mock.js");
      return new MockProvider();
    }
    default:
      throw new Error(`Unsupported voice-call provider: ${String(config.provider)}`);
  }
}

function listRealtimeAgentIds(config: VoiceCallConfig, coreConfig: OpenClawConfig): string[] {
  const agentIds = new Set<string>([normalizeAgentId(config.agentId)]);
  for (const agentId of listAgentIds(coreConfig)) {
    agentIds.add(normalizeAgentId(agentId));
  }
  for (const route of Object.values(config.numbers)) {
    if (route.agentId) {
      agentIds.add(normalizeAgentId(route.agentId));
    }
  }
  return [...agentIds];
}

async function createRealtimeInstructionsResolver(params: {
  config: VoiceCallConfig & { agentId: string };
  coreConfig: OpenClawConfig;
  warn: (message: string) => void;
}): Promise<(call: CallRecord) => string> {
  const genericConfig: VoiceCallConfig = {
    ...params.config,
    realtime: {
      ...params.config.realtime,
      agentContext: { ...params.config.realtime.agentContext, enabled: false },
    },
  };
  const prepare = async (config: VoiceCallConfig, agentId: string) => {
    const build = (disabled: boolean) =>
      buildRealtimeVoiceInstructions({
        baseInstructions: disabled
          ? [
              config.realtime.instructions === DEFAULT_VOICE_CALL_REALTIME_INSTRUCTIONS
                ? ""
                : config.realtime.instructions,
              NO_CONSULT_INSTRUCTIONS,
            ]
              .filter(Boolean)
              .join("\n\n")
          : config.realtime.instructions,
        config: disabled
          ? {
              ...config,
              realtime: { ...config.realtime, toolPolicy: "none", consultPolicy: "auto" },
            }
          : config,
        coreConfig: params.coreConfig,
        warn: params.warn,
        agentId,
      });
    const normal = await build(false);
    return { normal, disabled: config.realtime.consultSessions ? await build(true) : normal };
  };
  const generic = await prepare(genericConfig, params.config.agentId);
  const entries = await Promise.all(
    listRealtimeAgentIds(params.config, params.coreConfig).map(
      async (agentId) => [agentId, await prepare({ ...params.config, agentId }, agentId)] as const,
    ),
  );
  const instructionsByAgentId = new Map(entries);
  return (call) => {
    const variants = instructionsByAgentId.get(resolveCallAgentId(call)) ?? generic;
    const instructions = resolveConsultRoute(params.config.realtime, call).disabled
      ? variants.disabled
      : variants.normal;
    const brief = buildCallBriefInstructions(call);
    return brief ? `${instructions}\n\n${brief}` : instructions;
  };
}

export async function createVoiceCallRuntime(params: {
  scheduler: PluginServiceSchedulerV1;
  config: VoiceCallConfig;
  coreConfig: OpenClawConfig;
  agentRuntime: OpenClawPluginApi["runtime"]["agent"];
  stateRuntime?: VoiceCallStateRuntime["state"];
  ttsRuntime?: TelephonyTtsRuntime;
  logger?: PluginLogger;
  deliveryRuntime?: Pick<OpenClawPluginApi["runtime"], "gateway" | "subagent">;
  runInServiceContext?: <T>(run: () => T) => T;
  whenPublished?: () => Promise<void>;
}): Promise<VoiceCallRuntime> {
  params.scheduler.signal.throwIfAborted();
  const {
    config: rawConfig,
    coreConfig: cfg,
    agentRuntime,
    stateRuntime,
    ttsRuntime,
    logger,
  } = params;
  const log = logger ?? {
    info: console.log,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };

  const config = { ...rawConfig, agentId: resolveVoiceCallAgentId(rawConfig, cfg) };

  if (config.skipSignatureVerification) {
    log.warn(
      "[voice-call] SECURITY WARNING: skipSignatureVerification=true disables webhook signature verification (development only). Do not use in production.",
    );
  }

  const provider = await resolveProvider(config, log);
  if (stateRuntime) {
    setVoiceCallStateRuntime({ state: stateRuntime });
  }
  const manager = new CallManager(
    config,
    undefined,
    cfg.session,
    stateRuntime,
    params.whenPublished,
  );
  const webhookServer = new VoiceCallWebhookServer(
    params.scheduler,
    config,
    manager,
    provider,
    cfg,
    agentRuntime,
    log,
  );
  if (config.realtime.enabled) {
    const { RealtimeCallHandler } = await import("./webhook/realtime-handler.js");
    const resolveRealtimeInstructions = await createRealtimeInstructionsResolver({
      config,
      coreConfig: cfg,
      warn: (message) => log.warn(`[voice-call] ${message}`),
    });
    const realtimeConfig = {
      ...config.realtime,
      tools: resolveVoiceCallRealtimeTools(config.realtime.toolPolicy, config.realtime.tools),
    };
    const resolveCallProvider = (agentId: string, numberRouteKey?: string) => {
      const effectiveConfig = resolveVoiceCallEffectiveConfig(config, numberRouteKey).config;
      return resolveCallRealtimeProvider(cfg, agentId, effectiveConfig.realtime);
    };
    manager.getRealtimeConversationUnavailableReason = async (agentId, hasOpening, call) =>
      realtimeConversationUnavailableReason(
        (await resolveCallProvider(agentId)).capabilities,
        hasOpening,
        resolveConsultRoute(config.realtime, call).disabled
          ? "auto"
          : config.realtime.consultPolicy,
      );
    const resolveCallRegistration = async (call: CallRecord) => {
      const agentId = resolveCallAgentId(call);
      const resolved = await resolveCallProvider(
        agentId,
        resolveVoiceCallNumberRouteKeyForCall(call),
      );
      return {
        agentId,
        provider: resolved.provider,
        providerConfig: resolved.providerConfig,
        capabilities: resolved.capabilities,
        instructions: resolveRealtimeInstructions(call),
      };
    };
    const realtimeHandler = new RealtimeCallHandler(
      realtimeConfig,
      manager,
      resolveCallRegistration,
      config.serve.path,
      webhookServer.getStreamDisconnectLifecycle(),
      cfg,
      config.voicemail.holdOpeningMaxMs,
    );
    if (config.realtime.toolPolicy !== "none") {
      realtimeHandler.registerToolHandler(
        REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        async (args, callId, handlerContext) => {
          handlerContext.abortSignal?.throwIfAborted();
          const call = manager.getCall(callId);
          if (!call) {
            return { error: `Call "${callId}" not found` };
          }
          const numberRouteKey = resolveVoiceCallNumberRouteKeyForCall(call);
          const effectiveConfig = resolveVoiceCallEffectiveConfig(config, numberRouteKey).config;
          const agentId = resolveCallAgentId(call);
          const {
            disabled,
            pinnedKey: configuredKey,
            scope,
          } = resolveConsultRoute(effectiveConfig.realtime, call);
          if (disabled) {
            return { error: "Agent consultation is disabled for this call." };
          }
          const sessionKey = resolveVoiceCallSessionKey({
            config: { agentId, sessionScope: scope ?? effectiveConfig.sessionScope },
            callId: call.callId,
            phone: call.direction === "outbound" ? call.to : call.from,
            mappedConsult: scope !== undefined,
            explicitSessionKey: scope ? undefined : (configuredKey ?? call.sessionKey),
            coreSession: cfg.session,
          });
          if (scope === "main" && sessionKey === "global") {
            return { error: "A phone consult route cannot open the global session." };
          }
          const requesterSessionKey =
            typeof call.metadata?.requesterSessionKey === "string"
              ? call.metadata.requesterSessionKey
              : undefined;
          const sessionCreation =
            readCallSessionCreation(call) ??
            (scope === "per-phone" ? { sandbox: "required" as const } : undefined);
          const pinnedKey = scope === "main" && sessionCreation ? sessionKey : configuredKey;
          const parentKey = scope || pinnedKey ? undefined : requesterSessionKey;
          const assertCallCurrent = () => {
            handlerContext.abortSignal?.throwIfAborted();
            if (manager.getCall(callId) !== call || TerminalStates.has(call.state)) {
              throw new Error(`Call "${callId}" is no longer active`);
            }
          };
          let consultTarget: ReturnType<typeof sessionWorkTargetFromEntry>;
          if (pinnedKey !== undefined) {
            if (
              parseAgentSessionKey(pinnedKey)?.agentId !== agentId ||
              sessionKey !== pinnedKey ||
              isIncognitoSessionKey(pinnedKey)
            ) {
              return { error: `The configured ${call.direction} consult session is not eligible.` };
            }
            const entry = await agentRuntime.session.getSessionEntryAsync({
              agentId,
              storePath: agentRuntime.session.resolveStorePath(cfg.session?.store, { agentId }),
              sessionKey,
              readConsistency: "latest",
            });
            assertCallCurrent();
            consultTarget = sessionWorkTargetFromEntry(entry);
            if (!consultTarget) {
              return {
                error: `The configured ${call.direction} consult session no longer exists.`,
              };
            }
          }
          const modelLockParams = {
            cfg,
            agentRuntime,
            agentId,
            sessionKey,
            spawnedBy: requesterSessionKey,
          };
          await assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(modelLockParams);
          assertCallCurrent();
          if (sessionCreation) {
            await ensureRequiredCallSession({
              agentRuntime,
              agentId,
              storePath: agentRuntime.session.resolveStorePath(cfg.session?.store, { agentId }),
              sessionKey,
              creation: sessionCreation,
              createMissing:
                !pinnedKey &&
                (scope !== undefined ||
                  !(await resolveCallSessionCreation({
                    cfg,
                    agentRuntime,
                    agentId,
                    requesterSessionKey,
                  }))),
            });
            assertCallCurrent();
          }
          const fastContext =
            pinnedKey || scope
              ? { handled: false as const }
              : await resolveRealtimeVoiceFastContextConsult({
                  cfg,
                  agentId,
                  sessionKey,
                  config: effectiveConfig.realtime.fastContext,
                  args,
                  logger: log,
                  labels: {
                    audienceLabel: "caller",
                    contextName: "OpenClaw memory or session context",
                  },
                  liveness: {
                    signal: handlerContext.abortSignal,
                    assertCurrent: assertCallCurrent,
                  },
                });
          assertCallCurrent();
          if (fastContext.handled) {
            await assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(modelLockParams);
            assertCallCurrent();
            return fastContext.result;
          }
          const responseModel = effectiveConfig.responseModel
            ? resolveVoiceResponseModel({
                cfg,
                agentId,
                voiceConfig: effectiveConfig,
                agentRuntime,
              })
            : undefined;
          const toolPolicyCeilingSessionKey = readCallToolPolicyCeilingSessionKey(call);
          const runInServiceContext = params.runInServiceContext ?? (<T>(run: () => T): T => run());
          return await runInServiceContext(() =>
            consultRealtimeVoiceAgent({
              cfg,
              agentRuntime,
              logger: log,
              agentId,
              sessionKey,
              ...consultTarget,
              messageProvider: "voice",
              bootstrapContextMode:
                scope || (pinnedKey && effectiveConfig.realtime.consultSessions)
                  ? "none"
                  : undefined,
              senderId: (call.direction === "inbound" ? call.from : call.to).trim() || undefined,
              senderIsOwner: false,
              lane: "voice",
              runIdPrefix: `voice-realtime-consult:${callId}`,
              args,
              transcript: mapVoiceCallConsultTranscript(call, handlerContext),
              surface: "a live phone call",
              userLabel: "Caller",
              assistantLabel: "Agent",
              questionSourceLabel: "caller",
              runner: "agent-turn",
              provider: responseModel?.provider,
              model: responseModel?.model,
              thinkLevel: effectiveConfig.realtime.consultThinkingLevel,
              fastMode: effectiveConfig.realtime.consultFastMode,
              timeoutMs: effectiveConfig.responseTimeoutMs,
              spawnedBy: parentKey,
              toolPolicyCeilingSessionKey,
              contextMode: parentKey ? "fork" : undefined,
              toolsAllow: (() => {
                if (effectiveConfig.realtime.consultSessions && (scope === "main" || pinnedKey)) {
                  return ["voice_call"];
                }
                const allowed = resolveRealtimeVoiceAgentConsultToolsAllow(
                  effectiveConfig.realtime.toolPolicy,
                );
                return allowed?.length ? [...allowed, "voice_call"] : allowed;
              })(),
              toolBindings: {
                voice_call: { kind: "active-call", callId: call.callId },
              },
              extraSystemPrompt: `${REALTIME_VOICE_CONSULT_SYSTEM_PROMPT} The bound call id is ${JSON.stringify(call.callId)}.\n\n${buildCallBriefInstructions(call)}`,
              abortSignal: handlerContext.abortSignal,
            }),
          );
        },
      );
    }
    manager.playRealtimeVoicemail = (callId, instructions) =>
      realtimeHandler.playVoicemail(callId, instructions);
    manager.beforeCarrierPlayback = (callId) => realtimeHandler.prepareCarrierPlayback(callId);
    if (config.reports.enabled || config.live.transcript || config.voicemail.detection !== "off") {
      manager.beforeCallEnd = (call) => realtimeHandler.drainCall(call.callId);
    }
    webhookServer.setRealtimeHandler(realtimeHandler);
  }
  const delivery =
    (config.reports.enabled || config.live.transcript) &&
    params.deliveryRuntime &&
    params.runInServiceContext
      ? createCallDeliveryRuntime({
          config,
          coreConfig: cfg,
          runtime: params.deliveryRuntime,
          runInServiceContext: params.runInServiceContext,
          manager,
          logger: log,
        })
      : undefined;
  if ((config.reports.enabled || config.live.transcript) && !delivery) {
    log.warn(
      "[voice-call] Reports/live transcript require the plugin delivery runtime; transcripts remain in call history.",
    );
  }
  let tunnelResult: TunnelResult | null = null;
  let stopPromise: Promise<void> | undefined;
  const stop = (suppressErrors = false): Promise<void> => {
    stopPromise ??= (async () => {
      let failure: { error: unknown } | undefined;
      for (const step of [
        () => tunnelResult?.stop(),
        () => cleanupTailscaleExposure(config),
        () => webhookServer.stop(),
        () => delivery?.stop(),
        () => manager.stop(),
      ]) {
        try {
          await step();
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure && !suppressErrors) {
        throw failure.error;
      }
    })();
    return stopPromise;
  };

  const localUrl = await webhookServer.start();

  try {
    let publicUrl: string | null = config.publicUrl ?? null;

    if (!publicUrl && config.tunnel?.provider && config.tunnel.provider !== "none") {
      try {
        tunnelResult = await startTunnel({
          provider: config.tunnel.provider,
          port: config.serve.port,
          tailscalePort: config.tailscale.port,
          path: config.serve.path,
          streamPaths: resolveVoiceCallStreamExposurePaths(config, {
            publicWebhookPath: config.serve.path,
            localWebhookPath: config.serve.path,
          }),
          ngrokAuthToken: config.tunnel.ngrokAuthToken,
          ngrokDomain: config.tunnel.ngrokDomain,
        });
        publicUrl = tunnelResult?.publicUrl ?? null;
      } catch (err) {
        log.error(`[voice-call] Tunnel setup failed: ${formatErrorMessage(err)}`);
      }
    }

    if (!publicUrl && config.tailscale?.mode !== "off") {
      publicUrl = await setupTailscaleExposure(config);
    }

    const webhookUrl = publicUrl ?? localUrl;

    if (
      providerRequiresPublicWebhook(provider.name) &&
      isProviderUnreachableWebhookUrl(webhookUrl)
    ) {
      throw new Error(
        `[voice-call] ${provider.name} requires a publicly reachable webhook URL. ` +
          `Refusing to use local-only webhook ${webhookUrl}. ` +
          "Set plugins.entries.voice-call.config.publicUrl or enable tunnel/tailscale exposure.",
      );
    }

    if (publicUrl) {
      provider.setPublicUrl?.(publicUrl);
    }
    if (publicUrl && config.realtime.enabled) {
      webhookServer.getRealtimeHandler()?.setPublicUrl(publicUrl);
    }

    const realtimeHandler = webhookServer.getRealtimeHandler();
    if (realtimeHandler) {
      manager.streamSessionIssuer = (request) => realtimeHandler.issueStreamSession(request);
    }

    if (provider.name === "twilio" && config.streaming?.enabled) {
      const twilioProvider = provider as TwilioProvider;
      if (ttsRuntime?.textToSpeechTelephony) {
        try {
          const ttsProvider = await createTelephonyTtsProvider({
            coreConfig: cfg,
            ttsOverride: config.tts,
            runtime: ttsRuntime,
            logger: log,
          });
          twilioProvider.setTTSProvider(ttsProvider);
          log.info("[voice-call] Telephony TTS provider configured");
        } catch (err) {
          log.warn(`[voice-call] Failed to initialize telephony TTS: ${formatErrorMessage(err)}`);
        }
      } else {
        log.warn("[voice-call] Telephony TTS unavailable; streaming TTS disabled");
      }

      const mediaHandler = webhookServer.getMediaStreamHandler();
      if (mediaHandler) {
        twilioProvider.setMediaStreamHandler(mediaHandler);
        log.info("[voice-call] Media stream handler wired to provider");
      }
    }

    if (config.realtime.enabled) {
      log.info("[voice-call] Realtime voice enabled");
    }

    await manager.initialize(provider, webhookUrl);

    log.info("[voice-call] Runtime initialized");
    log.info(`[voice-call] Webhook URL: ${webhookUrl}`);

    return {
      config,
      manager,
      webhookServer,
      stop: () => stop(),
    };
  } catch (err) {
    await stop(true);
    throw err;
  }
}
