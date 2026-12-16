import type { ChatAttachment } from "./chat-types.ts";

export type PrivateComposerDraft = {
  text: string;
  attachments: readonly ChatAttachment[];
  hasGoal: boolean;
  pendingReads: number;
  isCurrent: () => boolean;
  signal: AbortSignal;
  labels?: { title: string; description: string; text: string; discard: string };
};

export type ReviewPrivateComposerDraft = (draft: PrivateComposerDraft) => Promise<boolean>;
