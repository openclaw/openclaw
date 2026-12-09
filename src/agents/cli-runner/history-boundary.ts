import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  isKnownCliHistoryBoundary,
  type CliHistoryBoundary,
} from "../../config/sessions/cli-history-boundary.js";
import {
  patchSessionEntryCore,
  resolveSessionTranscriptDatabasePath,
} from "../../config/sessions/session-accessor.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import type { SessionEntryWithForkRequesterInput } from "../../config/sessions/session-entry-lineage.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { applySkillEnvOverridesFromSnapshot } from "../../skills/runtime/env-overrides.js";
import { resolveAdmittedRunActiveAssertion } from "../admitted-run-context.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import {
  isNativeCliLoginAttestationEnabled,
  resolveNativeCliLoginOwner,
} from "../cli-credentials.js";
import { readLiveCliForkRequester, type LiveCliForkRequester } from "../cli-fork-requester.js";
import { resolveCliChildEnv } from "./execution-env.js";
import { resolveCliExecutionTarget } from "./execution-target.js";
import type { PreparedCliRunContext } from "./types.js";

export const CLI_FORK_HISTORY_REFUSAL =
  "The current Claude account cannot read the selected conversation. Ask the user to share the needed message or attachment in a new conversation.";

/** What preparation learned about the account a CLI turn runs under. */
export type CliHistoryAdmission = {
  /** False when saved history must stay out of this turn's prompt. */
  replaysHistory: boolean;
  /** The transcript this turn may read saved history from; absent when it may not. */
  target?: SessionTranscriptRuntimeTarget;
  /** The requesting user entry in this fork's admitted transcript, when present. */
  forkRequesterUserEntryId?: string;
  liveForkRequester?: LiveCliForkRequester;
  /** Fingerprint of the identified account; absent for an unidentified login. */
  accountFingerprint?: string;
  /** True when the account comes from an attested native CLI login. */
  bindsNativeLogin: boolean;
};

/**
 * Execution layers the run's skill env overrides onto the process environment right before it
 * builds the child environment. Apply the same snapshot here so preparation identifies the
 * login the child will actually run under.
 */
function resolvePreparedChildEnv(
  params: PreparedCliRunContext["params"],
  preparedBackend: Parameters<typeof resolveCliChildEnv>[0],
): Record<string, string> {
  const restoreSkillEnv =
    params.skillsSnapshot && !params.controlOperation
      ? applySkillEnvOverridesFromSnapshot({
          snapshot: params.skillsSnapshot,
          config: params.config,
        })
      : undefined;
  try {
    return resolveCliChildEnv(preparedBackend).env;
  } finally {
    restoreSkillEnv?.();
  }
}

function cliHistoryAccountDecision(
  entry: Pick<SessionEntryWithForkRequesterInput, "sessionId" | "cliHistoryBoundary">,
  accountFingerprint: string | undefined,
) {
  const stored =
    entry.cliHistoryBoundary?.sessionId === entry.sessionId ? entry.cliHistoryBoundary : undefined;
  const known = isKnownCliHistoryBoundary(stored);
  const replaysHistory = !stored || (known && stored.authFingerprint === accountFingerprint);
  const next: CliHistoryBoundary | undefined =
    !stored && accountFingerprint
      ? {
          version: 1,
          sessionId: entry.sessionId,
          state: "known",
          authFingerprint: accountFingerprint,
        }
      : known && !replaysHistory
        ? { version: 1, sessionId: entry.sessionId, state: "mixed" }
        : undefined;
  return { replaysHistory, next };
}

/**
 * Saved history never moves from one identified CLI account to another. The session
 * records the first identified account that runs it; a later turn under a different or
 * unidentified account runs without saved history, and the session stays refused until `/new`
 * starts a new session id. Turns written by other runtimes or by an unidentified login before
 * any account was recorded are ordinary session history, as they are for every other runtime.
 * Authority is checked once, here; a token rotated mid-run applies to the next turn.
 */
export async function admitCliHistoryAccount(
  params: PreparedCliRunContext["params"],
  identity: {
    credential?: AuthProfileCredential;
    /** The prepared backend the CLI child runs from; native logins resolve only from it. */
    preparedBackend?: Parameters<typeof resolveCliChildEnv>[0];
  },
  forkSource?: PreparedCliRunContext["params"]["cliForkHistorySource"],
): Promise<CliHistoryAdmission | undefined> {
  if (!resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)) {
    return undefined;
  }
  const source = params.sessionTarget;
  const target =
    !params.sessionManager &&
    source &&
    source.sessionId === params.sessionId &&
    (params.sessionKey === undefined || params.sessionKey === source.sessionKey)
      ? { ...source, storePath: resolveSessionTranscriptDatabasePath(source) }
      : undefined;
  if (!target && !forkSource) {
    return undefined;
  }
  const provider = normalizeProviderId(params.provider);
  const { credential, preparedBackend } = identity;
  // A forwarded credential decides which account runs. Without one, the CLI runs under the
  // native login its own environment selects; that login has an owner only when the operator
  // opted in to attesting it and the run is not node-placed.
  const nativeLoginOwner =
    credential ||
    !preparedBackend ||
    !isNativeCliLoginAttestationEnabled(provider, params.config) ||
    resolveCliExecutionTarget({ params, backendId: provider }).kind === "node"
      ? undefined
      : (
          await resolveNativeCliLoginOwner(
            provider,
            resolvePreparedChildEnv(params, preparedBackend),
          )
        ).owner;
  // Use the resolved static credential or a named OAuth account, never a profile name,
  // reference, or identity-less OAuth token that rotates.
  const owner =
    credential?.type === "oauth"
      ? credential.accountId?.trim() || credential.email?.trim()
        ? [
            "oauth",
            credential.provider,
            credential.accountId,
            credential.email,
            credential.clientId,
            credential.enterpriseUrl,
            credential.projectId,
          ]
        : undefined
      : credential?.type === "api_key" && credential.key?.trim()
        ? ["api_key", credential.provider, credential.key]
        : credential?.type === "token" && credential.token?.trim()
          ? ["token", credential.provider, credential.token]
          : nativeLoginOwner
            ? ["native-login", nativeLoginOwner]
            : undefined;
  const accountFingerprint = owner
    ? sha256Hex(JSON.stringify(["cli-history-v1", provider, owner]))
    : undefined;
  const account = {
    ...(accountFingerprint ? { accountFingerprint } : {}),
    bindsNativeLogin: nativeLoginOwner !== undefined,
  };
  if (!target) {
    const replaysHistory = Boolean(
      forkSource && cliHistoryAccountDecision(forkSource, accountFingerprint).replaysHistory,
    );
    const anchor = replaysHistory ? params.sessionManager?.getLeafEntry() : undefined;
    return {
      ...account,
      replaysHistory,
      forkRequesterUserEntryId:
        anchor?.type === "message" && anchor.message.role === "user" ? anchor.id : undefined,
    };
  }
  let replaysHistory = false;
  let forkRequesterUserEntryId: string | undefined;
  await patchSessionEntryCore(
    target,
    (current: SessionEntryWithForkRequesterInput) => {
      if (current.sessionId !== target.sessionId) {
        return {};
      }
      const decision = cliHistoryAccountDecision(current, accountFingerprint);
      replaysHistory = decision.replaysHistory;
      forkRequesterUserEntryId = current.forkRequesterUserEntryId;
      return decision.next ? { cliHistoryBoundary: decision.next } : {};
    },
    { preserveActivity: true, skipMaintenance: true },
  );
  return {
    ...account,
    replaysHistory,
    ...(replaysHistory
      ? {
          target: source,
          forkRequesterUserEntryId,
          liveForkRequester: forkRequesterUserEntryId
            ? readLiveCliForkRequester(target, provider, forkRequesterUserEntryId)
            : undefined,
        }
      : {}),
  };
}
