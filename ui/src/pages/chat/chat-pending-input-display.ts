import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readPersistedMediaFacts } from "../../../../src/media/media-facts.js";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import type { ChatItem, ChatQueueDisplayItem } from "../../lib/chat/chat-types.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isRealUserInput, normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { buildMessageItems, isPendingSendMessage } from "./chat-thread-item-identity.ts";

registerChatSystemNoticeEnglish();

type PendingInputPreparation = {
  t: (key: string, params?: Record<string, string>) => string;
  describeChatQueueAttachmentLabels: typeof import("./chat-send-presentation.ts").describeChatQueueAttachmentLabels;
  projectChatSystemNotice: typeof import("./chat-system-notice.ts").projectChatSystemNotice;
};

function describePendingInputMessage(
  message: unknown,
  preparation: PendingInputPreparation,
): string {
  const text = extractText(message);
  if (text?.trim()) {
    return text;
  }
  const normalized = normalizeMessage(message);
  let imageCount = 0;
  const attachmentLabels = normalized.content.flatMap((part) => {
    if (part.type === "image") {
      imageCount += 1;
      return part.sources.map(({ fileName }) => fileName);
    }
    return part.type === "attachment" || part.type === "attachment_error"
      ? part.attachment.label
      : [];
  });
  return (
    preparation.describeChatQueueAttachmentLabels(attachmentLabels) ||
    preparation.describeChatQueueAttachmentLabels(
      (readPersistedMediaFacts(asNullableRecord(message) ?? {}) ?? []).map(
        ({ fileName }) => fileName,
      ),
      imageCount,
    )
  );
}

function describePendingInputMedia(message: unknown, preparation: PendingInputPreparation) {
  const media = readPersistedMediaFacts(asNullableRecord(message) ?? {}) ?? [];
  const files = media.filter(({ kind }) => kind !== "image");
  return preparation.describeChatQueueAttachmentLabels(
    files.map(({ fileName }) => fileName),
    media.length - files.length,
  );
}

export function isSteeringPendingInput(input: PendingInput): boolean {
  return Boolean(input.steerNow && !input.queued && !input.steerOutcome);
}

export function preparePendingInputQueueItems(
  inputs: import("./chat-pending-inputs.types.ts").ChatPendingInputView["queuedInputs"],
  preparation: PendingInputPreparation,
  cancelling?: ReadonlySet<string>,
): ChatQueueDisplayItem[] {
  const visible = inputs
    .filter(
      (input) =>
        (input.state === "queued" ||
          (input.state === "cancelled" && input.endCause === "revoked")) &&
        input.runId &&
        isRealUserInput(input.message),
    )
    .toSorted((left, right) => left.acceptedAt - right.acceptedAt);
  const sendable = visible.findLast((input) => input.steerNow?.status === "available");
  return visible.map<ChatQueueDisplayItem>((input) => {
    const text = describePendingInputMessage(input.message, preparation);
    const { normalizedMessage, displayMarkdown, humanMentions } = prepareChatMessageRender(
      input.message,
    );
    return {
      id: `pending-input:${input.id}`,
      text,
      mentions: displayMarkdown === text ? humanMentions : undefined,
      createdAt: input.acceptedAt,
      pendingRunId: input.runId,
      serverQueued: true,
      steering: isSteeringPendingInput(input) ? true : undefined,
      settling: input.state === "queued" && !input.queued && !input.steerNow ? true : undefined,
      sendNow: input === sendable ? true : undefined,
      attachmentSummary: extractText(input.message)?.trim()
        ? describePendingInputMedia(input.message, preparation) || undefined
        : undefined,
      waitingFor: input.waitingFor,
      sendError: input.stuck ? preparation.t("chat.pendingInputs.stuck") : undefined,
      removing: cancelling?.has(input.id),
      cancelled: input.state === "cancelled" ? true : undefined,
      sender: normalizedMessage.sender ?? undefined,
    };
  });
}

export function prepareSentQueueItem(
  message: unknown,
  preparation: PendingInputPreparation,
): ChatQueueDisplayItem | null {
  const runId = readChatThreadMessageIdentity(message)?.sendId;
  if (!runId) {
    return null;
  }
  const { normalizedMessage, displayMarkdown, humanMentions } = prepareChatMessageRender(message);
  const text = describePendingInputMessage(message, preparation);
  return {
    id: `pending-send:${runId}`,
    text,
    mentions: displayMarkdown === text ? humanMentions : undefined,
    createdAt: normalizedMessage.timestamp,
    pendingRunId: runId,
    sendState: "sending",
    steering: isPendingSendMessage(message) ? true : undefined,
    sender: normalizedMessage.sender ?? undefined,
    attachments: normalizedMessage.content.flatMap((part) =>
      part.type === "image"
        ? part.sources.map(({ url, fileName }, index) => ({
            id: `${runId}:${index}`,
            mimeType: "image/*",
            fileName,
            previewUrl: url,
          }))
        : [],
    ),
  };
}

const PENDING_INPUT_PREVIEW_MAX_CHARS = 60;

function describePendingInputPreview(
  message: unknown,
  preparation: PendingInputPreparation,
): string {
  const compact = describePendingInputMessage(message, preparation).replace(/\s+/gu, " ").trim();
  if (!compact) {
    return preparation.t("chat.pendingInputs.untitledInput");
  }
  return compact.length > PENDING_INPUT_PREVIEW_MAX_CHARS
    ? `${truncateUtf16Safe(compact, PENDING_INPUT_PREVIEW_MAX_CHARS - 1)}…`
    : compact;
}

type PendingInput = ChatPendingInputsPage["items"][number];
const receiptOnlyCancellations = new WeakSet<PendingInput>();

export function isReceiptOnlyCancellation(input: PendingInput): boolean {
  return receiptOnlyCancellations.has(input);
}

export function cancelledInputFromReceipt({
  id,
  runId,
  acceptedAt,
  message,
}: PendingInput): PendingInput {
  const input: PendingInput = { id, runId, acceptedAt, message, state: "cancelled" };
  receiptOnlyCancellations.add(input);
  return input;
}

function isHeldCommandResult({ state, message }: PendingInput): boolean {
  const provenance = asNullableRecord(asNullableRecord(message)?.provenance);
  return (
    state === "cancelled" &&
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === "exec"
  );
}

function prepareHeldResultNotice(
  { id, acceptedAt, endCause }: PendingInput,
  { t }: PendingInputPreparation,
  canResend: boolean | undefined,
): ChatItem[] {
  const { heldReason } = registerChatSystemNoticeEnglish.catalog.chat.pendingInputs;
  if (!endCause || !Object.hasOwn(heldReason, endCause)) {
    return [];
  }
  return [
    {
      kind: "notice",
      key: `pending-input:${id}:state`,
      timestamp: acceptedAt,
      text: t(`chat.pendingInputs.${canResend ? "heldResult" : "heldReason"}.${endCause}`),
      retiredPendingInput: { id },
    },
  ];
}

export type PendingInputDisplayOptions = {
  workspaceSyncPendingRunIds?: readonly string[];
  workerSetupPending?: boolean;
  canResend?: boolean;
  showToolCalls?: boolean;
};

export function pendingInputSetupStatus(
  input: PendingInput,
  options: PendingInputDisplayOptions,
): "waitingForWorkerSetup" | "waitingForWorkspaceSync" | undefined {
  if (input.state !== "queued" || !input.runId || input.steerNow) {
    return undefined;
  }
  return options.workerSetupPending
    ? "waitingForWorkerSetup"
    : options.workspaceSyncPendingRunIds?.includes(input.runId)
      ? "waitingForWorkspaceSync"
      : undefined;
}

export function preparePendingInputItems(
  inputs: ChatPendingInputsPage["items"],
  preparation: PendingInputPreparation,
  options: PendingInputDisplayOptions,
): ChatItem[] {
  const items: ChatItem[] = [];
  for (const input of inputs) {
    if (isHeldCommandResult(input)) {
      items.push(...prepareHeldResultNotice(input, preparation, options.canResend));
      continue;
    }
    const { state } = input;
    const human = isRealUserInput(input.message);
    if (
      asNullableRecord(input.message)?.display === false ||
      (input.endCause === "revoked" && human) ||
      (state !== "queued" && state !== "cancelled")
    ) {
      continue;
    }
    const receiptOnly = isReceiptOnlyCancellation(input);
    const retired =
      human &&
      !input.queued &&
      state === "cancelled" &&
      input.endCause !== "user-stop" &&
      !receiptOnly
        ? {
            id: input.id,
            preview: describePendingInputPreview(input.message, preparation),
          }
        : undefined;
    const pending: Parameters<PendingInputPreparation["projectChatSystemNotice"]>[2] = human
      ? {
          status: pendingInputSetupStatus(input, options) ?? state,
          canResend: !receiptOnly && options.canResend,
          key: `pending-input:${input.id}:state`,
          timestamp: input.acceptedAt,
          endCause: input.endCause,
          ...(retired ? { retired } : {}),
        }
      : undefined;
    items.push(
      ...buildMessageItems([input.message], () =>
        input.runId ? `send:${input.runId}` : `pending-input:${input.id}`,
      ).flatMap((item) =>
        preparation.projectChatSystemNotice(
          { ...item, startsTurn: true },
          undefined,
          pending,
          options.showToolCalls,
        ),
      ),
    );
  }
  return items;
}
