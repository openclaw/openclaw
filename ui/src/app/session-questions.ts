import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import type { ApplicationContext } from "./context.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import { canUseQuestionPrompts } from "./question-prompt-client.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  listQuestionPrompts,
  type QuestionPrompt,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
} from "./question-prompt.ts";

type Gateway = ApplicationContext["gateway"];
const owners = new WeakMap<Gateway, ReturnType<typeof createSessionQuestions>>();

export function sessionQuestions(gateway: Gateway) {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = createSessionQuestions(gateway);
    owners.set(gateway, owner);
  }
  return owner;
}

function createSessionQuestions(gateway: Gateway) {
  const listeners = new Set<() => void>();
  let pending: QuestionPrompt[] = [];
  let stop: (() => void) | undefined;

  function connect() {
    let scope = gatewayPresentationScope(gateway);
    let questions = createQuestionPromptState(publish);
    function publish() {
      pending = listQuestionPrompts(questions).filter((prompt) => prompt.status === "pending");
      for (const listener of listeners) {
        listener();
      }
    }
    function synchronize() {
      const snapshot = gateway.snapshot;
      const nextScope = gatewayPresentationScope(gateway);
      if (
        scope !== nextScope ||
        (snapshot.client && questions.ownerClient && snapshot.client !== questions.ownerClient)
      ) {
        scope = nextScope;
        disposeQuestionPromptState(questions);
        questions = createQuestionPromptState(publish);
        publish();
      }
      const client =
        snapshot.phase === "connected" &&
        canUseQuestionPrompts(snapshot) &&
        isGatewayMethodAdvertised({ hello: snapshot.hello }, "question.list")
          ? snapshot.client
          : null;
      if (questions.client === client) {
        return;
      }
      setQuestionPromptClient(questions, client);
      if (client) {
        refreshPendingQuestionsWithRetry(questions, client);
      }
    }
    const stopGateway = gateway.subscribe(synchronize);
    const stopEvents = gateway.subscribeEvents((event) =>
      handleQuestionPromptEvent(questions, event),
    );
    synchronize();
    return () => {
      stopGateway();
      stopEvents();
      disposeQuestionPromptState(questions);
      pending = [];
    };
  }

  return {
    get pending(): readonly QuestionPrompt[] {
      return pending;
    },
    subscribe(listener: () => void) {
      stop ??= connect();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}
