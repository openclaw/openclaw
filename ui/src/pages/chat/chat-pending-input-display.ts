import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readPersistedMediaFacts } from "../../../../src/media/media-facts.js";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import type { ChatItem, ChatQueueDisplayItem } from "../../lib/chat/chat-types.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isRealUserInput, normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import type { ChatSteerFeedback } from "./chat-pending-inputs.types.ts";
import { buildMessageItems, isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { selectChatInputDisplay } from "./history-merge.ts";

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

export function preparePendingInputQueueItems(
  inputs: import("./chat-pending-inputs.types.ts").ChatPendingInputView["queuedInputs"],
  preparation: PendingInputPreparation,
  cancelling?: ReadonlySet<string>,
  steerFeedback?: ChatSteerFeedback,
): ChatQueueDisplayItem[] {
  return inputs
    .filter(
      (input) =>
        ((input.queued && input.state === "queued") ||
          (input.state === "cancelled" && input.endCause === "revoked")) &&
        input.runId &&
        isRealUserInput(input.message),
    )
    .toSorted((left, right) => left.acceptedAt - right.acceptedAt)
    .map<ChatQueueDisplayItem>((input) => {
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
        waitingFor: input.waitingFor,
        sendError: input.stuck
          ? preparation.t("chat.pendingInputs.stuck")
          : steerFeedback?.get(input.runId ?? "")?.text,
        removing: cancelling?.has(input.id),
        cancelled: input.state === "cancelled" ? true : undefined,
        sender: normalizedMessage.sender ?? undefined,
      };
    });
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

export type PendingSteer = PendingInput & { sendNow?: true; steerFeedback?: string };
const presentedSteers = new WeakMap<PendingInput, PendingSteer>();

export function createPendingSteerLookup(
  inputs: ChatPendingInputsPage["items"] | undefined,
  messages: readonly unknown[] = [],
  steerFeedback?: ChatSteerFeedback,
) {
  if (!inputs?.length) {
    return undefined;
  }
  const pendingSteers = new Map<string, PendingSteer>();
  const { pendingInputs } = selectChatInputDisplay(messages, [], inputs, (message) =>
    isPendingSendMessage(message)
      ? readPendingSendStatus(message)?.state === "sending"
      : readChatThreadMessageIdentity(message)?.sequence === null,
  );
  const steers = pendingInputs.filter(
    (input) => input.state === "queued" && input.steerNow && input.runId,
  );
  const sendable = steers.reduce<PendingInput | undefined>(
    (latest, input) =>
      input.steerNow?.status === "available" && (!latest || input.acceptedAt >= latest.acceptedAt)
        ? input
        : latest,
    undefined,
  );
  for (const input of steers) {
    let steer: PendingSteer = input;
    const sendNow = input === sendable || undefined;
    const feedback = steerFeedback?.get(input.runId ?? "")?.text;
    if (sendNow || feedback) {
      const previous = presentedSteers.get(input);
      steer =
        previous && previous.sendNow === sendNow && previous.steerFeedback === feedback
          ? previous
          : { ...input, sendNow, steerFeedback: feedback };
      presentedSteers.set(input, steer);
    }
    pendingSteers.set(`${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${input.id}`, steer);
    if (input.runId) {
      pendingSteers.set(input.runId, steer);
    }
  }
  if (!pendingSteers.size) {
    return undefined;
  }
  return (message: unknown) => {
    const identity = readChatThreadMessageIdentity(message);
    if (identity?.role !== "user" || identity.sequence !== null || isPendingSendMessage(message)) {
      return undefined;
    }
    return pendingSteers.get(identity.id ?? identity.sendId ?? "");
  };
}
