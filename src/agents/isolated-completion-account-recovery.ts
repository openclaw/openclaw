import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getProviderRateLimitState } from "../llm/provider-rate-limit.js";
import type { AssistantMessage, Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { advanceAuthProfileCandidate } from "./auth-profiles/advance.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { AgentHarnessModelRequestPolicyError } from "./harness/errors.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { prepareIsolatedHarnessAuth } from "./isolated-completion-harness-auth.js";
import {
  isRetryableIsolatedFailure,
  requireIsolatedAssistantText,
} from "./isolated-completion-output.js";
import { ensureAuthProfileStoreAsync, type ResolvedProviderAuth } from "./model-auth.js";
import {
  completeWithAuthProfileFailover,
  type SimpleCompletionAuthProfiles,
} from "./simple-completion-profile-failover.js";
import type { PreparedSimpleCompletionModel } from "./simple-completion.types.js";

const log = createSubsystemLogger("agents/isolated-completion");

type PreparedModel = Extract<PreparedSimpleCompletionModel, { model: Model }>;

type AccountRecoveryParams = Parameters<typeof prepareIsolatedHarnessAuth>[0] & {
  failedAuth: Pick<ResolvedProviderAuth, "profileId" | "mode">;
  remainingTimeoutMs: () => number;
  prepareAccount: (profileId: string) => Promise<PreparedModel>;
  complete: (prepared: PreparedModel, signal: AbortSignal) => Promise<AssistantMessage>;
};

export async function completeWithOtherAccounts(
  params: AccountRecoveryParams,
): Promise<AssistantMessage | undefined> {
  const budget = AbortSignal.timeout(Math.floor(params.remainingTimeoutMs() / 2));
  const { abortSignal } = params.request;
  const signal = abortSignal ? AbortSignal.any([abortSignal, budget]) : budget;
  const assertCurrent = () => {
    params.assertCurrent();
    signal.throwIfAborted();
  };
  let rejected: { error: unknown } | undefined;
  const complete: AccountRecoveryParams["complete"] = async (prepared) => {
    try {
      const assistant = await params.complete(prepared, signal);
      if (assistant.stopReason === "error" && !isRetryableIsolatedFailure(assistant)) {
        requireIsolatedAssistantText(assistant);
      }
      return assistant;
    } catch (error) {
      rejected = { error };
      throw error;
    }
  };
  try {
    const assistant = await racePromiseWithAbortSignal(
      () => trackAsyncWork(() => tryAccounts({ ...params, assertCurrent, complete }, signal)),
      signal,
      (aborted) => aborted.reason,
    );
    return assistant?.stopReason === "error" || assistant?.stopReason === "aborted"
      ? undefined
      : assistant;
  } catch (error) {
    params.assertCurrent();
    if (
      error instanceof AgentHarnessModelRequestPolicyError ||
      (rejected?.error === error && error instanceof IsolatedCompletionError)
    ) {
      throw error;
    }
    log.warn("Could not finish with another account after a usage limit.", { error });
    return undefined;
  }
}

async function tryAccounts(
  params: AccountRecoveryParams,
  signal: AbortSignal,
): Promise<AssistantMessage | undefined> {
  const { context, failedAuth, assertCurrent } = params;
  const { config, agentDir } = context;
  const { model, store, attempts } = await prepareIsolatedHarnessAuth(params);
  assertCurrent();
  const { hasExplicitOrder } = resolveAuthProfileOrderWithMetadata({
    cfg: config,
    authAliasLookupParams: context,
    store,
    provider: model.provider,
    forModel: model.id,
    readinessMode: "read-only",
  });
  const profileIds = attempts.flatMap((attempt) =>
    attempt.kind === "profile" &&
    attempt.profileId !== failedAuth.profileId &&
    (hasExplicitOrder ||
      failedAuth.mode === "api-key" ||
      store.profiles[attempt.profileId]?.type !== "api_key")
      ? [attempt.profileId]
      : [],
  );

  const prepare: SimpleCompletionAuthProfiles["prepare"] = async (profileId) => {
    try {
      const current = await ensureAuthProfileStoreAsync(agentDir, {
        readOnly: true,
        allowKeychainPrompt: false,
        config,
      });
      if (
        !current.profiles[profileId] ||
        isProfileInCooldown(current, profileId, undefined, model.id)
      ) {
        return { error: "The account is not available." };
      }
      const prepared = await params.prepareAccount(profileId);
      const held = getProviderRateLimitState(prepared.model, { apiKey: prepared.auth.apiKey });
      return held && held.retryAt > Date.now() ? { error: "The account is limited." } : prepared;
    } catch (cause) {
      assertCurrent();
      log.warn("Could not prepare another account after a usage limit.", { error: cause });
      return { error: "The account could not be prepared.", cause };
    }
  };

  let first: PreparedModel | undefined;
  await advanceAuthProfileCandidate({
    candidates: profileIds,
    state: { profileIndex: -1 },
    isAvailable: () => true,
    tryPrepare: async (profileId) => {
      const next = await prepare(profileId, assertCurrent);
      assertCurrent();
      first = "error" in next ? undefined : next;
      return first !== undefined;
    },
  });
  if (!first) {
    return undefined;
  }
  return await completeWithAuthProfileFailover({
    prepared: { ...first, authProfiles: { store, profileIds, prepare } },
    cfg: config,
    agentDir,
    signal,
    assertCurrent,
    recordHealth: false,
    complete: (prepared) => params.complete(prepared, signal),
    warn: (message) => log.warn(message),
  });
}
