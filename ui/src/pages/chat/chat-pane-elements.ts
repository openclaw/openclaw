import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type { BoardFace } from "../../lib/board/settings.ts";
import type { ChatSelectionAnnotation } from "../../lib/chat/chat-types.ts";
import type { PrefetchedChatHistory } from "./session-prefetch-history.ts";

export type ChatPaneElement = HTMLElement & {
  active?: boolean;
  cancelSwitchRevealAnimations?: () => void;
  agentId?: string;
  readonly conversationHidden?: boolean;
  adoptPrefetchedHistory?: (history: PrefetchedChatHistory, requestedCursor?: string) => void;
  readonly composerElement?: HTMLTextAreaElement | null;
  readonly composerRestored?: Promise<void>;
  readonly headerElement?: HTMLElement | null;
  discardStagedAttachments?: () => void;
  hasChatThread?: boolean;
  paneId?: string;
  prepareForEviction?: () => void;
  hasQueuedMessageEdit?: boolean;
  presented?: boolean;
  captureNavigationFace?: () => BoardFace | undefined;
  routeFace?: BoardFace;
  sessionKey?: string;
  switchFrameSettled?: boolean;
  settleSessionSwitch?: () => void;
  transcriptLoading?: boolean;
  transcriptReady?: boolean;
  updateComplete?: Promise<unknown>;
  visuallyPresented?: boolean;
  workContextAttachment?: ChatWorkContext;
  stageSelectionComment?: (annotation: ChatSelectionAnnotation) => boolean;
};

const panes = new Set<ChatPaneElement>();
const unboundPanes = new Set<HTMLElement>();

export function registerChatPane(pane: ChatPaneElement): () => void {
  panes.add(pane);
  return () => panes.delete(pane);
}

export function chatPanesWithin(root: Node): ChatPaneElement[] {
  return [...panes].filter((pane) => root.contains(pane));
}

export function registerUnboundPane(pane: HTMLElement): () => void {
  unboundPanes.add(pane);
  return () => unboundPanes.delete(pane);
}

export function unboundPanesWithin(root: Node): HTMLElement[] {
  return [...unboundPanes].filter((pane) => root.contains(pane));
}
