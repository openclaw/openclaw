import { createChangeListeners, registerListener } from "../../../src/shared/listeners.js";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { canUseQuestionPrompts } from "./question-prompt-client.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
  type QuestionPrompt,
} from "./question-prompt.ts";

// One read-only projection per Gateway. Answer forms still own their drafts. An unmounted
// sidebar keeps its current records, not a subscription, timer, or in-flight list read.
const feeds = new WeakMap<ApplicationGateway, ReturnType<typeof createFeed>>();
function createFeed(gateway: ApplicationGateway) {
  const listeners = createChangeListeners();
  const arrivals = new Set<(question: QuestionPrompt) => void>();
  let revision = 0;
  const publish = () => {
    revision++;
    listeners.publish();
  };
  let state = createQuestionPromptState(publish);
  let scope = gatewayPresentationScope(gateway);
  let users = 0;
  let stops: (() => void)[] = [];
  let admitted = false;
  const sync = () => {
    const snapshot = gateway.snapshot,
      nextScope = gatewayPresentationScope(gateway);
    const connected = snapshot.phase === "connected";
    const allowed = connected && canUseQuestionPrompts(snapshot);
    if (
      scope !== nextScope ||
      (allowed && state.ownerClient && state.ownerClient !== snapshot.client) ||
      (connected && !allowed && admitted)
    ) {
      disposeQuestionPromptState(state);
      state = createQuestionPromptState(publish);
      scope = nextScope;
      publish();
    }
    if (connected) {
      admitted = allowed;
    }
    const next = allowed ? snapshot.client : null;
    if (state.client === next) {
      return;
    }
    setQuestionPromptClient(state, next);
    if (next && isGatewayMethodAdvertised(snapshot, "question.list")) {
      const current = state;
      refreshPendingQuestionsWithRetry(
        current,
        next,
        () => state === current && state.client === next,
      );
    }
  };
  return {
    get revision() {
      return revision;
    },
    get pending(): readonly QuestionPrompt[] {
      return state.snapshot.filter((q) => q.status === "pending" && q.expiresAtMs > Date.now());
    },
    subscribe: listeners.subscribe,
    subscribeArrivals: (listener: (question: QuestionPrompt) => void) =>
      registerListener(arrivals, listener),
    acquire() {
      if (++users === 1) {
        stops = [
          gateway.subscribe(sync),
          gateway.subscribeEvents((event) => {
            if (!state.client) {
              return;
            }
            handleQuestionPromptEvent(state, event, (q) => {
              for (const listener of arrivals) {
                listener(q);
              }
            });
          }),
        ];
        sync();
      }
    },
    release(this: void) {
      if (--users === 0) {
        for (const stop of stops) {
          stop();
        }
        stops = [];
        disposeQuestionPromptState(state);
      }
    },
  };
}
export function acquireQuestionAttention(gateway: ApplicationGateway) {
  const feed = feeds.get(gateway) ?? createFeed(gateway);
  feeds.set(gateway, feed);
  feed.acquire();
  return { feed, release: feed.release };
}
