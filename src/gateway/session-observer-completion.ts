import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { isFailoverError, readDirectErrorCode } from "../agents/failover/error.js";
import { resolveSimpleCompletionSelectionForAgent } from "../agents/simple-completion-selection.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { emitAgentEvent, emitAgentEventForOwner } from "../infra/agent-events.js";
import { getAgentRunContextOwnership } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createActivitySummaryAuthority } from "./session-activity-summary-authority.js";
import {
  buildSessionObserverPrompt,
  type defaultCompleteModel,
  type defaultPrepareModel,
  normalizeSessionObserverModelOutput,
  sanitizeSessionObserverModelText,
  SESSION_OBSERVER_SYSTEM_PROMPT,
  type SessionObserverDeps,
  type SessionObserverState,
} from "./session-observer-model.js";

const observerLog = createSubsystemLogger("gateway/session-observer");
// CLI-backed utility models (for example claude-cli Haiku) take 9-16s per call.
const SESSION_OBSERVER_MODEL_TIMEOUT_MS = 30_000;
const REJECTED_OUTPUT_MAX_CHARS = 160;

export function reportSessionObserverDegradation(
  state: SessionObserverState,
  error: unknown,
  cfg: OpenClawConfig,
) {
  const selection = resolveSimpleCompletionSelectionForAgent({
    cfg,
    agentId: state.agentId,
    modelRef: state.utilityModelRef,
    useUtilityModel: "required",
  });
  const modelLabel = selection ? ` "${selection.provider}/${selection.modelId}"` : "";
  const failure = isFailoverError(error) ? error : undefined;
  const attempts =
    failure?.attempts ??
    (selection && (failure?.reason ?? readDirectErrorCode(error)) === "model_not_found"
      ? [{ provider: selection.provider, model: selection.modelId, reason: "model_not_found" }]
      : []);
  const missing = attempts
    ?.filter((attempt) => attempt.reason === "model_not_found")
    .map((attempt) => attempt.provider + "/" + attempt.model);
  const details = [
    ...(missing?.length
      ? ["Unavailable model IDs: " + [...new Set(missing)].join(", ") + "."]
      : []),
    ...(attempts.length > 1
      ? [
          "Utility fallbacks exhausted (" +
            attempts
              .map((attempt) => attempt.provider + "/" + attempt.model + ": " + attempt.reason)
              .join("; ") +
            ").",
        ]
      : []),
  ].join(" ");
  const notice = {
    runId: state.runId,
    sessionKey: state.sessionKey,
    agentId: state.agentId,
    stream: "notice",
    data: {
      phase: "warning",
      message: `Session observer assessments stopped for this run after utility model${modelLabel} failed repeatedly.${details ? ` ${details}` : ""} To restore assessments, choose a capable utility model or add capable utilityModel.fallbacks.`,
    },
  };
  const utility = readUtilityModelSetting(cfg, state.agentId);
  if (utility.kind === "explicit" || (utility.kind === "auto" && utility.fallbacks.length > 0)) {
    const owner = getAgentRunContextOwnership(state.runId)?.exclusiveClaimId;
    if (owner) {
      emitAgentEventForOwner(notice, owner);
    } else {
      emitAgentEvent(notice);
    }
  }
  observerLog.warn("session observer disabled after consecutive failures", {
    sessionKey: state.sessionKey,
    runId: state.runId,
    consecutiveFailures: state.consecutiveFailures,
    error: formatErrorMessage(error),
  });
}

/** The session owner's role refuses observation now; the run stays off without a retry. */
export class SessionObserverOwnerRefusal extends Error {
  constructor(readonly reason: "agent-denied" | "role-policy") {
    super(`session observer refused for the session owner (${reason})`);
  }
}

export function createSessionObserverCompletion(params: {
  getConfig: SessionObserverDeps["getConfig"];
  prepareModel: typeof defaultPrepareModel;
  completeModel: typeof defaultCompleteModel;
  isCurrent: (state: SessionObserverState) => boolean;
  /** The run's authoritative session read, the same one its digest commits through. */
  readEntry: (state: SessionObserverState) => Promise<SessionEntry | undefined>;
}) {
  // The persisted digest is shown to every viewer, so the session owner's role
  // decides, once when this run's observation starts.
  const resolveOwnerAuthority = async (state: SessionObserverState) => {
    const entry = (await params.readEntry(state)) ?? {};
    const owner = createActivitySummaryAuthority({
      agentId: state.agentId,
      getEntry: () => entry,
      getConfig: params.getConfig,
      // A one-time decision on a read snapshot; the digest's own currency check guards its use.
      assertCurrent: () => undefined,
    });
    try {
      const prepared = await owner.prepare();
      // A deleted owner profile observed before this change; only role decisions stop it.
      const reason = prepared.refused?.reason;
      if (reason === "agent-denied" || reason === "role-policy") {
        throw new SessionObserverOwnerRefusal(reason);
      }
      const authority = prepared.operatorAuthority;
      // Observation decides once for the run. Preserve only the admitted model
      // ceiling; the digests' own liveness check is separate from recap custody.
      return (
        authority &&
        createAdmittedRunOperatorAuthority({
          profileId: authority.profileId,
          scopes: [],
          modelPolicy: authority.modelPolicy,
          assertCurrent() {},
        })
      );
    } finally {
      owner.release();
    }
  };
  const ensurePrepared = async (state: SessionObserverState) => {
    const modelRef = state.utilityModelRef;
    if (!modelRef) {
      throw new Error("session observer utility model is unavailable");
    }
    const preparedPromise = (state.preparedPromise ??= params.prepareModel({
      cfg: params.getConfig(),
      agentId: state.agentId,
      modelRef,
      useUtilityModel: true,
    }));
    let reusable = false;
    try {
      const prepared = await preparedPromise;
      reusable = !prepared.agentHarnessRuntimeOverride;
      return prepared;
    } finally {
      // Share pending work and successful native routes. Failed or borrowed routes
      // re-prepare next digest so newly available credentials can restore HTTP.
      if (!reusable && state.preparedPromise === preparedPromise) {
        state.preparedPromise = undefined;
      }
    }
  };

  return async (state: SessionObserverState, notes: readonly string[]) => {
    const controller = new AbortController();
    state.activeController = controller;
    // Bounds preparation only; isolated completion owns each model call's deadline.
    const timeout = setTimeout(() => controller.abort(), SESSION_OBSERVER_MODEL_TIMEOUT_MS);
    const ownedWork = new AsyncWorkScope();
    try {
      const execute = async () => {
        const operatorAuthority = await (state.ownerAuthority ??= resolveOwnerAuthority(
          state,
        ).catch((error: unknown) => {
          // Only a refusal holds for the run; a lost race re-reads on the next digest.
          if (!(error instanceof SessionObserverOwnerRefusal)) {
            state.ownerAuthority = undefined;
          }
          throw error;
        }));
        const prepared = await ensurePrepared(state);
        clearTimeout(timeout);
        let lastRejectedText = "";
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!params.isCurrent(state) || controller.signal.aborted) {
            throw new Error("session observer state is no longer active");
          }
          let parsed: ReturnType<typeof normalizeSessionObserverModelOutput> = null;
          const result = await params.completeModel({
            ...prepared,
            ...(operatorAuthority ? { operatorAuthority } : {}),
            purpose: "session-observer",
            config: params.getConfig(),
            systemPrompt: SESSION_OBSERVER_SYSTEM_PROMPT,
            prompt: buildSessionObserverPrompt(state, notes),
            timeoutMs: SESSION_OBSERVER_MODEL_TIMEOUT_MS,
            abortSignal: controller.signal,
            answerTokenBudget: 300,
            streamParams: { temperature: 0.2 },
            streamParamsMode: "preferred",
            classifyResult: ({ result: candidateResult }) => {
              parsed = normalizeSessionObserverModelOutput(candidateResult.text);
              return parsed
                ? undefined
                : {
                    message: "session observer returned invalid JSON",
                    code: "invalid_response",
                    preserveResultOnExhaustion: true,
                  };
            },
          });
          parsed ??= normalizeSessionObserverModelOutput(result.text);
          if (parsed) {
            return parsed;
          }
          lastRejectedText = result.text;
        }
        const prefix = sanitizeSessionObserverModelText(
          redactToolPayloadText(lastRejectedText),
          REJECTED_OUTPUT_MAX_CHARS,
        );
        throw new Error(
          `session observer returned invalid JSON twice; last rejected output: ${prefix}`,
        );
      };
      return await racePromiseWithAbortSignal(
        ownedWork.track(execute),
        controller.signal,
        () => new Error("session observer model call timed out or was cancelled"),
      );
    } finally {
      clearTimeout(timeout);
      // A logical result can precede tracked cleanup. Join this digest's scope,
      // never the shared parent that is itself waiting for this completion.
      await AsyncWorkScope.runWhenAllIdle(
        () => [ownedWork],
        () => ownedWork.drain(),
      );
      if (state.activeController === controller) {
        state.activeController = undefined;
      }
    }
  };
}
