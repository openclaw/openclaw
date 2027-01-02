import { isAnthropicOAuthApiKey, usesFoundryBearerAuth } from "@openclaw/ai/internal/anthropic";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { classifyAssistantFailoverReason } from "./embedded-agent-helpers/assistant-message-failures.js";
import { resolveAuthProfileFailureReason } from "./embedded-agent-runner/run/auth-profile-failure-policy.js";
import { isFailoverError } from "./failover/error.js";
import { AgentHarnessModelRequestPolicyError } from "./harness/errors.js";
import type {
  AgentHarnessIsolatedCompletionAuthorization,
  AgentHarnessIsolatedCompletionResult,
} from "./harness/types.js";
import { isRetryableIsolatedFailure } from "./isolated-completion-output.js";
import { ensureAuthProfileStoreAsync } from "./model-auth.js";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

type HostAccount = Extract<AgentHarnessIsolatedCompletionAuthorization, { owner: "host" }>;

export function isUsageLimitError(error: unknown): boolean {
  return isFailoverError(error) && (error.reason === "rate_limit" || error.reason === "billing");
}

function billingRoute(
  model: HostAccount["model"],
  credential: AuthProfileCredential | HostAccount["auth"],
) {
  const mode = "type" in credential ? credential.type : credential.mode;
  if (mode === "oauth" || mode === "token") {
    return "subscription";
  }
  if (
    model.api !== "anthropic-messages" ||
    model.provider === "github-copilot" ||
    usesFoundryBearerAuth(model)
  ) {
    return "paid";
  }
  if ("keyRef" in credential && credential.keyRef && !credential.key) {
    return "unresolved";
  }
  const key =
    "mode" in credential ? credential.apiKey : "key" in credential ? credential.key : undefined;
  return isAnthropicOAuthApiKey(key) ? "subscription" : "paid";
}

function skipUnavailable(error: unknown) {
  if (error instanceof AgentHarnessModelRequestPolicyError || isRecordedModelFallbackStop(error)) {
    throw error;
  }
  return undefined;
}

export async function completeWithOtherAccounts(params: {
  context: Pick<
    Parameters<typeof prepareAgentRuntimeAuth>[0],
    "config" | "agentId" | "agentDir" | "workspaceDir" | "metadataSnapshot"
  >;
  failed: HostAccount;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
  remainingTimeoutMs: () => number;
  prepareAccount: (
    profileId: string,
    store: AuthProfileStore,
    signal: AbortSignal,
  ) => Promise<HostAccount>;
  complete: (
    account: HostAccount,
    signal: AbortSignal,
  ) => Promise<AgentHarnessIsolatedCompletionResult>;
}) {
  const { context, failed } = params;
  const { provider, id: modelId, api: modelApi, baseUrl: modelBaseUrl } = failed.model;
  const budget = AbortSignal.timeout(Math.floor(params.remainingTimeoutMs() / 2));
  const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, budget]) : budget;
  const assertCurrent = () => {
    params.assertCurrent();
    signal.throwIfAborted();
  };
  const retry = async () => {
    const tried = new Set([failed.auth.profileId]);
    let allowKeys = billingRoute(failed.model, failed.auth) === "paid";
    for (;;) {
      const store = await ensureAuthProfileStoreAsync(context.agentDir, {
        readOnly: true,
        allowKeychainPrompt: false,
        config: context.config,
      });
      assertCurrent();
      const { attempts } = prepareAgentRuntimeAuth({
        ...context,
        provider,
        modelId,
        modelApi,
        modelBaseUrl,
        authProfileStore: store,
      });
      const attempt = attempts.find(
        ({ profileId }) =>
          profileId &&
          !tried.has(profileId) &&
          store.profiles[profileId] &&
          (allowKeys || billingRoute(failed.model, store.profiles[profileId]) !== "paid"),
      );
      if (!attempt?.profileId) {
        return undefined;
      }
      const { profileId } = attempt;
      tried.add(profileId);
      const next = await params.prepareAccount(profileId, store, signal).catch(skipUnavailable);
      assertCurrent();
      if (!next || next.auth.profileId !== profileId) {
        continue;
      }
      const route = billingRoute(next.model, next.auth);
      if (!allowKeys && route !== "subscription") {
        continue;
      }
      allowKeys &&= route === "paid";
      try {
        const result = await params.complete(next, signal);
        assertCurrent();
        if (!isRetryableIsolatedFailure(result.assistant)) {
          return result;
        }
        if (
          !resolveAuthProfileFailureReason({
            failoverReason: classifyAssistantFailoverReason(result.assistant),
            providerStarted: true,
          })
        ) {
          return undefined;
        }
      } catch (error) {
        assertCurrent();
        if (!isUsageLimitError(error) || isRecordedModelFallbackStop(error)) {
          throw error;
        }
      }
    }
  };
  try {
    return await racePromiseWithAbortSignal(
      () => trackAsyncWork(retry),
      signal,
      (aborted) => aborted.reason,
    );
  } catch (error) {
    params.assertCurrent();
    return skipUnavailable(error);
  }
}
