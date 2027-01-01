import type { ChannelProgressDraftCompositorSnapshot } from "./progress-draft-compositor.types.js";
import type { ItemProgressPayload } from "./progress-draft-events.js";

export type ProgressContinuationReceipt = {
  channel: string;
  accountId?: string;
  to: string;
  threadId?: string | number;
  messageId: string;
  text: string;
  snapshot: ChannelProgressDraftCompositorSnapshot;
};

export type ProgressContinuationState = {
  operationId: string;
};

export type ProgressContinuationDraft = {
  push: (item: ItemProgressPayload) => void;
  retire: () => void;
  fail?: (text?: string) => void;
};

export function endProgressDraft(draft: ProgressContinuationDraft, failureText?: string): void {
  if (failureText === undefined) {
    draft.retire();
  } else if (draft.fail) {
    draft.fail(failureText);
  } else {
    draft.push({
      itemId: "progress-failure",
      kind: "subagent",
      title: failureText,
      phase: "end",
      status: "failed",
    });
  }
}

export type ProgressContinuationCapability = {
  adopt: (this: void, draft: ProgressContinuationDraft) => boolean;
  close: () => void;
};
