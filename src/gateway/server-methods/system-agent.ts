import { randomUUID } from "node:crypto";
import {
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
} from "../../../packages/gateway-protocol/src/index.js";
import { extractAgentRunText } from "../../agents/agent-run-result.js";
import {
  resolveAmbientOwnerAgentId,
  resolveNativeModelPrimary,
} from "../../agents/agent-scope-config.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { defaultRuntime } from "../../runtime.js";
import { WizardSession } from "../../wizard/session.js";
import { agentWaitHandler } from "./agent.js";
import { openFirstRunWelcome, startFirstRunWelcome } from "./first-run-welcome.js";
import {
  runExclusiveSystemAgentSetupActivation,
  respondSetupAdmissionBusy,
  SetupAdmissionBusyError,
  startGatewayWizard,
} from "./setup-admission.js";
import {
  activateGatewaySetupInference,
  createSystemAgentGatewayRuntime,
  runSystemAgentGatewayTask,
  verifyGatewaySetupInference,
} from "./system-agent-execution.js";
import { resolveSystemAgentSessionOwnerKey } from "./system-agent-session-owner.js";
import { runSetupActivation, startSetupActivationWizard } from "./system-agent-setup-wizard.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers, RespondFn } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const PROVIDER_AUTH_SESSION_TIMEOUT_MS = 25 * 60 * 1000;
const PROVIDER_PREPARE_SESSION_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const LEGACY_CHAT_WAIT_MS = 10 * 60 * 1000;
const LEGACY_CHAT_UPDATE_REPLY =
  "Ask OpenClaw now runs as a normal chat. Update this app to continue setup here, or open Chats.";

type Frame = { ok: boolean; payload?: unknown; error?: Parameters<RespondFn>[2] };

/** Calls a sibling handler and returns its first response. */
async function callHandler(
  handler: (options: GatewayRequestHandlerOptions) => Promise<void> | void,
  options: GatewayRequestHandlerOptions,
  method: string,
  params: Record<string, unknown>,
): Promise<Frame> {
  let frame: Frame | undefined;
  await handler({
    ...options,
    req: { ...options.req, method, params },
    params,
    respond: (ok, payload, error) => {
      frame ??= { ok, payload, error };
    },
  });
  return (
    frame ?? { ok: false, error: errorShape(ErrorCodes.UNAVAILABLE, `${method} did not respond`) }
  );
}

/**
 * Compatibility for clients shipped since 2026.7: one `openclaw.chat` request runs one turn on an
 * ordinary session and returns its reply in the old result shape.
 */
async function forwardLegacyChat(options: GatewayRequestHandlerOptions): Promise<void> {
  const { params, respond, context } = options;
  // SAFETY: validateSystemAgentChatParams admitted these params before this handler runs.
  const { sessionId, message } = params as { sessionId: string; message?: string };
  if (!message?.trim()) {
    respond(true, { sessionId, reply: LEGACY_CHAT_UPDATE_REPLY, action: "none" });
    return;
  }
  const agentId = resolveAmbientOwnerAgentId(context.getRuntimeConfig());
  const { agentRunHandler } = await import("./agent-run-handler.js");
  const started = await callHandler(agentRunHandler, options, "agent", {
    message,
    agentId,
    sessionKey: `agent:${agentId}:openclaw-${sessionId}`,
    createSessionIfMissing: true,
    idempotencyKey: randomUUID(),
  });
  // SAFETY: only reads runId, which is type-checked on the next line.
  const runId = (started.payload as { runId?: unknown } | undefined)?.runId;
  if (!started.ok || typeof runId !== "string") {
    respond(
      false,
      undefined,
      started.error ?? errorShape(ErrorCodes.UNAVAILABLE, "run not started"),
    );
    return;
  }
  const done = await callHandler(agentWaitHandler, options, "agent.wait", {
    runId,
    timeoutMs: LEGACY_CHAT_WAIT_MS,
  });
  // SAFETY: agent.wait answers with its run result; status and error are checked before use.
  const result = done.payload as Parameters<typeof extractAgentRunText>[0] & {
    status?: string;
    error?: string;
  };
  if (!done.ok || result?.status !== "ok") {
    respond(
      false,
      undefined,
      done.error ??
        errorShape(ErrorCodes.UNAVAILABLE, result?.error ?? "Ask OpenClaw did not finish"),
    );
    return;
  }
  respond(true, { sessionId, reply: extractAgentRunText(result) ?? "Done.", action: "none" });
}

export const systemAgentHandlers: GatewayRequestHandlers = {
  "openclaw.setup.welcome": openFirstRunWelcome,
  "openclaw.setup.welcome.start": startFirstRunWelcome,
  "openclaw.setup.detect": defineValidatedGatewayHandler(
    "openclaw.setup.detect",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      const { detectSetupInference } = await import("../../setup-inference/setup-inference.js");
      respond(true, await detectSetupInference(params.agentId), undefined);
    },
  ),
  "openclaw.setup.options": defineValidatedGatewayHandler(
    "openclaw.setup.options",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      const { listManualSetupInferenceDetection } =
        await import("../../setup-inference/setup-inference.js");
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
                await import("../../setup-inference/setup-native-runtime.js");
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
  "openclaw.chat": defineValidatedGatewayHandler(
    "openclaw.chat",
    validateSystemAgentChatParams,
    forwardLegacyChat,
  ),
  // Ask OpenClaw history now lives in ordinary sessions; old clients see an empty tail.
  "openclaw.chat.history": defineValidatedGatewayHandler(
    "openclaw.chat.history",
    validateSystemAgentChatHistoryParams,
    ({ respond }) => respond(true, { turns: [] }, undefined),
  ),
};
