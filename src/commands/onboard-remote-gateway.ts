import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  SystemAgentChatResult,
  SystemAgentSetupDetectResult,
  SystemAgentSetupVerifyResult,
  WizardNextParams,
  WizardNextResult,
  WizardStartResult,
} from "../../packages/gateway-protocol/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDeviceIdentityForGatewayCall } from "../gateway/call-device-auth.js";
import {
  isGatewayClientRequestError,
  isGatewayTransportError,
  type CallGatewayCliOptions,
} from "../gateway/call.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import type {
  ActivateSetupInferenceParams,
  ActivateSetupInferenceResult,
  SetupInferenceDetection,
} from "../system-agent/setup-inference.js";
import { sleep } from "../utils/sleep.js";
import { t } from "../wizard/i18n/index.js";
import { WizardCancelledError, type WizardPrompter } from "../wizard/prompts.js";
import { answerGatewayWizardStep, completeGatewayBrowserStep } from "./gateway-wizard-step.js";
import { requestOnboardingWelcome } from "./onboard-welcome.js";

const GATEWAY_SETUP_DETECT_TIMEOUT_MS = 40_000;
const GATEWAY_SETUP_ACTIVATE_TIMEOUT_MS = 150_000;
const GATEWAY_CODEX_SETUP_ACTIVATE_TIMEOUT_MS = 480_000;
const getGatewaySetupVerifyTimeoutMs = () =>
  resolveTimeoutMs("commands.onboard-remote-gateway.gateway-setup-verify", 30_000);
const getGatewaySystemAgentChatTimeoutMs = () =>
  resolveTimeoutMs("commands.onboard-remote-gateway.gateway-system-agent-chat", 190_000);
const GATEWAY_RESTART_WAIT_TIMEOUT_MS = 45_000;
const GATEWAY_SIGN_IN_POLL_TIMEOUT_MS = 30_000;
const GATEWAY_OFFLINE_CANCEL_TIMEOUT_MS = 5_000;
const GATEWAY_RESTART_IDENTITY_ERROR =
  "Inference settings were saved, but the Gateway did not provide a boot identity. Update and restart the remote Gateway, then run onboarding again.";

type RemoteGatewayInferenceTarget = {
  config: OpenClawConfig;
  gatewayUrl: string;
  configuredRemote?: boolean;
  token?: string;
  password?: string;
  tlsFingerprint?: string;
};

function toSetupInferenceDetection(result: SystemAgentSetupDetectResult): SetupInferenceDetection {
  return {
    ...result,
    candidates: result.candidates.map((candidate) => ({
      ...candidate,
      recommended: false,
    })),
    authOptions: result.authOptions ?? [],
    recommendedInstalls: result.recommendedInstalls ?? [],
    unavailableCandidates: result.unavailableCandidates ?? [],
  };
}

function activationTimeoutMs(kind: ActivateSetupInferenceParams["kind"]): number {
  return kind === "codex-cli"
    ? resolveTimeoutMs(
        "commands.onboard-remote-gateway.gateway-codex-setup-activate",
        GATEWAY_CODEX_SETUP_ACTIVATE_TIMEOUT_MS,
      )
    : resolveTimeoutMs(
        "commands.onboard-remote-gateway.gateway-setup-activate",
        GATEWAY_SETUP_ACTIVATE_TIMEOUT_MS,
      );
}

export async function runRemoteGatewayInferenceOnboarding(
  target: RemoteGatewayInferenceTarget,
  runtime: RuntimeEnv = defaultRuntime,
): Promise<void> {
  const { callGatewayCli } = await import("../gateway/call.js");
  const { runGuidedOnboarding } = await import("./onboard-guided.js");
  const boundConfig: OpenClawConfig = {
    ...target.config,
    gateway: {
      ...target.config.gateway,
      mode: "remote",
      remote: {
        ...target.config.gateway?.remote,
        url: target.gatewayUrl,
        ...(target.configuredRemote ? {} : { transport: "direct" as const }),
      },
    },
  };
  const explicitAuth = Boolean(target.token || target.password);
  const connection = {
    ...(explicitAuth && !target.configuredRemote ? { url: target.gatewayUrl } : {}),
    ...(target.token ? { token: target.token } : {}),
    ...(target.password ? { password: target.password } : {}),
    ...(target.tlsFingerprint ? { tlsFingerprint: target.tlsFingerprint } : {}),
  };
  let gatewayWorkspace: string | undefined;

  const request = async <T>(
    params: Pick<
      CallGatewayCliOptions,
      "method" | "params" | "onHelloOk" | "signal" | "deviceIdentity"
    > & { timeoutMs: number },
  ): Promise<T> =>
    await callGatewayCli<T>({
      ...params,
      config: boundConfig,
      ...connection,
      ignoreEnvUrlOverride: true,
    });

  const detect = async (): Promise<SetupInferenceDetection> => {
    const result = await request<SystemAgentSetupDetectResult>({
      method: "openclaw.setup.detect",
      params: {},
      timeoutMs: resolveTimeoutMs(
        "commands.onboard-remote-gateway.gateway-setup-detect",
        GATEWAY_SETUP_DETECT_TIMEOUT_MS,
      ),
    });
    const detection = toSetupInferenceDetection(result);
    gatewayWorkspace = detection.workspace;
    return detection;
  };

  const activate = async (
    params: ActivateSetupInferenceParams,
  ): Promise<ActivateSetupInferenceResult> => {
    let activationBootId: string | undefined;
    const sessionId = randomUUID();
    const prompter: WizardPrompter =
      params.prompter ?? (await import("../wizard/clack-prompter.js")).createClackPrompter();
    let result: WizardNextResult | undefined;
    let shownDeviceCode: string | undefined;
    let gatewayOffline = false;
    try {
      // The Gateway starts a new provider sign-in through its own method; the other one refuses it.
      const signIn = params.kind === "provider-auth";
      let lastContact = 0;
      const contact = () => {
        if (signIn) {
          lastContact = performance.now();
        }
      };
      const offlineBudgetMs = () =>
        lastContact + GATEWAY_RESTART_WAIT_TIMEOUT_MS - performance.now();
      const send = async (answer?: WizardNextParams["answer"]) => {
        const current = await request<WizardNextResult>({
          method: "wizard.next",
          params: { sessionId, ...(answer ? { answer } : {}) },
          signal: params.signal,
          timeoutMs: signIn
            ? Math.max(1, Math.min(GATEWAY_SIGN_IN_POLL_TIMEOUT_MS, offlineBudgetMs()))
            : activationTimeoutMs(params.kind),
          onHelloOk: contact,
        });
        contact();
        return current;
      };
      const poll = async (answer?: WizardNextParams["answer"]) => {
        try {
          return await send(answer);
        } catch (error) {
          if (!signIn || !isGatewayTransportError(error)) {
            throw error;
          }
          gatewayOffline = offlineBudgetMs() <= 0;
          if (gatewayOffline) {
            throw error;
          }
          return undefined;
        }
      };
      const advance = async (answer?: WizardNextParams["answer"]) => {
        let current = await poll(answer);
        while (!current) {
          await sleep(1_000, params.signal);
          current = await poll();
        }
        return current;
      };
      result = await request<WizardStartResult>({
        method: signIn ? "openclaw.setup.auth.start" : "openclaw.setup.activate.start",
        params: {
          sessionId,
          ...(params.modelTarget ? { modelTarget: params.modelTarget } : {}),
          ...(params.agentId ? { agentId: params.agentId } : {}),
          ...(params.authChoice !== undefined ? { authChoice: params.authChoice } : {}),
          ...(gatewayWorkspace ? { workspace: gatewayWorkspace } : {}),
          ...(signIn
            ? {}
            : {
                kind: params.kind,
                ...(params.modelRef !== undefined ? { modelRef: params.modelRef } : {}),
                ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
              }),
        },
        timeoutMs: activationTimeoutMs(params.kind),
        onHelloOk: (hello) => {
          activationBootId = hello.server.bootId?.trim();
        },
      });
      while (!result.done) {
        params.signal?.throwIfAborted();
        const step: WizardNextResult["step"] = result.step;
        let answer: { stepId: string; value: unknown } | undefined;
        if (step) {
          if (result.error) {
            await prompter.note(result.error);
          }
          if (step.externalUrl) {
            await prompter.note(step.externalUrl, "Open this URL to continue");
          }
          if (step.deviceCode && step.deviceCode.code !== shownDeviceCode) {
            shownDeviceCode = step.deviceCode.code;
            await prompter.note(step.message ?? shownDeviceCode, step.title ?? "Device code");
          }
          if (step.type === "text" && step.externalUrl) {
            contact();
            result = await completeGatewayBrowserStep({
              step,
              signal: params.signal,
              prompt: async (signal) => await answerGatewayWizardStep(step, prompter, { signal }),
              poll,
              submit: advance,
            });
            continue;
          }
          const value: unknown =
            (step.type === "confirm" || step.type === "action") && step.executor === "gateway"
              ? undefined
              : await answerGatewayWizardStep(step, prompter);
          if (step.type !== "progress" && step.executor !== "gateway") {
            answer = { stepId: step.id, value };
          }
        }
        contact();
        result = await advance(answer);
      }
    } catch (error) {
      if (!result?.done && (result !== undefined || !isGatewayClientRequestError(error))) {
        try {
          await request({
            method: "wizard.cancel",
            params: { sessionId, closeInput: true },
            timeoutMs: gatewayOffline
              ? GATEWAY_OFFLINE_CANCEL_TIMEOUT_MS
              : activationTimeoutMs(params.kind),
          });
        } catch (cancelError) {
          throw new AggregateError(
            [error, cancelError],
            "Remote activation failed and its setup session could not be closed.",
            { cause: cancelError },
          );
        }
      }
      throw error;
    }
    if (result.status === "cancelled") {
      throw new WizardCancelledError(result.error);
    }
    if (result.activationRejection && result.error) {
      return { ok: false, status: result.activationRejection.status, error: result.error };
    }
    const activation = result.modelActivation;
    if (!activation) {
      throw new Error(result.error ?? "Gateway setup ended without a verified activation.");
    }
    const restartBootId = activation.gatewayRestartRequired ? activationBootId : undefined;
    if (activation.gatewayRestartRequired && !restartBootId) {
      throw new Error(GATEWAY_RESTART_IDENTITY_ERROR);
    }
    const restartDeadline =
      performance.now() +
      resolveTimeoutMs(
        "commands.onboard-remote-gateway.gateway-restart-wait",
        GATEWAY_RESTART_WAIT_TIMEOUT_MS,
      );
    let retryDelayMs = 250;
    for (;;) {
      const remainingBeforeAttemptMs = restartDeadline - performance.now();
      if (restartBootId && remainingBeforeAttemptMs <= 0) {
        throw new Error(
          "Inference settings were saved, but the Gateway did not finish restarting and verifying inference. Check the remote Gateway, then run onboarding again.",
        );
      }
      const restartWait = new AbortController();
      let requestedDelay = retryDelayMs;
      try {
        const verification = await request<SystemAgentSetupVerifyResult>({
          method: "openclaw.setup.verify",
          params: {
            ...(params.modelTarget ? { modelTarget: params.modelTarget } : {}),
            ...(params.agentId ? { agentId: params.agentId } : {}),
          },
          timeoutMs: restartBootId
            ? Math.min(getGatewaySetupVerifyTimeoutMs(), remainingBeforeAttemptMs)
            : getGatewaySetupVerifyTimeoutMs(),
          signal: restartWait.signal,
          onHelloOk: (hello) => {
            if (!restartBootId) {
              return;
            }
            const bootId = hello.server.bootId?.trim();
            if (!bootId || bootId === restartBootId) {
              restartWait.abort(bootId ? "unchanged-boot" : "missing-boot");
            }
          },
        });
        if (!restartBootId || verification.ok || verification.status !== "unavailable") {
          const requestedModelRef = params.modelRef || undefined;
          const requestedModelTarget = params.modelTarget || undefined;
          if (activation.modelTarget !== requestedModelTarget) {
            throw new Error(
              "Gateway activated a different model role than the selected connection. Refresh model setup and try again.",
            );
          }
          if (requestedModelRef && activation.modelRef.trim() !== requestedModelRef.trim()) {
            throw new Error(
              `Gateway activated ${activation.modelRef}, not the selected ${requestedModelRef}.`,
            );
          }
          if (!verification.ok) {
            throw new Error(`Gateway inference verification failed: ${verification.error}`);
          }
          if (verification.modelRef.trim() !== activation.modelRef.trim()) {
            throw new Error(
              `Gateway verified ${verification.modelRef}, not the activated ${activation.modelRef}.`,
            );
          }
          if (verification.modelTarget !== activation.modelTarget) {
            throw new Error(
              "Gateway verified a different model role than the activated connection.",
            );
          }
          return { ok: true, ...activation, latencyMs: verification.latencyMs, lines: [] };
        }
      } catch (error) {
        if (restartWait.signal.reason === "missing-boot") {
          throw new Error(GATEWAY_RESTART_IDENTITY_ERROR, { cause: error });
        }
        const retryable =
          restartBootId &&
          (restartWait.signal.reason === "unchanged-boot" ||
            isGatewayTransportError(error) ||
            (isGatewayClientRequestError(error) && error.retryable));
        if (!retryable) {
          throw error;
        }
        if (isGatewayClientRequestError(error)) {
          requestedDelay = error.retryAfterMs ?? retryDelayMs;
        }
      }
      await delay(Math.min(requestedDelay, Math.max(0, restartDeadline - performance.now())));
      retryDelayMs = Math.min(retryDelayMs * 2, 2_000);
    }
  };

  await runGuidedOnboarding({}, runtime, {
    detect,
    activate,
    listSavedCandidates: async () =>
      (await detect()).candidates.filter((entry) => entry.kind.startsWith("saved-auth:")),
    handoffMode: "chat",
    runSetupMemoryImportStep: async () => ({ status: "skipped", providers: [] }),
    runSystemAgentChat: async () => {
      const { createClackPrompter } = await import("../wizard/clack-prompter.js");
      const prompter = createClackPrompter();
      await prompter.intro("OpenClaw");
      const deviceIdentity = await resolveDeviceIdentityForGatewayCall();
      const sessionId = randomUUID();
      let reply = await request<SystemAgentChatResult>({
        method: "openclaw.chat",
        deviceIdentity,
        params: { sessionId, welcomeVariant: "onboarding" },
        timeoutMs: getGatewaySystemAgentChatTimeoutMs(),
      });

      let agentDraft: SystemAgentChatResult["agentDraft"];
      try {
        for (;;) {
          await prompter.note(reply.reply, "OpenClaw");
          if (reply.action === "exit") {
            await prompter.outro("OpenClaw setup finished.");
            return;
          }
          if (reply.action === "open-agent") {
            agentDraft = reply.agentDraft;
            await prompter.outro("Opening your agent…");
            break;
          }
          const message = await prompter.text({
            message: "Reply to OpenClaw",
            ...(reply.sensitive ? { sensitive: true } : {}),
            validate: (value) => (value.trim() ? undefined : "Required"),
          });
          reply = await request<SystemAgentChatResult>({
            method: "openclaw.chat",
            deviceIdentity,
            params: { sessionId, message },
            timeoutMs: getGatewaySystemAgentChatTimeoutMs(),
          });
        }
      } catch (error) {
        if (error instanceof WizardCancelledError) {
          await prompter.outro("OpenClaw setup paused.");
          return;
        }
        throw error;
      }

      const { runTui } = await import("../tui/tui.js");
      const welcomeSession = await requestOnboardingWelcome(boundConfig, connection);
      await runTui({
        config: boundConfig,
        deliver: false,
        ...(welcomeSession
          ? { session: welcomeSession }
          : agentDraft === "hatch"
            ? { message: t("wizard.finalize.bootstrapHatchMessage") }
            : {}),
        boundGateway: {
          url: target.gatewayUrl,
          ...(target.configuredRemote ? { configuredRemote: true } : {}),
          ...(target.token ? { token: target.token } : {}),
          ...(target.password ? { password: target.password } : {}),
          ...(target.tlsFingerprint ? { tlsFingerprint: target.tlsFingerprint } : {}),
        },
      });
    },
  });
}
