import { resolveAgentDir, tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import {
  AuthProfileAuthorizationError,
  type AuthProfileAuthorization,
} from "../../agents/auth-profiles/authorization-contract.js";
import { captureAuthProfileAuthorization } from "../../agents/auth-profiles/authorization.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../../agents/cli-execution-auth.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { resolveCliRuntimeExecutionProvider } from "../../agents/model-runtime-aliases.js";
import { isCliProvider } from "../../agents/model-selection-cli.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveSimpleCompletionSelectionForAgent } from "../../agents/simple-completion-selection.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveCanonicalMainSessionKey } from "../../config/sessions/main-session-key.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import type { CronInferenceBinding } from "../../cron/inference-binding.js";
import {
  acquireCronInferenceAuthorization,
  captureCronInferenceBinding,
} from "../../cron/inference-binding.runtime.js";
import { resolveCronCandidateExecution } from "../../cron/isolated-agent/candidate-execution.js";
import { resolveCarriedCronModelSelection } from "../../cron/isolated-agent/session-carried-model.js";
import { prepareCronRunInference } from "../../cron/run-inference.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { resolveHookExternalContentSource } from "../../security/external-content-source.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { preparePersonalModelAccountSelection } from "./users-model-account-access.js";

export type InferenceCaller = Pick<
  GatewayRequestHandlerOptions,
  "client" | "context" | "signal" | "hasCurrentClientAuthority"
> & {
  /** Native workflows may retain their authenticated requester without a creating conversation. */
  captureIndependentOperatorSource?: true;
};

/**
 * The entry a job's cron session takes its runtime override from: the target row of a
 * `session:` job, or what a `current` job carries from its creating conversation.
 */
export async function loadCronRuntimeSessionEntry(params: {
  cfg: OpenClawConfig;
  job: Pick<CronJob, "sessionTarget" | "sessionKey">;
  agentId?: string;
  executionEntry?: SessionEntry;
  loaded?: { key: string; entry?: SessionEntry };
}): Promise<Partial<SessionEntry> | undefined> {
  if (params.executionEntry) {
    return params.executionEntry;
  }
  const sourceKey =
    params.job.sessionTarget === "current" ? params.job.sessionKey?.trim() : undefined;
  if (!sourceKey) {
    return undefined;
  }
  const source =
    params.loaded?.key === sourceKey
      ? params.loaded.entry
      : (
          await loadGatewaySessionEntryReadOnlyInWorker({
            cfg: params.cfg,
            key: sourceKey,
            agentId: params.agentId,
          })
        )?.entry;
  return source ? resolveCarriedCronModelSelection(source) : undefined;
}

export async function captureCronInferenceForCaller(
  params: Parameters<typeof captureCronInferenceBinding>[0],
  caller: InferenceCaller,
  creatorProfileId?: string,
) {
  let selection: UserModelAccountSelection | undefined;
  let authority: AuthProfileAuthorization | undefined;
  const inferenceBinding = await captureCronInferenceBinding({
    ...params,
    retainAuthorization: (captured) => {
      authority = captured;
    },
    authorizeProfile: async (profileId, inherited) => {
      // Trusted creator selections already carry their owner's permission. New
      // personal selections require the same live human authority as chat.
      if (isUserModelAuthProfileId(profileId) && !(inherited && profileId === creatorProfileId)) {
        selection = await preparePersonalModelAccountSelection(caller, profileId);
        return selection.assertCurrent;
      }
      return undefined;
    },
  });
  return {
    inferenceBinding,
    assertInferenceSelectionCurrent: () => {
      selection?.assertCurrent();
      authority?.assertCurrent();
    },
    disposeInferenceAuthorization: () => authority?.dispose(),
  };
}

export function resolveCronReminderAccountEdit(currentJob: CronStoredJob, patch: CronJobPatch) {
  // Released clients encode account selection and key recovery as model-only agentTurn patches.
  // Authorize the original request, but persist only the binding for a system event.
  const accountOnly =
    currentJob.payload.kind === "systemEvent" &&
    patch.payload?.kind === "agentTurn" &&
    typeof patch.payload.model === "string" &&
    Object.keys(patch).length === 1 &&
    Object.keys(patch.payload).length === 2 &&
    Boolean(currentJob.inferenceBinding || splitTrailingAuthProfile(patch.payload.model).profile);
  const convertsUnboundReminder =
    currentJob.payload.kind === "systemEvent" &&
    patch.payload?.kind === "agentTurn" &&
    !accountOnly &&
    !currentJob.inferenceBinding &&
    !currentJob.runtimeAuthority &&
    !currentJob.runtimeAuthorityRecoveryRequired &&
    !currentJob.ownerTransferPending;
  return { accountOnly, convertsUnboundReminder };
}

/**
 * The agent and conversation an agent-turn job runs in: a main-session job runs as its own agent
 * in that agent's canonical main conversation. Creation and runtime rebinding share these checks.
 */
export async function loadCronAgentTurnExecutionTarget(
  job: Pick<CronJobCreate, "agentId" | "sessionTarget">,
  cfg: OpenClawConfig,
) {
  const main = job.sessionTarget === "main";
  const agentId = resolveCronJobEffectiveAgentId(
    main ? { agentId: job.agentId } : job,
    tryResolveAmbientOwnerAgentId(cfg),
  );
  const executionKey = main
    ? resolveCanonicalMainSessionKey({
        agentId,
        mainKey: cfg.session?.mainKey,
        sessionScope: cfg.session?.scope,
      })
    : resolveCronSessionTargetSessionKey(job.sessionTarget);
  const executionEntry = executionKey
    ? (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: executionKey, agentId })).entry
    : undefined;
  return {
    agentId,
    executionKey,
    executionEntry,
    /** A locked main conversation keeps its model selection; automations follow it. */
    mainSelectionLocked: main && executionEntry?.modelSelectionLocked === true,
  };
}

export function isCronGmailHookJob(
  payload: { externalContentSource?: string },
  executionKey: string | undefined,
) {
  const hookKey = executionKey ?? "";
  return (
    (payload.externalContentSource ??
      resolveHookExternalContentSource(parseAgentSessionKey(hookKey)?.rest ?? hookKey)) === "gmail"
  );
}

export const CRON_REBIND_RUNTIME_USAGE =
  "Rebinding the runtime needs an agent-turn automation with a recorded account and no other changes in the same edit.";

/**
 * Re-resolve only the runtime of a job's recorded account, as creation would capture it now.
 * The provider, account, authorization and auth requirement must stay the same.
 */
export async function captureCronRebindRuntime(
  job: CronStoredJob,
  cfg: OpenClawConfig,
  caller: InferenceCaller,
) {
  const recorded = job.inferenceBinding;
  if (!recorded || job.payload.kind !== "agentTurn" || job.runtimeAuthority !== undefined) {
    throw new TypeError(CRON_REBIND_RUNTIME_USAGE);
  }
  const target = await loadCronAgentTurnExecutionTarget(job, cfg);
  if (target.mainSelectionLocked) {
    throw new TypeError(
      "This automation runs in a main session whose model selection is locked, so its runtime cannot be rebound.",
    );
  }
  // Select the recorded account the way an inherited creator selection would, so capture
  // resolves the job's own model and the route's current runtime without picking an account.
  // Model precedence matches creation and scheduled runs: the job's model, then the target
  // conversation's model override or Gmail-hook model, then the agent default.
  const inference = await captureCronInferenceForCaller(
    {
      cfg,
      agentId: target.agentId,
      model: job.payload.model,
      isGmailHook: isCronGmailHookJob(job.payload, target.executionKey),
      executionSessionEntry: target.executionEntry,
      runtimeSessionEntry: await loadCronRuntimeSessionEntry({
        cfg,
        job,
        agentId: target.agentId,
        executionEntry: target.executionEntry,
      }),
      sessionEntry: {
        sessionId: "",
        updatedAt: 0,
        authProfileOverride: recorded.profileId,
        authProfileOverrideSource: "user",
      },
    },
    caller,
    recorded.profileId,
  );
  const captured = inference.inferenceBinding;
  if (
    !captured?.runtime ||
    captured.provider !== recorded.provider ||
    captured.profileId !== recorded.profileId ||
    captured.authorizationId !== recorded.authorizationId ||
    captured.authRequirement !== recorded.authRequirement
  ) {
    inference.disposeInferenceAuthorization();
    throw new TypeError(
      `The automation's model no longer runs on its recorded account ${recorded.profileId}. Select an account with --model <provider/model>@<profileId> first, then rebind the runtime.`,
    );
  }
  try {
    await assertCronRunAcceptsAccount(job, cfg, target.agentId, {
      ...recorded,
      runtime: captured.runtime,
    });
  } catch (error) {
    inference.disposeInferenceAuthorization();
    throw new TypeError(
      `The automation's recorded account ${recorded.profileId} can't run on runtime ${captured.runtime}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { ...inference, runtime: captured.runtime };
}

/**
 * Checks the account the way a scheduled run of `binding` will: the run resolves its candidate
 * from the recorded runtime, refuses another runtime, and on a CLI runtime runs only when the
 * backend forwards exactly the recorded account.
 */
async function assertCronRunAcceptsAccount(
  job: Pick<CronStoredJob, "id" | "name">,
  cfg: OpenClawConfig,
  agentId: string,
  binding: CronInferenceBinding & { runtime: string },
) {
  const provider = binding.provider;
  const runtimeEntry = { agentRuntimeOverride: binding.runtime };
  const sessionRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
    provider,
    entry: runtimeEntry,
    cfg,
  });
  if (!sessionRuntimeOverride) {
    throw new Error(`a run of ${provider} does not keep runtime ${binding.runtime}.`);
  }
  const execution = resolveCronCandidateExecution(
    { cfg, agentId, provider, model: "", sessionRuntimeOverride, sessionEntry: runtimeEntry },
    { isCliProvider, resolveEffectiveAgentRuntime },
  );
  const agentDir = resolveAgentDir(cfg, agentId);
  const run = await prepareCronRunInference({ job, binding, cfg, agentDir });
  try {
    run?.assertCandidate(provider, execution.cliExecution, execution.runtime);
    if (execution.cliExecution) {
      const forwards = cliBackendAcceptsAuthProfileForwarding({
        provider: execution.executionProvider,
        config: cfg,
        agentId,
      });
      await run?.resolveCliAuthProfile(
        provider,
        (selected) =>
          forwards
            ? resolveCliExecutionAuthProfileId({
                cliExecutionProvider: execution.executionProvider,
                authProfileProvider: provider,
                config: cfg,
                agentDir,
                selected,
              })
            : Promise.resolve(undefined),
        async () => undefined,
      );
    }
  } finally {
    run?.dispose();
  }
}

/** Account edits replace ownership; a plain-model edit can release a deleted account onto a key. */
export async function captureCronUpdatedInferenceBinding(
  nextJob: CronStoredJob,
  patch: CronJobPatch,
  cfg: OpenClawConfig,
  caller: InferenceCaller,
) {
  const systemEventAccountEdit =
    nextJob.payload.kind === "systemEvent" &&
    patch.payload?.kind === "agentTurn" &&
    typeof patch.payload.model === "string";
  if (
    nextJob.runtimeAuthority !== undefined ||
    (nextJob.payload.kind !== "agentTurn" && !systemEventAccountEdit)
  ) {
    return undefined;
  }
  const model = patch.payload && "model" in patch.payload ? patch.payload.model : undefined;
  // The owner the job runs as. Cron's default is the ambient owner (configured system agent),
  // read from config because the lazy cron service has no default before it loads.
  const agentId = resolveCronJobEffectiveAgentId(nextJob, tryResolveAmbientOwnerAgentId(cfg));
  const selection = model
    ? resolveSimpleCompletionSelectionForAgent({ cfg, agentId, modelRef: model })
    : null;
  let recoverMissingAccount = false;
  if (
    model &&
    selection &&
    !selection.profileId &&
    nextJob.inferenceBinding &&
    patch.agentId === undefined
  ) {
    try {
      const authority = await captureAuthProfileAuthorization({
        profileId: nextJob.inferenceBinding.profileId,
        cfg,
        agentDir: resolveAgentDir(cfg, agentId),
        assertCurrent() {},
      });
      authority.dispose();
    } catch (error) {
      if (
        !(error instanceof AuthProfileAuthorizationError) ||
        error.code !== "MCP_AUTHORIZATION_RETIRED"
      ) {
        throw error;
      }
      recoverMissingAccount = true;
    }
  }
  // Capture validates the execution route before authorizing a clear; an empty
  // capture alone must never release an existing stored account.
  const cliExecution = selection
    ? resolveCliRuntimeExecutionProvider({
        cfg,
        agentId,
        provider: selection.provider,
        modelId: selection.modelId,
        authProfileId: selection.profileId,
      })
    : undefined;
  if (!model || !selection || (!selection.profileId && !recoverMissingAccount)) {
    if (systemEventAccountEdit) {
      throw new TypeError("Select a stored account for the main session’s current model.");
    }
    if (patch.agentId !== undefined && nextJob.inferenceBinding) {
      // A move may keep the account only when the new agent sees the same credential owner.
      const authority = await acquireCronInferenceAuthorization({
        binding: nextJob.inferenceBinding,
        cfg,
        agentDir: resolveAgentDir(cfg, agentId),
      });
      if (authority?.authorizationId !== nextJob.inferenceBinding.authorizationId) {
        authority?.dispose();
        throw new TypeError(
          "The new agent cannot use this automation's account. Select an account with --model <provider/model>@<profileId>.",
        );
      }
      return {
        inferenceBinding: undefined,
        assertInferenceSelectionCurrent: () => authority.assertCurrent(),
        disposeInferenceAuthorization: () => authority.dispose(),
      };
    }
    return undefined;
  }
  // An account edit keeps the runtime the job records; otherwise it resolves the way create does.
  const recordedRuntime =
    recoverMissingAccount && selection.provider !== nextJob.inferenceBinding?.provider
      ? undefined
      : nextJob.inferenceBinding?.runtime;
  const executionKey = systemEventAccountEdit
    ? "main"
    : resolveCronSessionTargetSessionKey(nextJob.sessionTarget);
  const executionEntry = executionKey
    ? (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key: executionKey, agentId }))?.entry
    : undefined;
  if (systemEventAccountEdit) {
    const sessionModel = resolveSessionModelRef(cfg, executionEntry, agentId);
    if (
      executionEntry?.modelSelectionLocked ||
      sessionModel?.provider !== selection.provider ||
      sessionModel.model !== selection.modelId
    ) {
      throw new TypeError(
        "A system event uses its main session’s model. Select an account for that model, not a different model or runtime.",
      );
    }
  }
  const runtimeSessionEntry = await loadCronRuntimeSessionEntry({
    cfg,
    job: nextJob,
    agentId,
    executionEntry,
  });
  const inference = await captureCronInferenceForCaller(
    { cfg, agentId, model, runtimeSessionEntry, recordedRuntime },
    caller,
  );
  if (recoverMissingAccount) {
    if (inference.inferenceBinding === null) {
      return inference;
    }
    inference.disposeInferenceAuthorization();
    throw new Error(
      "Recover this automation with a model using a key in the environment or provider config, or select a stored account explicitly with model@profile.",
    );
  }
  if (
    systemEventAccountEdit &&
    (!inference.inferenceBinding || inference.inferenceBinding.profileId !== selection.profileId)
  ) {
    inference.disposeInferenceAuthorization();
    throw new TypeError("The selected stored account is unavailable for this system event.");
  }
  if (inference.inferenceBinding === undefined) {
    if (cliExecution && !nextJob.inferenceBinding) {
      return undefined;
    }
    throw new Error("The selected automation account is unavailable.");
  }
  // An account edit on the same provider never moves the job off the runtime it records.
  // When the provider's runtime check no longer accepts that runtime (a removed CLI backend,
  // for example), the edit fails and the binding stays as it was. That check accepts `codex`
  // for OpenAI routes even while its plugin is missing, so such an edit keeps `codex`;
  // `rebindRuntime` is the explicit way to move a job to the runtime its route selects now.
  const capturedRuntime =
    inference.inferenceBinding === null ? cliExecution : inference.inferenceBinding.runtime;
  if (
    recordedRuntime &&
    capturedRuntime !== recordedRuntime &&
    (inference.inferenceBinding?.provider ?? selection.provider) ===
      nextJob.inferenceBinding?.provider
  ) {
    inference.disposeInferenceAuthorization();
    throw new Error(
      `The automation runs on runtime ${recordedRuntime}, which is unavailable for this account; the edit would move it to runtime ${capturedRuntime ?? "unknown"}.`,
    );
  }
  return inference;
}
