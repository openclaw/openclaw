import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { t } from "../../i18n/index.ts";
import {
  type PendingInputDisplayOptions,
  preparePendingInputItems,
  preparePendingInputQueueItems,
} from "./chat-pending-input-display.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import { describeChatQueueAttachmentLabels } from "./chat-send-presentation.ts";
import { projectChatSystemNotice } from "./chat-system-notice.ts";

const preparation = { t, describeChatQueueAttachmentLabels, projectChatSystemNotice };

export function buildPendingInputQueueItems(
  inputs: ChatPendingInputsPage["items"],
  cancelling?: ReadonlySet<string>,
  steering?: ChatPendingInputView["steering"],
) {
  return preparePendingInputQueueItems(inputs, preparation, cancelling, steering);
}

export function buildPendingInputItems(
  inputs: ChatPendingInputsPage["items"],
  options: PendingInputDisplayOptions = {},
) {
  return preparePendingInputItems(inputs, preparation, options);
}
