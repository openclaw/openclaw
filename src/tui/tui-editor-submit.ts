import type { QueueMode } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import type { TuiChatSubmitSnapshot } from "./tui-submit-state.js";

export type TuiEditorSubmit = {
  snapshot?: TuiChatSubmitSnapshot;
  attachments?: readonly TuiPendingImageAttachment[];
  queueMode?: QueueMode;
  restoreDraft?: () => void;
  restoreFailedSend?: () => void;
};
