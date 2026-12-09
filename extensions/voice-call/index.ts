import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  resolvePluginServiceAcceptedCallWork,
  type PluginServiceAcceptedCallWork,
} from "openclaw/plugin-sdk/realtime-voice";
import { normalizeAgentId, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { resolvePluginServiceScheduler } from "openclaw/plugin-sdk/runtime";
import {
  asNonArrayRecord as asParamRecord,
  asOptionalRecord,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { jsonResult as json } from "openclaw/plugin-sdk/tool-results";
import {
  definePluginEntry,
  type GatewayRequestHandlerOptions,
  type OpenClawPluginApi,
} from "./api.js";
import { VOICE_CALL_CLI_DESCRIPTOR } from "./cli-output-mode.js";
import { createVoiceCallRuntime, type VoiceCallRuntime } from "./runtime-entry.js";
import { resolveCallSessionCreation } from "./src/call-session-creation.js";
import {
  createVoiceCallCommandService,
  VoiceCallCommandInputError,
} from "./src/command-service.js";
import {
  normalizeVoiceCallConfig,
  resolveVoiceCallConfig,
  validateProviderConfig,
  type VoiceCallConfig,
} from "./src/config.js";
import { TELEPHONY_DEFAULT_TTS_TIMEOUT_MS } from "./src/telephony-tts.js";
import { VoiceCallToolSchema } from "./src/tool-schema.js";

const VOICE_CALL_WRITE_METHOD_SCOPE = { scope: "operator.write" as const };
const VOICE_CALL_READ_METHOD_SCOPE = { scope: "operator.read" as const };

type VoiceCallContinueOperationResultPayload =
  | { operationId: string; status: "pending"; pollTimeoutMs: number }
  | { operationId: string; status: "completed"; result: { success: true; transcript?: string } }
  | { operationId: string; status: "failed"; error: string };

const voiceCallConfigSchema = {
  parse(value: unknown): VoiceCallConfig {
    const config = asOptionalRecord(value) ?? {};
    const enabled = typeof config.enabled === "boolean" ? config.enabled : true;
    return normalizeVoiceCallConfig({
      ...config,
      enabled,
      provider: config.provider ?? (enabled ? "mock" : undefined),
    });
  },
};

function isCliOnlyProcess(): boolean {
  return process.env.OPENCLAW_CLI === "1" && !process.argv.slice(2).includes("gateway");
}

const VOICE_CALL_RUNTIME_COORDINATOR_KEY = Symbol.for("openclaw.voice-call.runtimeCoordinator");

type VoiceCallRuntimeRegistration = {
  acceptedCalls?: Promise<PluginServiceAcceptedCallWork>;
  scheduler?: PluginServiceSchedulerV1;
  runInServiceContext?: <T>(run: () => T) => T;
  serviceHealth?: Parameters<
    Parameters<OpenClawPluginApi["registerService"]>[0]["start"]
  >[0]["serviceHealth"];
  ensureRuntime: () => Promise<VoiceCallRuntime>;
};

class VoiceCallRuntimeLifecycleError extends Error {}

function getVoiceCallRuntimeCoordinator(): { current?: VoiceCallRuntimeRegistration } {
  return resolveGlobalSingleton(VOICE_CALL_RUNTIME_COORDINATOR_KEY, () => ({}));
}

export default definePluginEntry({
  id: "voice-call",
  name: "Voice Call",
  description: "Voice-call plugin with Telnyx/Twilio/Plivo providers",
  configSchema: voiceCallConfigSchema,
  register(api: OpenClawPluginApi) {
    const config = resolveVoiceCallConfig(voiceCallConfigSchema.parse(api.pluginConfig));
    const validation = validateProviderConfig(config);

    const runtimeCoordinator = getVoiceCallRuntimeCoordinator();
    let runtimePromise: Promise<VoiceCallRuntime> | undefined;
    const runtimeRegistration: VoiceCallRuntimeRegistration = {
      ensureRuntime: async () => {
        if (!config.enabled) {
          throw new Error("Voice call disabled in plugin config");
        }
        if (!validation.valid) {
          throw new Error(validation.errors.join("; "));
        }
        if (
          (config.reports.enabled || config.live.transcript) &&
          !runtimeRegistration.runInServiceContext
        ) {
          throw new VoiceCallRuntimeLifecycleError(
            "Voice call requester reporting requires service startup",
          );
        }
        const scheduler = runtimeRegistration.scheduler;
        if (!scheduler || scheduler.signal.aborted) {
          throw new VoiceCallRuntimeLifecycleError(
            "Voice call service is not running; start the Gateway and retry",
          );
        }
        try {
          runtimePromise ??= (async () =>
            createVoiceCallRuntime({
              acceptedCalls: await (runtimeRegistration.acceptedCalls ??=
                resolvePluginServiceAcceptedCallWork("voicecall")),
              scheduler,
              config,
              coreConfig: api.config,
              agentRuntime: api.runtime.agent,
              stateRuntime: api.runtime.state,
              ttsRuntime: api.runtime.tts,
              deliveryRuntime: api.runtime,
              runInServiceContext: runtimeRegistration.runInServiceContext,
              logger: api.logger,
            }))();
          const runtime = await runtimePromise;
          if (runtimeRegistration.scheduler !== scheduler || scheduler.signal.aborted) {
            throw new VoiceCallRuntimeLifecycleError("Voice call service is no longer running");
          }
          runtimeRegistration.serviceHealth?.clearFailure();
          return runtime;
        } catch (error) {
          if (!(error instanceof VoiceCallRuntimeLifecycleError)) {
            runtimePromise = undefined;
            runtimeRegistration.serviceHealth?.reportFailure(error);
          }
          throw error;
        }
      },
    };
    const continueOperations = new Map<string, VoiceCallContinueOperationResultPayload>();
    const continueCoreConfig = api.config;
    const ensureRuntime = () => (runtimeCoordinator.current ?? runtimeRegistration).ensureRuntime();
    const commands = createVoiceCallCommandService(
      ensureRuntime,
      () =>
        (runtimeCoordinator.current ?? runtimeRegistration).acceptedCalls ??
        resolvePluginServiceAcceptedCallWork("voicecall"),
    );
    // A call's turns start later on carrier webhooks that no longer know who placed it.
    const resolveCreation = (params: {
      client?: GatewayRequestHandlerOptions["client"];
      requesterSessionKey?: string;
      agentId?: string;
    }) =>
      resolveCallSessionCreation({
        cfg: api.runtime.config.current({ clone: true }),
        agentRuntime: api.runtime.agent,
        agentId: params.agentId ?? normalizeAgentId(config.agentId),
        client: params.client ?? undefined,
        requesterSessionKey: params.requesterSessionKey,
      });
    const registerGatewayCommand = (
      method: string,
      handler: (options: GatewayRequestHandlerOptions) => unknown,
      scope: typeof VOICE_CALL_WRITE_METHOD_SCOPE | typeof VOICE_CALL_READ_METHOD_SCOPE,
    ) => {
      api.registerGatewayMethod(
        method,
        async (options: GatewayRequestHandlerOptions) => {
          try {
            options.respond(true, await handler(options));
          } catch (err) {
            const code =
              err instanceof VoiceCallCommandInputError
                ? ErrorCodes.INVALID_REQUEST
                : ErrorCodes.UNAVAILABLE;
            options.respond(false, undefined, errorShape(code, formatErrorMessage(err)));
          }
        },
        scope,
      );
    };

    registerGatewayCommand(
      "voicecall.initiate",
      async ({ params, client }) => {
        const message = normalizeOptionalString(params?.message);
        if (!message) {
          throw new VoiceCallCommandInputError("message required");
        }
        const requesterSessionKey = normalizeOptionalString(params?.requesterSessionKey);
        return await commands.initiate({
          to: normalizeOptionalString(params?.to),
          message,
          mode:
            params?.mode === "notify" || params?.mode === "conversation" ? params.mode : undefined,
          sessionKey: normalizeOptionalString(params?.sessionKey),
          requesterSessionKey,
          sessionCreation: await resolveCreation({ client, requesterSessionKey }),
          brief: params?.brief,
        });
      },
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.steer",
      ({ params, client, hasCurrentClientAuthority, signal }) => {
        const scopes = client?.connect.scopes ?? [];
        const operator = scopes.includes("operator.write") || scopes.includes("operator.admin");
        if (params.mode !== undefined && params.mode !== "say" && params.mode !== "guidance") {
          throw new VoiceCallCommandInputError("mode must be say or guidance");
        }
        return commands.steer({
          callId: normalizeOptionalString(params.callId),
          message: normalizeOptionalString(params.message),
          mode: params.mode,
          requesterSessionKey: client?.internal?.agentToolCaller?.sessionKey,
          operator,
          assertCurrent: () => {
            signal?.throwIfAborted();
            if (hasCurrentClientAuthority && !hasCurrentClientAuthority()) {
              throw new VoiceCallCommandInputError("Steering caller authority expired");
            }
          },
        });
      },
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.continue",
      ({ params }) =>
        commands.continueCall(
          normalizeOptionalString(params?.callId),
          normalizeOptionalString(params?.message),
        ),
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.continue.start",
      async ({ params }) => {
        const request = await commands.prepareContinue(
          normalizeOptionalString(params?.callId),
          normalizeOptionalString(params?.message),
        );
        const operationId = randomUUID();
        const ttsTimeoutMs =
          request.rt.config.tts?.timeoutMs ??
          config.tts?.timeoutMs ??
          continueCoreConfig.tts?.timeoutMs ??
          TELEPHONY_DEFAULT_TTS_TIMEOUT_MS;
        const pollTimeoutMs = resolveTimerTimeoutMs(
          request.rt.config.transcriptTimeoutMs + ttsTimeoutMs + 30_000,
          30_000,
        );
        const operation: VoiceCallContinueOperationResultPayload = {
          operationId,
          status: "pending",
          pollTimeoutMs,
        };
        continueOperations.set(operationId, operation);
        // Speech/TTS/transcript work continues while the caller polls this registration.
        void request
          .run()
          .then((result) => {
            continueOperations.set(operationId, {
              operationId,
              status: "completed",
              result: { success: true, transcript: result.transcript },
            });
          })
          .catch((err: unknown) => {
            continueOperations.set(operationId, {
              operationId,
              status: "failed",
              error: formatErrorMessage(err),
            });
          })
          .finally(() => {
            setTimeout(() => continueOperations.delete(operationId), 5 * 60 * 1000).unref();
          });
        return operation;
      },
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.continue.result",
      ({ params }) => {
        const operationId = normalizeOptionalString(params?.operationId);
        if (!operationId) {
          throw new VoiceCallCommandInputError("operationId required");
        }
        const operation = continueOperations.get(operationId);
        if (operation && operation.status !== "pending") {
          continueOperations.delete(operationId);
        }
        if (!operation) {
          throw new VoiceCallCommandInputError("operation not found");
        }
        return operation;
      },
      VOICE_CALL_READ_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.speak",
      ({ params }) =>
        commands.speak({
          callId: normalizeOptionalString(params?.callId),
          message: normalizeOptionalString(params?.message),
          allowTwimlFallback: params?.allowTwimlFallback !== false,
        }),
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.dtmf",
      ({ params }) =>
        commands.sendDtmf(
          normalizeOptionalString(params?.callId),
          normalizeOptionalString(params?.digits),
        ),
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.end",
      ({ params }) => commands.endCall(normalizeOptionalString(params?.callId)),
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.status",
      ({ params }) =>
        commands.status(
          normalizeOptionalString(params?.callId) ?? normalizeOptionalString(params?.sid),
        ),
      VOICE_CALL_READ_METHOD_SCOPE,
    );

    registerGatewayCommand(
      "voicecall.start",
      async ({ params, client }) => {
        const to = normalizeOptionalString(params?.to);
        const requestedAgentId = normalizeOptionalString(params?.agentId);
        const normalizedAgentId = requestedAgentId ? normalizeAgentId(requestedAgentId) : undefined;
        const pluginOwnerId = normalizeOptionalString(client?.internal?.pluginRuntimeOwnerId);
        if (
          requestedAgentId &&
          (!pluginOwnerId || normalizedAgentId !== requestedAgentId.toLowerCase())
        ) {
          throw new VoiceCallCommandInputError(
            "agentId requires a trusted plugin caller and a valid agent id",
          );
        }
        if (!to) {
          throw new VoiceCallCommandInputError("to required");
        }
        const requesterSessionKey = normalizeOptionalString(params?.requesterSessionKey);
        return await commands.initiate({
          to,
          message: normalizeOptionalString(params?.message),
          mode:
            params?.mode === "notify" || params?.mode === "conversation" ? params.mode : undefined,
          dtmfSequence: normalizeOptionalString(params?.dtmfSequence),
          sessionKey: normalizeOptionalString(params?.sessionKey),
          requesterSessionKey,
          sessionCreation: await resolveCreation({
            client,
            requesterSessionKey,
            agentId: normalizedAgentId,
          }),
          brief: params?.brief,
          agentId: normalizedAgentId,
        });
      },
      VOICE_CALL_WRITE_METHOD_SCOPE,
    );

    api.registerTool((toolContext) => {
      const activeCallBinding = asOptionalRecord(toolContext.toolBindings?.voice_call);
      const boundRuntimeRegistration =
        activeCallBinding?.kind === "active-call" ? runtimeCoordinator.current : undefined;
      const boundScheduler = boundRuntimeRegistration?.scheduler;
      const assertActiveCallAuthority = () => {
        if (
          !boundRuntimeRegistration ||
          !boundScheduler ||
          runtimeCoordinator.current !== boundRuntimeRegistration ||
          boundRuntimeRegistration.scheduler !== boundScheduler ||
          boundScheduler.signal.aborted
        ) {
          throw new VoiceCallCommandInputError(
            "The bound realtime call service is no longer active.",
          );
        }
      };
      return {
        name: "voice_call",
        label: "Voice Call",
        description: "Make phone calls and have voice conversations via the voice-call plugin.",
        parameters: VoiceCallToolSchema,
        async execute(_toolCallId, params, signal) {
          const rawParams = asParamRecord(params);
          const requesterSessionKey = normalizeOptionalString(toolContext.sessionKey);
          // Agent ownership and requester lineage come from trusted tool context.
          // Some harnesses omit agentId but retain its canonical session key.
          const contextAgentId =
            normalizeOptionalString(toolContext.agentId) ??
            parseAgentSessionKey(requesterSessionKey)?.agentId;
          const agentId = contextAgentId ? normalizeAgentId(contextAgentId) : undefined;
          try {
            // Preserve tool error precedence: runtime availability is checked before model input.
            const rt = await ensureRuntime();
            const callScope = await (async () => {
              const binding = toolContext.toolBindings?.voice_call;
              if (!isRecord(binding)) {
                return undefined;
              }
              const callId = normalizeOptionalString(binding.callId);
              if (binding.kind !== "active-call" || !callId) {
                return undefined;
              }
              if (rawParams.action !== "end_call") {
                throw new VoiceCallCommandInputError("This realtime consult may only end_call.");
              }
              const requestedCallId = normalizeOptionalString(rawParams.callId);
              if (requestedCallId && requestedCallId !== callId) {
                throw new VoiceCallCommandInputError(
                  `This realtime consult is bound to call ${callId}.`,
                );
              }
              // Admit call control before awaiting lookup. The service owns accepted actions;
              // cancelling the consult must not interrupt their delivery or settlement.
              assertActiveCallAuthority();
              signal?.throwIfAborted();
              const activeCall = await rt.manager.getCallForStream(callId);
              if (!activeCall || activeCall.callId !== callId) {
                throw new VoiceCallCommandInputError(
                  "The bound realtime call is no longer active.",
                );
              }
              return {
                callId,
                execution: { runtime: rt, assertAuthority: assertActiveCallAuthority },
              };
            })();
            const initiateParams = {
              to: normalizeOptionalString(rawParams.to),
              message: normalizeOptionalString(rawParams.message),
              dtmfSequence: normalizeOptionalString(rawParams.dtmfSequence),
              agentId,
              requesterSessionKey,
              brief: rawParams.brief,
            };
            // A tool-placed call keeps the placing session's required sandbox.
            const placeCall = async () => ({
              ...initiateParams,
              sessionCreation: await resolveCreation({ requesterSessionKey, agentId }),
            });
            if (typeof rawParams.action === "string") {
              switch (rawParams.action) {
                case "initiate_call": {
                  const message = initiateParams.message;
                  if (!message) {
                    throw new VoiceCallCommandInputError("message required");
                  }
                  return json(
                    await commands.initiate({
                      ...(await placeCall()),
                      mode:
                        rawParams.mode === "notify" || rawParams.mode === "conversation"
                          ? rawParams.mode
                          : undefined,
                    }),
                  );
                }
                case "steer_call":
                  if (
                    rawParams.mode !== undefined &&
                    rawParams.mode !== "say" &&
                    rawParams.mode !== "guidance"
                  ) {
                    throw new VoiceCallCommandInputError("mode must be say or guidance");
                  }
                  return json(
                    await commands.steer({
                      callId: normalizeOptionalString(rawParams.callId),
                      message: initiateParams.message,
                      mode: rawParams.mode,
                      requesterSessionKey,
                      assertCurrent: () => signal?.throwIfAborted(),
                    }),
                  );
                case "continue_call":
                  return json(
                    await commands.continueCall(
                      normalizeOptionalString(rawParams.callId),
                      initiateParams.message,
                    ),
                  );
                case "speak_to_user":
                  return json(
                    await commands.speak({
                      callId: normalizeOptionalString(rawParams.callId),
                      message: initiateParams.message,
                    }),
                  );
                case "send_dtmf":
                  return json(
                    await commands.sendDtmf(
                      normalizeOptionalString(rawParams.callId),
                      normalizeOptionalString(rawParams.digits),
                    ),
                  );
                case "end_call":
                  if (!callScope) {
                    signal?.throwIfAborted();
                  }
                  return json(
                    await commands.endCall(
                      callScope?.callId ?? normalizeOptionalString(rawParams.callId),
                      callScope?.execution,
                    ),
                  );
                case "get_status": {
                  const callId = normalizeOptionalString(rawParams.callId);
                  if (!callId) {
                    throw new VoiceCallCommandInputError("callId required");
                  }
                  return json(await commands.status(callId));
                }
              }
            }

            const mode = rawParams.mode ?? "call";
            if (mode === "status") {
              const sid = normalizeOptionalString(rawParams.sid) ?? "";
              if (!sid) {
                throw new Error("sid required for status");
              }
              return json(await commands.status(sid));
            }

            return json(await commands.initiate(await placeCall(), "to required for call"));
          } catch (err) {
            return json({
              error: formatErrorMessage(err),
            });
          }
        },
      };
    });

    api.registerCli(
      async ({ program }) => {
        const { registerVoiceCallCli } = await import("./src/cli.js");
        registerVoiceCallCli({
          program,
          config,
          coreConfig: api.config,
          ensureRuntime: () => {
            runtimeRegistration.scheduler = resolvePluginServiceScheduler();
            return ensureRuntime();
          },
          stateRuntime: api.runtime.state,
        });
      },
      { commands: ["voicecall"], descriptors: [VOICE_CALL_CLI_DESCRIPTOR] },
    );

    api.registerService({
      id: "voicecall",
      apiVersion: 3,
      start: (ctx) => {
        if (isCliOnlyProcess()) {
          return;
        }
        runtimeRegistration.scheduler = ctx.scheduler;
        runtimeRegistration.acceptedCalls = resolvePluginServiceAcceptedCallWork(
          "voicecall",
          ctx.sessionWork,
        );
        const serviceContext = AsyncLocalStorage.snapshot();
        runtimeRegistration.runInServiceContext = (run) => serviceContext(run);
        runtimeRegistration.serviceHealth = ctx.serviceHealth;
        runtimeCoordinator.current = runtimeRegistration;
        if (!config.enabled) {
          return;
        }
        if (!validation.valid) {
          const error = new Error(`setup incomplete: ${validation.errors.join("; ")}`);
          ctx.serviceHealth?.reportFailure(error);
          api.logger.error(`[voice-call] Runtime not started: ${error.message}`);
          return;
        }
        void runtimeRegistration.ensureRuntime().catch((err: unknown) => {
          if (err instanceof VoiceCallRuntimeLifecycleError) {
            return;
          }
          ctx.serviceHealth?.reportFailure(err);
          api.logger.error(`[voice-call] Failed to start runtime: ${formatErrorMessage(err)}`);
        });
      },
      stop: async () => {
        const pending = runtimePromise;
        runtimeRegistration.scheduler = undefined;
        try {
          await (await pending)?.stop();
        } finally {
          runtimePromise = undefined;
          runtimeRegistration.runInServiceContext = undefined;
          runtimeRegistration.acceptedCalls = undefined;
          runtimeRegistration.serviceHealth = undefined;
        }
      },
    });
  },
});
