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
  retire: (failureText?: string) => void;
};

export type ProgressContinuationCapability = {
  adopt: (this: void, draft: ProgressContinuationDraft) => boolean;
  close: () => void;
};
