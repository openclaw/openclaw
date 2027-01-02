import type { SessionEntry } from "../config/sessions/types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { redactToolPayloadText } from "../logging/redact.js";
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

const SESSION_OBSERVER_MODEL_TIMEOUT_MS = 30_000;
const REJECTED_OUTPUT_MAX_CHARS = 160;
const OUTPUT_LIMIT_MESSAGE =
  "session observer got no usable reply: output tokens ran out before a reply was finished; choose a utility model that uses less reasoning";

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
  readEntry: (state: SessionObserverState) => Promise<SessionEntry | undefined>;
}) {
  const resolveOwnerAuthority = async (state: SessionObserverState) => {
    const entry = await params.readEntry(state);
    const owner = createActivitySummaryAuthority({
      agentId: state.agentId,
      getEntry: () => entry ?? {},
      getConfig: params.getConfig,
      assertCurrent: () => undefined,
    });
    try {
      const prepared = await owner.prepare(entry);
      const reason = prepared.refused?.reason;
      if (reason === "agent-denied" || reason === "role-policy") {
        throw new SessionObserverOwnerRefusal(reason);
      }
      return prepared.operatorAuthority;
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
      sessionPrimary: state.sessionPrimary,
      useUtilityModel: true,
    }));
    let reusable = false;
    try {
      const prepared = await preparedPromise;
      reusable = !prepared.agentHarnessRuntimeOverride;
      return prepared;
    } finally {
      if (!reusable && state.preparedPromise === preparedPromise) {
        state.preparedPromise = undefined;
      }
    }
  };

  return async (state: SessionObserverState, notes: readonly string[]) => {
    const controller = new AbortController();
    state.activeController = controller;
    const timeout = setTimeout(() => controller.abort(), SESSION_OBSERVER_MODEL_TIMEOUT_MS);
    const ownedWork = new AsyncWorkScope();
    try {
      const execute = async () => {
        const operatorAuthority = await (state.ownerAuthority ??= resolveOwnerAuthority(
          state,
        ).catch((error: unknown) => {
          if (!(error instanceof SessionObserverOwnerRefusal)) {
            state.ownerAuthority = undefined;
          }
          throw error;
        }));
        const prepared = await ensurePrepared(state);
        clearTimeout(timeout);
        let lastRejectedText = "";
        let outputLimitReached = false;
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
              if (parsed) {
                return undefined;
              }
              outputLimitReached ||= candidateResult.truncated === true;
              return {
                message: candidateResult.truncated
                  ? OUTPUT_LIMIT_MESSAGE
                  : "session observer returned invalid JSON",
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
          outputLimitReached ||= result.truncated === true;
        }
        const prefix = sanitizeSessionObserverModelText(
          redactToolPayloadText(lastRejectedText),
          REJECTED_OUTPUT_MAX_CHARS,
        );
        const reason = outputLimitReached
          ? OUTPUT_LIMIT_MESSAGE
          : "session observer returned invalid JSON twice";
        throw new Error(`${reason}; last rejected output: ${prefix}`);
      };
      return await racePromiseWithAbortSignal(
        ownedWork.track(execute),
        controller.signal,
        () => new Error("session observer model call timed out or was cancelled"),
      );
    } finally {
      clearTimeout(timeout);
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
