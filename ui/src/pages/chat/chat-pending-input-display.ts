import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readPersistedMediaFacts } from "../../../../src/media/persisted-media-facts.js";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import type { ChatItem, ChatQueueDisplayItem } from "../../lib/chat/chat-types.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isRealUserInput, normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import type { ChatSteerFeedback, ChatSteerNote } from "./chat-pending-inputs.types.ts";
import { buildMessageItems } from "./chat-thread-item-identity.ts";
import type { UnreadSteer } from "./chat-unread-steers.ts";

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

type QueuedSteerReason = NonNullable<PendingInput["steerOutcome"]>["reason"];

const queuedSteerTexts: Partial<Record<NonNullable<QueuedSteerReason>, string>> = {
  no_active_run: "steerNoActiveRun",
  target_ended: "steerTargetEnded",
  incompatible: "steerIncompatible",
  busy: "steerBusy",
};

export function describeQueuedSteer(
  reason: QueuedSteerReason,
  t: PendingInputPreparation["t"],
  paused?: boolean,
): NonNullable<ChatQueueDisplayItem["steerNote"]> {
  if (paused && reason === "incompatible") {
    return {
      label: t("chat.pendingInputs.steerLabel.refused"),
      text: t("chat.pendingInputs.steerIncompatiblePaused"),
    };
  }
  const text = reason && queuedSteerTexts[reason];
  return {
    label: t(`chat.pendingInputs.steerLabel.${text ? reason : "queued"}`),
    text: t(`chat.pendingInputs.${text ?? "steerQueued"}`),
  };
}

function describeSteer(
  input: UnreadSteer,
  note: ChatSteerNote | undefined,
  t: PendingInputPreparation["t"],
): ChatQueueDisplayItem["steerNote"] {
  const outcome = input.steerOutcome ?? note?.previousOutcome;
  const recorded = outcome && describeQueuedSteer(outcome.reason, t, input.paused);
  if (!note) {
    const stopped =
      input.paused && (outcome?.reason === "target_ended" || outcome?.reason === "no_active_run");
    return input.steering || stopped ? undefined : recorded;
  }
  if (note.kind === "recorded") {
    return recorded;
  }
  const { label, text } =
    note.kind === "queued" && note.outcome
      ? describeQueuedSteer(note.outcome.reason, t, input.paused)
      : note;
  if (!recorded || note.kind === "queued") {
    return { label, text };
  }
  const last = t("chat.pendingInputs.steerRecorded", { outcome: recorded.text });
  return { label, text: `${text}\n${last}` };
}

export function preparePendingInputQueueItems(
  inputs: readonly UnreadSteer[],
  preparation: PendingInputPreparation,
  cancelling?: ReadonlySet<string>,
  canEdit = true,
  steerFeedback?: ChatSteerFeedback,
): ChatQueueDisplayItem[] {
  return inputs
    .filter(
      (input) =>
        (((input.queued || input.steering) && input.state === "queued") ||
          (input.state === "cancelled" && input.endCause === "revoked")) &&
        input.runId &&
        isRealUserInput(input.message),
    )
    .toSorted(
      (left, right) =>
        (left.order ?? Infinity) - (right.order ?? Infinity) || left.acceptedAt - right.acceptedAt,
    )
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
        paused: input.paused,
        orderKey: input.order,
        editable:
          canEdit &&
          asNullableRecord(asNullableRecord(input.message)?.["__openclaw"])?.truncated !== true &&
          !readPersistedMediaFacts(asNullableRecord(input.message) ?? {})?.length &&
          normalizedMessage.content.every((part) => part.type === "text"),
        unconfirmed: input.unconfirmed,
        waitingFor: input.waitingFor,
        steering: input.steering,
        sendNow: input.sendNow,
        sendError: input.stuck ? preparation.t("chat.pendingInputs.stuck") : undefined,
        steerNote: input.stuck
          ? undefined
          : describeSteer(input, steerFeedback?.get(input.runId ?? ""), preparation.t),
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
