import { commitComposerDraft, queueComposerSubmit } from "./chat-composer-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

export function createQueuedSubmit(
  props: ChatComposerProps,
  state: ChatComposerState,
  visibleDraft: string,
  canSubmitDraft: (draft: string) => boolean,
  submitDraft: (draft: string) => void,
) {
  const queued = state.presentation.queuedSubmit;
  const submitQueued = queued?.draft === visibleDraft;
  return {
    submitQueued,
    queuedSubmitDue:
      queued !== null && (!submitQueued || !props.submitPending || canSubmitDraft(visibleDraft)),
    queueSubmit: (draft: string) => {
      commitComposerDraft(props, draft);
      queueComposerSubmit(state, { draft });
    },
    flushQueuedSubmit: () => {
      const current = state.presentation.queuedSubmit;
      if (current === null) {
        return;
      }
      const draft = props.getDraft?.() ?? props.draft;
      const account = current.account?.();
      if (
        current.draft === draft &&
        (account === "cached" ||
          account === "pending" ||
          (props.submitPending && !canSubmitDraft(draft)))
      ) {
        return;
      }
      queueComposerSubmit(state, null);
      if (current.draft === draft && (!current.account || account === "matched")) {
        submitDraft(draft);
      }
    },
  };
}
