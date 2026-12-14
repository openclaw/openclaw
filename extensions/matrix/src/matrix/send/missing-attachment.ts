import {
  isChannelPartialDeliveryError,
  type ChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";

const MATRIX_MISSING_ATTACHMENT_MESSAGE =
  "File not found. Send a working link or attach the file directly.";

export const MATRIX_MISSING_ATTACHMENT_NOTICE = `[${MATRIX_MISSING_ATTACHMENT_MESSAGE}]`;

export class MatrixMissingAttachmentError extends Error {
  readonly code = "MATRIX_MISSING_ATTACHMENT" as const;

  constructor(options?: ErrorOptions) {
    super(MATRIX_MISSING_ATTACHMENT_MESSAGE, options);
    this.name = "MatrixMissingAttachmentError";
  }
}

function isMatrixMissingAttachmentError(error: unknown): error is MatrixMissingAttachmentError {
  if (error instanceof MatrixMissingAttachmentError) {
    return true;
  }
  return (
    error instanceof Error &&
    error.cause !== undefined &&
    isMatrixMissingAttachmentError(error.cause)
  );
}

export type MatrixAttachmentSendInput = {
  index: number;
  text: string;
  mediaUrl?: string;
  missingAttachmentNotice?: boolean;
};

export type MatrixAcceptedSend<Result> = Result | ChannelPartialDeliveryError["deliveryResult"];

export type MatrixAttachmentSequenceOutcome<Result> = {
  accepted: MatrixAcceptedSend<Result>[];
  acceptedMessageIds: string[];
  cause?: unknown;
};

function concreteMessageIds(entry: unknown): string[] {
  if (!entry || typeof entry !== "object") {
    return [];
  }
  const record = entry as {
    messageId?: unknown;
    messageIds?: unknown;
    receipt?: { platformMessageIds?: unknown; parts?: unknown };
  };
  const candidates: unknown[] = [
    ...(Array.isArray(record.receipt?.platformMessageIds) ? record.receipt.platformMessageIds : []),
    ...(Array.isArray(record.receipt?.parts)
      ? record.receipt.parts.map((part) =>
          part && typeof part === "object"
            ? (part as { platformMessageId?: unknown }).platformMessageId
            : undefined,
        )
      : []),
    ...(Array.isArray(record.messageIds) ? record.messageIds : []),
    record.messageId,
  ];
  return candidates.filter(
    (id): id is string =>
      typeof id === "string" &&
      Boolean(id.trim()) &&
      id.trim() !== "unknown" &&
      id.trim() !== "suppressed",
  );
}

export async function sendMatrixAttachmentSequence<Result>(params: {
  text: string;
  mediaUrls: readonly (string | undefined)[];
  textAlreadyVisible?: boolean;
  missingAttachmentFallback?: boolean;
  send: (input: MatrixAttachmentSendInput) => Promise<Result>;
}): Promise<MatrixAttachmentSequenceOutcome<Result>> {
  const fallback = params.missingAttachmentFallback !== false;
  const accepted: MatrixAcceptedSend<Result>[] = [];
  const acceptedMessageIds = new Set<string>();
  const deferredNoticeIndexes: number[] = [];
  let deferredNoticeError: unknown;
  let missingAttachmentError: MatrixMissingAttachmentError | undefined;
  let terminalCause: unknown;

  const record = (entry: MatrixAcceptedSend<Result>) => {
    accepted.push(entry);
    for (const id of concreteMessageIds(entry)) {
      acceptedMessageIds.add(id);
    }
  };
  const noteMissingAttachment = (cause: unknown) => {
    missingAttachmentError ??=
      cause instanceof MatrixMissingAttachmentError
        ? cause
        : new MatrixMissingAttachmentError({ cause });
  };
  const sendNotice = async (index: number) => {
    try {
      record(
        await params.send({
          index,
          text: MATRIX_MISSING_ATTACHMENT_NOTICE,
          missingAttachmentNotice: true,
        }),
      );
    } catch (error) {
      if (!isChannelPartialDeliveryError(error)) {
        terminalCause = error;
        return;
      }
      record(error.deliveryResult);
      if (fallback && isMatrixMissingAttachmentError(error.cause)) {
        noteMissingAttachment(error.cause);
        return;
      }
      terminalCause = error.cause ?? error;
    }
  };
  const flushDeferredNotices = async () => {
    if (acceptedMessageIds.size === 0) {
      return;
    }
    while (deferredNoticeIndexes.length > 0) {
      await sendNotice(deferredNoticeIndexes.shift()!);
      if (terminalCause !== undefined) {
        break;
      }
    }
  };

  for (const [index, mediaUrl] of params.mediaUrls.entries()) {
    try {
      record(await params.send({ index, text: index === 0 ? params.text : "", mediaUrl }));
    } catch (error) {
      if (isChannelPartialDeliveryError(error)) {
        record(error.deliveryResult);
        if (!fallback || !isMatrixMissingAttachmentError(error.cause)) {
          terminalCause = error.cause ?? error;
          break;
        }
        noteMissingAttachment(error.cause);
        await flushDeferredNotices();
        if (terminalCause !== undefined) {
          break;
        }
        continue;
      }
      if (
        fallback &&
        error instanceof MediaFetchError &&
        error.status === 404 &&
        (params.mediaUrls.length > 1 || params.textAlreadyVisible)
      ) {
        noteMissingAttachment(error);
        if (params.text.trim() || params.textAlreadyVisible || acceptedMessageIds.size > 0) {
          await sendNotice(index);
          if (terminalCause !== undefined) {
            break;
          }
        } else {
          deferredNoticeIndexes.push(index);
          deferredNoticeError ??= error;
        }
        continue;
      }
      terminalCause = error;
      break;
    }
    await flushDeferredNotices();
    if (terminalCause !== undefined) {
      break;
    }
  }

  if (terminalCause === undefined && deferredNoticeIndexes.length > 0) {
    if (acceptedMessageIds.size === 0) {
      terminalCause = deferredNoticeError ?? missingAttachmentError;
    } else {
      await flushDeferredNotices();
    }
  }
  const cause = terminalCause ?? missingAttachmentError;
  return {
    accepted,
    acceptedMessageIds: [...acceptedMessageIds],
    ...(cause !== undefined ? { cause } : {}),
  };
}
