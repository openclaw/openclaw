import type { JSX } from "@solidjs/web";
import { createContext, createMemo, onSettled } from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { canUseQuestionPrompts } from "../app/question-prompt-client.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  listQuestionPrompts,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
} from "../app/question-prompt.ts";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { projectAgents } from "../lib/reactive/domain-capabilities.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { uiConversationMatches } from "../lib/sessions/session-key.ts";

export function observeSessionQuestions(
  context: ApplicationContext,
  questions: ReturnType<typeof createQuestionPromptState>,
  connected: () => boolean = () => true,
) {
  onSettled(() => {
    let client: ApplicationContext["gateway"]["snapshot"]["client"] | undefined;
    const synchronize = () => {
      const snapshot = context.gateway.snapshot;
      const next =
        snapshot.phase === "connected" &&
        canUseQuestionPrompts(snapshot) &&
        isGatewayMethodAdvertised({ hello: snapshot.hello }, "question.list") === true
          ? snapshot.client
          : null;
      if (client === next) {
        return;
      }
      if (client !== undefined) {
        disposeQuestionPromptState(questions);
      }
      client = next;
      setQuestionPromptClient(questions, next);
      if (next) {
        refreshPendingQuestionsWithRetry(
          questions,
          next,
          () =>
            connected() &&
            context.gateway.snapshot.phase === "connected" &&
            context.gateway.snapshot.client === next,
        );
      }
    };
    const stopGateway = context.gateway.subscribe(synchronize);
    const stopEvents = context.gateway.subscribeEvents((event) => {
      if (connected()) {
        handleQuestionPromptEvent(questions, event);
      }
    });
    synchronize();
    return () => {
      stopGateway();
      stopEvents();
      disposeQuestionPromptState(questions);
    };
  });
}

export const HasPendingQuestion = createContext<(row: GatewaySessionRow) => boolean>(() => false);

function useQuestionMatcher() {
  const context = useOptionalApplication();
  if (!context) {
    return () => false;
  }
  const questions = createQuestionPromptState();
  observeSessionQuestions(context, questions);
  const gateway = projectGateway(context.gateway);
  const agents = projectAgents(context.agents);
  const prompts = projectOwner(questions, (state) => state.revision);
  const pending = createMemo(() => {
    prompts.read();
    return listQuestionPrompts(questions).filter((prompt) => prompt.status === "pending");
  });
  return (row: GatewaySessionRow) =>
    pending().some((prompt) =>
      uiConversationMatches(
        { hello: gateway.read().snapshot.hello, agentsList: agents.read().agentsList },
        row.key,
        prompt.sessionKey,
        prompt.agentId,
        row.agentId,
      ),
    );
}

export function SessionQuestions(props: { children: JSX.Element }) {
  const matches = useQuestionMatcher();
  return <HasPendingQuestion value={matches}>{props.children}</HasPendingQuestion>;
}
