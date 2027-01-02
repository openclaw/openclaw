import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { t } from "../../i18n/index.ts";
import {
  type PendingInputDisplayOptions,
  preparePendingInputItems,
  preparePendingInputQueueItems,
} from "./chat-pending-input-display.ts";
import { describeChatQueueAttachmentLabels } from "./chat-send-presentation.ts";
import { projectChatSystemNotice } from "./chat-system-notice.ts";
import type { UnreadSteer } from "./chat-unread-steers.ts";

const preparation = { t, describeChatQueueAttachmentLabels, projectChatSystemNotice };

export function buildPendingInputQueueItems(
  inputs: readonly UnreadSteer[],
  cancelling?: ReadonlySet<string>,
  canEdit?: boolean,
  steerErrors?: ReadonlyMap<string, string>,
) {
  return preparePendingInputQueueItems(inputs, preparation, cancelling, canEdit, steerErrors);
}

export function buildPendingInputItems(
  inputs: ChatPendingInputsPage["items"],
  options: PendingInputDisplayOptions = {},
) {
  return preparePendingInputItems(inputs, preparation, options);
}
