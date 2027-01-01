import { raceWithAbortSignal } from "../../agent-tools.abort.js";
import {
  agentSessionQueuePromptContext,
  agentSessionSetPromptPreparation,
} from "../../sessions/agent-session-prompting.js";
import type { AgentSession } from "../../sessions/index.js";
import type { SystemPromptRefresh } from "./attempt-system-prompt.js";
import type { InitialUserTurnReplayPreparation } from "./pre-persisted-user-turn.js";
import type { RuntimeContextCustomMessage } from "./runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type SystemPromptUpdate = {
  systemPrompt: string;
  update?: RuntimeContextCustomMessage;
  updateFor?: (history: readonly unknown[]) => RuntimeContextCustomMessage | undefined;
  commit?: () => void;
};

export type SystemPromptUpdatePreparation = (
  freshPrompt: string,
  freshlyRendered?: boolean,
  permissionNotice?: string,
) => SystemPromptUpdate | Promise<SystemPromptUpdate>;

export function installAttemptPermissionPrompt(input: {
  activeSession: AgentSession;
  attempt: Pick<
    EmbeddedRunAttemptParams,
    "pluginRuntimeRefreshPending" | "registerPluginRuntimeRefreshConsumer"
  >;
  runAbortSignal: AbortSignal;
  setActiveSessionSystemPrompt: (systemPrompt: string) => string;
  prepareInitialUserTurnReplay?: InitialUserTurnReplayPreparation;
  prepareSystemPromptUpdate?: SystemPromptUpdatePreparation;
}) {
  const { activeSession, attempt, prepareSystemPromptUpdate, setActiveSessionSystemPrompt } = input;
  let permissionPreparation:
    | { prepare: () => Promise<SystemPromptRefresh>; controller: AbortController }
    | undefined;
  const refreshPermissionPrompt = async (
    prompt?: string,
    signal?: AbortSignal,
    prepareReplay?: InitialUserTurnReplayPreparation,
    deferPromptAdmission = false,
  ) => {
    const runSignal = signal
      ? AbortSignal.any([signal, input.runAbortSignal])
      : input.runAbortSignal;
    while (true) {
      runSignal.throwIfAborted();
      const preparation = permissionPreparation;
      try {
        const preparationSignal = preparation
          ? AbortSignal.any([runSignal, preparation.controller.signal])
          : runSignal;
        const refresh = preparation
          ? await raceWithAbortSignal(preparation.prepare(), preparationSignal)
          : undefined;
        runSignal.throwIfAborted();
        if (preparation !== permissionPreparation) {
          continue;
        }
        let systemPrompt: string | undefined;
        let prepared: SystemPromptUpdate | undefined;
        if (refresh || prepareSystemPromptUpdate) {
          const currentPrompt = prompt ?? activeSession.agent.state.systemPrompt;
          const freshPrompt = refresh ? refresh(currentPrompt) : currentPrompt;
          prepared = prepareSystemPromptUpdate
            ? await prepareSystemPromptUpdate(
                freshPrompt,
                refresh?.freshlyRendered === true,
                refresh?.permissionNotice,
              )
            : undefined;
          runSignal.throwIfAborted();
          if (preparation !== permissionPreparation) {
            continue;
          }
          systemPrompt = prepared?.systemPrompt ?? setActiveSessionSystemPrompt(freshPrompt);
        }
        const admitReplay = prepareReplay
          ? await raceWithAbortSignal(prepareReplay(preparationSignal), preparationSignal)
          : undefined;
        runSignal.throwIfAborted();
        if (preparation !== permissionPreparation) {
          continue;
        }
        const admit = async (onAdmitted: (commit: () => void) => void) => {
          const commit = () => {
            preparationSignal.throwIfAborted();
            if (preparation !== permissionPreparation) {
              throw new Error("Session prompt preparation is stale after permission replacement.");
            }
            if (prepared) {
              prepared.commit?.();
              setActiveSessionSystemPrompt(prepared.systemPrompt);
              const update =
                prepared.updateFor?.(activeSession.agent.state.messages) ?? prepared.update;
              if (update) {
                activeSession[agentSessionQueuePromptContext](update);
              }
            }
          };
          if (admitReplay) {
            await admitReplay(() => onAdmitted(commit));
          } else {
            onAdmitted(commit);
          }
        };
        if (prepared && !deferPromptAdmission) {
          await admit((commit) => commit());
          return { systemPrompt };
        }
        return { systemPrompt, admitReplay: admit };
      } catch (error) {
        runSignal.throwIfAborted();
        if (preparation !== permissionPreparation) {
          continue;
        }
        throw error;
      }
    }
  };
  activeSession[agentSessionSetPromptPreparation](async () => {
    const prepared = await refreshPermissionPrompt(
      undefined,
      undefined,
      input.prepareInitialUserTurnReplay,
      true,
    );
    return async (onAdmitted) => {
      input.runAbortSignal.throwIfAborted();
      if (prepared.admitReplay) {
        await prepared.admitReplay(onAdmitted);
      } else {
        onAdmitted();
      }
    };
  });
  const previousPrepareNextTurn = activeSession.agent.prepareNextTurn;
  const previousWithContext = activeSession.agent.prepareNextTurnWithContext;
  const prepareNextTurn = async (
    signal?: AbortSignal,
    turn?: Parameters<NonNullable<typeof activeSession.agent.prepareNextTurnWithContext>>[0],
  ): Promise<Awaited<ReturnType<NonNullable<typeof activeSession.agent.prepareNextTurn>>>> => {
    const needsNextStep =
      !turn ||
      turn.toolResults.length > 0 ||
      turn.message.content.some((part) => part.type === "toolCall");
    if (attempt.pluginRuntimeRefreshPending?.(needsNextStep)) {
      return { stop: true };
    }
    const snapshot =
      previousWithContext && turn
        ? await previousWithContext.call(activeSession.agent, turn, signal)
        : await previousPrepareNextTurn?.call(activeSession.agent, signal);
    if (prepareSystemPromptUpdate) {
      return {
        ...snapshot,
        prepareContinuation: async (context) => {
          const inherited = await snapshot?.prepareContinuation?.(context);
          const { systemPrompt } = await refreshPermissionPrompt(
            inherited?.systemPrompt ?? context.systemPrompt,
            signal,
          );
          return {
            systemPrompt: systemPrompt ?? inherited?.systemPrompt ?? context.systemPrompt,
            tools: activeSession.agent.state.tools.slice(),
          };
        },
      };
    }
    const { systemPrompt: refreshedPrompt } = await refreshPermissionPrompt(
      snapshot?.context?.systemPrompt,
      signal,
    );
    return snapshot?.context && refreshedPrompt !== undefined
      ? {
          ...snapshot,
          context: {
            ...snapshot.context,
            systemPrompt: refreshedPrompt,
            tools: activeSession.agent.state.tools.slice(),
          },
        }
      : snapshot;
  };
  const prepareWithContext: typeof activeSession.agent.prepareNextTurnWithContext = (
    turn,
    signal,
  ) => prepareNextTurn(signal, turn);
  activeSession.agent.prepareNextTurn = prepareNextTurn;
  activeSession.agent.prepareNextTurnWithContext = prepareWithContext;
  attempt.registerPluginRuntimeRefreshConsumer?.(
    () =>
      activeSession.agent.prepareNextTurn === prepareNextTurn &&
      activeSession.agent.prepareNextTurnWithContext === prepareWithContext &&
      activeSession.agent.state.isStreaming &&
      !input.runAbortSignal.aborted,
  );
  return (prepare?: () => Promise<SystemPromptRefresh>) => {
    const previous = permissionPreparation;
    permissionPreparation = prepare ? { prepare, controller: new AbortController() } : undefined;
    previous?.controller.abort();
  };
}
