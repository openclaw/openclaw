import type { BoardFace } from "../../lib/board/settings.ts";
import type { ChatWorkContext } from "./chat-work-context.ts";

export type ChatPaneElement = HTMLElement & {
  active?: boolean;
  cancelSwitchRevealAnimations?: () => void;
  readonly composerElement?: HTMLTextAreaElement | null;
  readonly headerElement?: HTMLElement | null;
  discardStagedAttachments?: () => void;
  hasChatThread?: boolean;
  paneId?: string;
  prepareForEviction?: () => void;
  hasQueuedMessageEdit?: boolean;
  presented?: boolean;
  captureNavigationFace?: () => BoardFace | undefined;
  readSwitchFrameGeometry?: () => string | null;
  routeFace?: BoardFace;
  sessionKey?: string;
  switchFrameSettled?: boolean;
  transcriptLoading?: boolean;
  transcriptPositionSettled?: boolean;
  transcriptReady?: boolean;
  updateComplete?: Promise<unknown>;
  visuallyPresented?: boolean;
  workContextAttachment?: ChatWorkContext;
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
