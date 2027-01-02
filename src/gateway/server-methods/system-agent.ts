import {
  buildSystemAgentInferenceUnavailableErrorDetails,
  buildSystemAgentSessionInvalidatedErrorDetails,
  ErrorCodes,
  errorShape,
  validateSystemAgentChatParams,
  validateSystemAgentChatHistoryParams,
  validateSystemAgentSetupActivateParams,
  validateSystemAgentSetupActivateStartParams,
  validateSystemAgentSetupAuthStartParams,
  validateSystemAgentSetupRuntimeStartParams,
  validateSystemAgentSetupDetectParams,
  validateSystemAgentSetupAutoParams,
  validateSystemAgentSetupVerifyParams,
  type SystemAgentChatParams,
  type SystemAgentChatQuestion,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveNativeModelPrimary } from "../../agents/agent-scope-config.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import {
  SystemAgentChatEngine,
  SystemAgentWizardAnswerError,
} from "../../system-agent/chat-engine.js";
import {
  acknowledgeSystemAgentGreetingDelivery,
  buildSystemAgentGreetingQuestion,
  createSystemAgentGreetingCache,
  loadSystemAgentGreetingFacts,
  resolveSystemAgentGreeting,
} from "../../system-agent/greeting.js";
import {
  isSystemAgentInferenceUnavailableError,
  SystemAgentInferenceUnavailableError,
} from "../../system-agent/inference-error.js";
import { buildNewAgentWelcome } from "../../system-agent/new-agent-welcome.js";
import { buildOnboardingWelcome } from "../../system-agent/onboarding-welcome.js";
import { parseSystemAgentConfigCommand } from "../../system-agent/operations-parse.js";
import {
  createSystemAgentTranscriptStore,
  readTranscriptTailAsync,
} from "../../system-agent/transcript-store.js";
import type { SystemAgentWorkerSession } from "../../system-agent/worker-session.js";
import { WizardSession } from "../../wizard/session.js";
import { isChannelAccountStopped } from "../channel-health-policy.js";
import { createSystemAgentWorkerSession } from "../system-agent-worker-session.js";
import { openFirstRunWelcome, startFirstRunWelcome } from "./first-run-welcome.js";
import {
  authenticatedProfileUnavailableError,
  isGatewayClientProfilePending,
} from "./gateway-client-identity.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import {
  runExclusiveSystemAgentSetupActivation,
  respondSetupAdmissionBusy,
  SetupAdmissionBusyError,
  startGatewayWizard,
} from "./setup-admission.js";
import type { GatewaySystemAgentSession as SystemAgentChatSession } from "./shared-types.js";
import { prepareDelegatedSystemAgentApproval } from "./system-agent-approval.js";
import { sanitizeSystemAgentChatParams } from "./system-agent-chat-params.js";
import {
  buildSystemAgentChatResult,
  buildSystemAgentRejoinResult,
  getSystemAgentChatInputError,
  persistSystemAgentEngineHistory,
  runSystemAgentChatInput,
} from "./system-agent-chat-turn.js";
import {
  activateGatewaySetupInference,
  createSystemAgentGatewayRuntime,
  runSystemAgentGatewayTask,
  verifyGatewaySetupInference,
} from "./system-agent-execution.js";
import { resolveSystemAgentSessionOwnerKey } from "./system-agent-session-owner.js";
import { runSetupActivation, startSetupActivationWizard } from "./system-agent-setup-wizard.js";
import { withSystemAgentTemplateRequests } from "./system-agent-templates.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

export type { SystemAgentChatSession };

const MAX_SYSTEM_AGENT_SESSIONS = 8;
const SYSTEM_AGENT_SEED_HISTORY_LIMIT = 30;
const DEFAULT_SYSTEM_AGENT_HISTORY_LIMIT = 100;
const PROVIDER_AUTH_SESSION_TIMEOUT_MS = 25 * 60 * 1000;
const PROVIDER_PREPARE_SESSION_TIMEOUT_MS = 2 * 60 * 60 * 1000;
async function acknowledgeDeliveredSystemAgentWelcome(
  session: SystemAgentChatSession,
  cacheStore: ReturnType<typeof createSystemAgentGreetingCache>,
): Promise<void> {
  const auditSequence = session.welcomeAuditSequence;
  if (auditSequence === undefined) {
    return;
  }
  await acknowledgeSystemAgentGreetingDelivery({ auditSequence, cacheStore });
  delete session.welcomeAuditSequence;
}

async function evictOldestSession(
  sessions: Map<string, SystemAgentChatSession>,
  context: GatewayRequestContext,
): Promise<void> {
  if (sessions.size < MAX_SYSTEM_AGENT_SESSIONS) {
    return;
  }
  let oldestKey: string | undefined;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const [key, session] of sessions) {
    if (session.lastUsedAt < oldestAt) {
      oldestAt = session.lastUsedAt;
      oldestKey = key;
    }
  }
  if (oldestKey !== undefined) {
    const oldest = sessions.get(oldestKey);
    if (oldest?.pendingApproval) {
      await context.systemAgentApprovalManager?.expire(
        oldest.pendingApproval.id,
        "session-evicted",
      );
    }
    await oldest?.engine.dispose();
    sessions.delete(oldestKey);
  }
}

export const systemAgentHandlers: GatewayRequestHandlers = {
  "openclaw.setup.welcome": openFirstRunWelcome,
  "openclaw.setup.welcome.start": startFirstRunWelcome,
  "openclaw.chat.history": defineValidatedGatewayHandler(
    "openclaw.chat.history",
    validateSystemAgentChatHistoryParams,
    async (options) => {
      const { params, respond } = options;
      const authority = readGatewayRequestMutationAuthority(options);
      authority.assertCurrent();
      const turns = await readTranscriptTailAsync(
        params.limit ?? DEFAULT_SYSTEM_AGENT_HISTORY_LIMIT,
      );
      authority.assertCurrent();
      respond(true, { turns }, undefined);
    },
  ),
  "openclaw.setup.detect": defineValidatedGatewayHandler(
    "openclaw.setup.detect",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      const { detectSetupInference } = await import("../../system-agent/setup-inference.js");
      respond(true, await detectSetupInference(params.agentId), undefined);
    },
  ),
  "openclaw.setup.options": defineValidatedGatewayHandler(
    "openclaw.setup.options",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      const { listManualSetupInferenceDetection } =
        await import("../../system-agent/setup-inference.js");
      respond(true, await listManualSetupInferenceDetection(params.agentId), undefined);
    },
  ),
  "openclaw.setup.auto": defineValidatedGatewayHandler(
    "openclaw.setup.auto",
    validateSystemAgentSetupAutoParams,
    async ({ context, respond }) => {
      try {
        const { runGatewayAutomaticSetup } = await import("./system-agent-setup-auto.js");
        respond(true, await runGatewayAutomaticSetup(context), undefined);
      } catch (error) {
        if (!(error instanceof SetupAdmissionBusyError)) {
          throw error;
        }
        respondSetupAdmissionBusy(respond);
      }
    },
  ),
  "openclaw.setup.verify": defineValidatedGatewayHandler(
    "openclaw.setup.verify",
    validateSystemAgentSetupVerifyParams,
    async ({ params, respond, context }) => {
      await runSystemAgentGatewayTask(async () => {
        const result = await verifyGatewaySetupInference({
          runtime: defaultRuntime,
          context,
          ...params,
        });
        respond(true, result, undefined);
      });
    },
  ),
  "openclaw.setup.runtime.start": defineValidatedGatewayHandler(
    "openclaw.setup.runtime.start",
    validateSystemAgentSetupRuntimeStartParams,
    async (request) => {
      const { params } = request;
      await startGatewayWizard({
        request,
        sessionId: params.sessionId,
        connectionBound: true,
        createSession: (assertCurrent) =>
          new WizardSession(
            async (prompter, signal, runnerSession) => {
              const { setupNativeRuntime } =
                await import("../../system-agent/setup-native-runtime.js");
              await setupNativeRuntime({
                ...params,
                prompter,
                signal,
                assertCurrent,
                onCommitStarted: () => runnerSession.lockCancellation(),
              });
            },
            { timeoutMs: PROVIDER_AUTH_SESSION_TIMEOUT_MS },
          ),
      });
    },
  ),
  "openclaw.setup.auth.start": defineValidatedGatewayHandler(
    "openclaw.setup.auth.start",
    validateSystemAgentSetupAuthStartParams,
    async (request) => {
      const { sessionId, ...activation } = request.params;
      await startSetupActivationWizard({
        request,
        sessionId,
        ownerKey: resolveSystemAgentSessionOwnerKey({ client: request.client }),
        isLocalClient: request.client?.internal?.isLocalClient === true,
        activation: { ...activation, kind: "provider-auth" },
        askForSaved: async (prompter) => {
          const { askForSavedFreeStartChoice } =
            await import("../../system-agent/saved-free-start.js");
          return await askForSavedFreeStartChoice({
            authChoice: activation.authChoice,
            config: request.context.getRuntimeConfig(),
            agentId: activation.agentId,
            prompter,
          });
        },
        timeoutMs: PROVIDER_AUTH_SESSION_TIMEOUT_MS,
      });
    },
  ),
  "openclaw.setup.activate.start": defineValidatedGatewayHandler(
    "openclaw.setup.activate.start",
    validateSystemAgentSetupActivateStartParams,
    async (request) => {
      const { sessionId, ...activation } = request.params;
      await startSetupActivationWizard({
        request,
        sessionId,
        activation,
        timeoutMs: PROVIDER_AUTH_SESSION_TIMEOUT_MS,
      });
    },
  ),
  "openclaw.setup.prepare.start": defineValidatedGatewayHandler(
    "openclaw.setup.prepare.start",
    validateSystemAgentSetupAuthStartParams,
    async (request) => {
      const { sessionId, ...activation } = request.params;
      await startGatewayWizard({
        request,
        sessionId,
        createSession: (assertCurrent) =>
          new WizardSession(
            async (prompter, signal, runnerSession) => {
              const { readSetupConfigFileSnapshot } = await import("../../wizard/setup.shared.js");
              const snapshot = await readSetupConfigFileSnapshot();
              const before = snapshot.exists ? snapshot.sourceConfig : {};
              const modelRef = await runSetupActivation({
                activation: { ...activation, kind: "provider-auth", selectModel: false },
                prompter,
                signal,
                runnerSession,
                assertCurrent,
              });
              if (
                !before.models?.providers?.[modelRef.split("/", 1)[0]!] ||
                !resolveNativeModelPrimary(
                  before,
                  activation.agentId ?? resolveDefaultAgentId(before),
                )
              ) {
                runnerSession.setPreparedModelRef(modelRef);
              }
            },
            { timeoutMs: PROVIDER_PREPARE_SESSION_TIMEOUT_MS },
          ),
      });
    },
  ),
  "openclaw.setup.activate": defineValidatedGatewayHandler(
    "openclaw.setup.activate",
    validateSystemAgentSetupActivateParams,
    async ({ params, respond }) => {
      try {
        const result = await runExclusiveSystemAgentSetupActivation(() =>
          activateGatewaySetupInference({
            ...params,
            surface: "gateway",
            runtime: createSystemAgentGatewayRuntime(),
          }),
        );
        respond(true, result, undefined);
      } catch (error) {
        if (!(error instanceof SetupAdmissionBusyError)) {
          throw error;
        }
        respondSetupAdmissionBusy(respond);
      }
    },
  ),
  "openclaw.chat": withSystemAgentTemplateRequests(async (options) => {
    const { params: rawParams, respond, client, context } = options;
    const reject = (error: ReturnType<typeof errorShape>) => respond(false, undefined, error);
    const authority = readGatewayRequestMutationAuthority(options);
    const approvalSignals = getGatewayToolCallerIdentity()?.approvalSignals;
    const inputParams = sanitizeSystemAgentChatParams(rawParams);
    const trustedAgentRuntime = client?.internal?.agentRuntimeIdentity;
    if (!assertValidParams(inputParams, validateSystemAgentChatParams, "openclaw.chat", respond)) {
      return;
    }
    const params: SystemAgentChatParams = trustedAgentRuntime
      ? {
          ...inputParams,
          delegation: {
            agentId: trustedAgentRuntime.agentId,
            sessionKey: trustedAgentRuntime.sessionKey,
            ...(trustedAgentRuntime.turnSourceChannel
              ? { turnSourceChannel: trustedAgentRuntime.turnSourceChannel }
              : {}),
            ...(trustedAgentRuntime.turnSourceTo
              ? { turnSourceTo: trustedAgentRuntime.turnSourceTo }
              : {}),
            ...(trustedAgentRuntime.turnSourceAccountId
              ? { turnSourceAccountId: trustedAgentRuntime.turnSourceAccountId }
              : {}),
            ...(trustedAgentRuntime.turnSourceThreadId !== undefined
              ? { turnSourceThreadId: trustedAgentRuntime.turnSourceThreadId }
              : {}),
          },
        }
      : inputParams;
    const inputError = getSystemAgentChatInputError(params);
    if (inputError) {
      reject(errorShape(ErrorCodes.INVALID_REQUEST, inputError));
      return;
    }
    authority.assertCurrent();
    const env = { ...process.env };
    let ownedSession: SystemAgentChatSession | undefined;
    const assertSessionCurrent = () => {
      if (context.systemAgentSessions.get(params.sessionId) !== ownedSession) {
        throw new Error(
          "This OpenClaw chat changed while the change was being saved. Check the current settings before making a new request.",
        );
      }
    };
    const transcript = createSystemAgentTranscriptStore({
      env,
      assertCurrent: assertSessionCurrent,
    });
    const greetingCache = createSystemAgentGreetingCache({
      env,
      assertCurrent: assertSessionCurrent,
    });
    const assertSessionStoresCurrent = () => {
      transcript.assertCurrent();
      greetingCache.assertCurrent();
    };
    const assertInitializationCurrent = () => {
      options.signal?.throwIfAborted();
      if (approvalSignals) {
        for (const signal of approvalSignals) {
          signal.throwIfAborted();
        }
      }
      assertSessionStoresCurrent();
    };
    let workerSession: SystemAgentWorkerSession | undefined;
    const signals = [options.signal, ...(approvalSignals ?? [])].filter(
      (signal): signal is AbortSignal => Boolean(signal),
    );
    const workerSignal = signals.length ? AbortSignal.any(signals) : undefined;
    let requestEnded = false;
    const askWorker = async (message?: string) => {
      if (!workerSession) {
        throw new Error("This Ask OpenClaw chat has no required worker.");
      }
      const assertCurrent = () => {
        if (requestEnded) {
          throw new Error("This Ask OpenClaw request has ended.");
        }
        authority.assertCurrent();
        assertInitializationCurrent();
      };
      const worker = await workerSession
        .prepareRun(assertCurrent, workerSignal)
        .catch(async (error: unknown) => {
          const { redactSetupInferenceError } =
            await import("../../system-agent/setup-inference-core.js");
          throw new SystemAgentInferenceUnavailableError("conversation", [
            await redactSetupInferenceError(error),
          ]);
        });
      const { runSystemAgentWorkerConversation } =
        await import("../../system-agent/worker-conversation.js");
      return runSystemAgentWorkerConversation({ worker, message });
    };
    const pending = await runSystemAgentGatewayTask(async () => {
      ownedSession = context.systemAgentSessions.get(params.sessionId);
      authority.assertCurrent();
      assertSessionStoresCurrent();
      const sessions = context.systemAgentSessions;
      const sessionId = params.sessionId;
      const ownerKey = resolveSystemAgentSessionOwnerKey({
        delegation: params.delegation,
        client,
      });
      if (!ownerKey) {
        if (isGatewayClientProfilePending(client)) {
          reject(authenticatedProfileUnavailableError());
          return undefined;
        }
        reject(errorShape(ErrorCodes.INVALID_REQUEST, "OpenClaw caller identity unavailable."));
        return undefined;
      }
      const boundSession = sessions.get(sessionId);
      if (boundSession && boundSession.ownerKey !== ownerKey) {
        reject(
          errorShape(ErrorCodes.INVALID_REQUEST, "OpenClaw session belongs to another caller.", {
            details: buildSystemAgentSessionInvalidatedErrorDetails(),
          }),
        );
        return undefined;
      }
      if (params.reset) {
        const existing = sessions.get(sessionId);
        await transcript.appendReset();
        sessions.delete(sessionId);
        ownedSession = undefined;
        if (existing?.pendingApproval) {
          await context.systemAgentApprovalManager?.expire(
            existing.pendingApproval.id,
            "session-reset",
          );
        }
        await existing?.engine.dispose();
      }
      let session = sessions.get(sessionId);
      if ((params.wizardAnswer !== undefined || params.wizardCancel !== undefined) && !session) {
        reject(
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            params.wizardCancel !== undefined
              ? "No active OpenClaw chat session is awaiting that wizard cancel."
              : "No active OpenClaw chat session is awaiting that wizard answer.",
            { details: buildSystemAgentSessionInvalidatedErrorDetails() },
          ),
        );
        return undefined;
      }
      workerSession = session?.workerSession;
      if (
        session &&
        !workerSession &&
        !params.delegation &&
        context.getRuntimeConfig().cloudWorkers?.requiredProfile
      ) {
        reject(
          errorShape(
            ErrorCodes.UNAVAILABLE,
            "The required worker profile changed. Start a new Ask OpenClaw session.",
            { details: buildSystemAgentSessionInvalidatedErrorDetails() },
          ),
        );
        return undefined;
      }
      let greetingAuditSequence: number | undefined;
      const welcomeOnly =
        params.wizardAnswer === undefined &&
        params.wizardCancel === undefined &&
        (params.message === undefined || !params.message.trim());
      if (!session) {
        const requiredProfile = params.delegation
          ? undefined
          : context.getRuntimeConfig().cloudWorkers?.requiredProfile;
        workerSession = requiredProfile
          ? createSystemAgentWorkerSession(context, requiredProfile)
          : undefined;
        const verifyInference = async () => {
          const { verifySystemAgentInferenceWithFallback } =
            await import("../../system-agent/inference-fallback.js");
          return verifySystemAgentInferenceWithFallback({
            ...(params.delegation ? { requestingAgentId: params.delegation.agentId } : {}),
            runtime: defaultRuntime,
          });
        };
        const exactConfig =
          params.message !== undefined && parseSystemAgentConfigCommand(params.message) !== null;
        const inference = exactConfig || workerSession ? undefined : await verifyInference();
        if (inference && !inference.ok) {
          reject(
            errorShape(
              ErrorCodes.UNAVAILABLE,
              `OpenClaw requires working inference: ${inference.error}`,
              {
                details: buildSystemAgentInferenceUnavailableErrorDetails(),
              },
            ),
          );
          return undefined;
        }
        const engine = new SystemAgentChatEngine({
          surface: "gateway",
          deps: {
            gatewayHostLifecycle: context.hostLifecycle,
            applyPluginRuntime: context.applyPluginLifecycleChange,
            isChannelAccountStopped: (channel, accountId) =>
              isChannelAccountStopped(
                context.getRuntimeSnapshot({ channelId: channel, inspectAccounts: false })
                  .channelAccounts[channel]?.[accountId],
              ),
          },
          ...(workerSession
            ? { disposeWorkerSession: workerSession.dispose }
            : inference?.ok
              ? { verifiedInference: inference.binding }
              : {
                  prepareInference: async () => {
                    const prepared = await verifyInference();
                    if (!prepared.ok) {
                      throw new SystemAgentInferenceUnavailableError("conversation", [
                        prepared.error,
                      ]);
                    }
                    return prepared.binding;
                  },
                }),
          operatorApprovalOnly: params.delegation !== undefined,
          ...(params.delegation?.agentId ? { requesterAgentId: params.delegation.agentId } : {}),
        });
        let persistWelcome = !exactConfig && !welcomeOnly;
        let welcome: string;
        let welcomeQuestion: SystemAgentChatQuestion | undefined;
        try {
          if (!params.reset) {
            const turns = await transcript.readTail(SYSTEM_AGENT_SEED_HISTORY_LIMIT, true);
            assertInitializationCurrent();
            engine.seedHistory(turns.map(({ role, text }) => ({ role, text })));
          }
          const welcomeHistoryStart = engine.historyLength();
          if (workerSession) {
            const guidance =
              "Your required worker can answer setup questions. To inspect or change this Gateway, use Settings or enter an exact config command here.";
            welcome = welcomeOnly ? [await askWorker(), guidance].join("\n\n") : guidance;
            engine.noteAssistantMessage(welcome);
          } else if (exactConfig) {
            welcome =
              "Ready for exact config commands. Natural-language setup requires working inference.";
          } else if (params.welcomeVariant === "onboarding") {
            const onboardingWelcome = await buildOnboardingWelcome({
              engine,
              locale: client?.connect.locale,
            });
            welcome = onboardingWelcome.text;
            welcomeQuestion = onboardingWelcome.question;
          } else if (params.welcomeVariant === "new-agent") {
            welcome = await buildNewAgentWelcome({ engine });
          } else {
            const overview = await engine.loadOverview();
            const facts = await loadSystemAgentGreetingFacts({ env, cacheStore: greetingCache });
            assertInitializationCurrent();
            greetingAuditSequence = facts.auditSequence;
            persistWelcome ||= facts.recentExternalEdit;
            welcome = await resolveSystemAgentGreeting({
              overview,
              facts,
              planner: (plannerParams) => engine.planGreeting(plannerParams),
              allowInference: welcomeOnly,
              cacheStore: greetingCache,
              cacheOwner: sessions,
            });
            assertInitializationCurrent();
            welcomeQuestion = buildSystemAgentGreetingQuestion(overview, facts);
            engine.noteAssistantMessage(welcome);
          }
          if (persistWelcome) {
            await persistSystemAgentEngineHistory(engine, welcomeHistoryStart, transcript);
          }
          await evictOldestSession(sessions, context);
          assertInitializationCurrent();
        } catch (error) {
          await engine.dispose().catch(() => undefined);
          if (!isSystemAgentInferenceUnavailableError(error)) {
            throw error;
          }
          reject(
            errorShape(
              ErrorCodes.UNAVAILABLE,
              error.message,
              workerSession
                ? { details: buildSystemAgentInferenceUnavailableErrorDetails() }
                : undefined,
            ),
          );
          return undefined;
        }
        session = {
          engine,
          workerSession,
          welcome,
          optionalWelcome: !workerSession && params.welcomeVariant === undefined && !persistWelcome,
          ...(!exactConfig && params.welcomeVariant === "new-agent"
            ? { newAgentWelcome: welcome }
            : {}),
          ...(welcomeQuestion ? { welcomeQuestion } : {}),
          ...(greetingAuditSequence !== undefined
            ? { welcomeAuditSequence: greetingAuditSequence }
            : {}),
          lastUsedAt: Date.now(),
          ownerKey,
        };
        sessions.set(sessionId, session);
        ownedSession = session;
        if (welcomeOnly) {
          respond(
            true,
            {
              sessionId,
              reply: session.welcome,
              optionalWelcome: session.optionalWelcome,
              action: "none",
              ...(session.welcomeQuestion ? { question: session.welcomeQuestion } : {}),
            },
            undefined,
          );
          await acknowledgeDeliveredSystemAgentWelcome(session, greetingCache);
          return undefined;
        }
      }
      session.lastUsedAt = Date.now();
      if (welcomeOnly) {
        if (params.welcomeVariant === "new-agent" && !session.workerSession) {
          const interaction = session.engine.decorateRejoinReply({ text: "", action: "none" });
          if (
            !interaction.wizardInputPending &&
            !interaction.sensitive &&
            !interaction.step &&
            !interaction.question &&
            !session.pendingApproval &&
            !session.engine.getPendingOperatorProposal()
          ) {
            session.newAgentWelcome ??= await buildNewAgentWelcome({ engine: session.engine });
            respond(
              true,
              { sessionId, reply: session.newAgentWelcome, optionalWelcome: false, action: "none" },
              undefined,
            );
            return undefined;
          }
        }
        respond(
          true,
          buildSystemAgentRejoinResult({
            sessionId,
            welcome: session.welcome,
            optionalWelcome: session.optionalWelcome,
            ...(session.welcomeQuestion ? { welcomeQuestion: session.welcomeQuestion } : {}),
            engine: session.engine,
          }),
          undefined,
        );
        await acknowledgeDeliveredSystemAgentWelcome(session, greetingCache);
        return undefined;
      }
      const historyStart = session.engine.historyLength();
      let reply: Awaited<ReturnType<SystemAgentChatEngine["handle"]>>;
      let resolveProposal:
        | Awaited<ReturnType<typeof prepareDelegatedSystemAgentApproval>>
        | undefined;
      try {
        if (params.delegation) {
          resolveProposal = await prepareDelegatedSystemAgentApproval({
            context,
            sessions,
            session,
            sessionId,
            delegation: params.delegation,
            ...(trustedAgentRuntime ? { trustedAgentRuntime } : {}),
          });
        }
        const turnReply = await runSystemAgentChatInput({
          engine: session.engine,
          input: params,
          ...(workerSession ? { askWorker } : {}),
          assertCurrent: authority.assertCurrent,
        });
        if (!turnReply) {
          reject(errorShape(ErrorCodes.INVALID_REQUEST, "OpenClaw chat input is missing."));
          return undefined;
        }
        reply = turnReply;
      } catch (error) {
        await persistSystemAgentEngineHistory(session.engine, historyStart, transcript);
        if (error instanceof SystemAgentWizardAnswerError) {
          reject(errorShape(ErrorCodes.INVALID_REQUEST, error.message));
          return undefined;
        }
        if (!isSystemAgentInferenceUnavailableError(error)) {
          throw error;
        }
        if (sessions.get(sessionId)?.engine === session.engine) {
          sessions.delete(sessionId);
        }
        try {
          await session.engine.dispose();
        } catch {}
        reject(
          errorShape(ErrorCodes.UNAVAILABLE, error.message, {
            details: buildSystemAgentSessionInvalidatedErrorDetails(),
          }),
        );
        return undefined;
      }
      let pendingApproval: SystemAgentChatSession["pendingApproval"];
      if (resolveProposal) {
        const proposal = session.engine.getPendingOperatorProposal();
        if (proposal) {
          const resolution = await resolveProposal(proposal);
          if (resolution.kind === "completed") {
            reply = resolution.reply;
          } else {
            pendingApproval = resolution;
          }
        }
      }
      await persistSystemAgentEngineHistory(session.engine, historyStart, transcript);
      if (pendingApproval) {
        return pendingApproval;
      }
      assertSessionStoresCurrent();
      respond(true, buildSystemAgentChatResult({ sessionId, reply }), undefined);
      return undefined;
    }).finally(() => {
      requestEnded = true;
    });
    if (pending) {
      const reply = await racePromiseWithAbortSignal(pending.completion, getAsyncWorkSignal());
      assertSessionStoresCurrent();
      respond(true, buildSystemAgentChatResult({ sessionId: params.sessionId, reply }), undefined);
    }
  }),
};
