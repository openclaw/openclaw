import type { ApplicationConfigCapability } from "../../../app/config.ts";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import type { ChatAttachmentLimits } from "./chat-attachment-admission.ts";
import type { ChatAttachmentReadLifecycle } from "./chat-attachment-reads.ts";
import type { SidebarContent } from "./chat-sidebar-content-types.ts";

export type ChatAttachmentControlsProps = {
  suggestionComposer?: boolean;
  uploadConfig?: ApplicationConfigCapability;
  attachmentLimits?: ChatAttachmentLimits;
  commentsEditable?: boolean;
  attachmentReads?: ChatAttachmentReadLifecycle;
  attachments?: ChatAttachment[];
  disabled?: boolean;
  cameraActive?: boolean;
  imagesOnly?: boolean;
  getAttachments?: () => ChatAttachment[];
  draft?: string;
  getDraft?: () => string;
  onAttachmentsChange?: (attachments: ChatAttachment[]) => boolean | void;
  onRemoveAttachment?: (attachment: ChatAttachment) => void;
  registerBrowserAnnotationFocus?: (attachmentId: string, element: HTMLButtonElement) => () => void;
  onDraftChange?: (next: string) => void;
  onPendingReadsChange?: (delta: 1 | -1) => void;
  onOpenSidebar?: (content: SidebarContent) => void;
  onOpenImage?: (item: ImageLightboxItem) => void;
  readSignal?: AbortSignal;
};
