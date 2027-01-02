import { isAnthropicOAuthApiKey } from "@openclaw/ai/internal/anthropic";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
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

function usesApiKey({ auth, model }: HostAccount): boolean {
  return (
    auth.mode === "api-key" &&
    !(model.api === "anthropic-messages" && isAnthropicOAuthApiKey(auth.apiKey))
  );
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
    let allowKeys = usesApiKey(failed);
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
          (allowKeys || store.profiles[profileId].type !== "api_key"),
      );
      if (!attempt?.profileId) {
        return undefined;
      }
      const { profileId } = attempt;
      tried.add(profileId);
      const next = await params.prepareAccount(profileId, store, signal).catch(skipUnavailable);
      assertCurrent();
      if (
        !next ||
        next.auth.profileId !== profileId ||
        (!allowKeys && next.auth.mode === "api-key")
      ) {
        continue;
      }
      allowKeys &&= usesApiKey(next);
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
