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
  const submitQueued = queued?.draft === visibleDraft && queued.isCurrent?.() !== false;
  return {
    submitQueued,
    queuedSubmitDue:
      queued !== null && (!submitQueued || !props.submitPending || canSubmitDraft(visibleDraft)),
    queueSubmit: (draft: string) => {
      const scope = state.composerDraftScope;
      const gatewayScope = props.gatewayScope;
      const writerId = props.contextGateway?.snapshot.selfUser?.id;
      commitComposerDraft(props, draft);
      queueComposerSubmit(
        state,
        draft,
        () =>
          scope === state.composerDraftScope &&
          gatewayScope === props.gatewayScope &&
          writerId === props.contextGateway?.snapshot.selfUser?.id,
      );
    },
    flushQueuedSubmit: () => {
      const current = state.presentation.queuedSubmit;
      if (current === null) {
        return;
      }
      const draft = props.getDraft?.() ?? props.draft;
      const matches = current.draft === draft && current.isCurrent?.() !== false;
      if (matches && props.submitPending && !canSubmitDraft(draft)) {
        return;
      }
      queueComposerSubmit(state, null);
      if (matches) {
        submitDraft(draft);
      }
    },
  };
}
