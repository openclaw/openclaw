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

export function isMatrixMissingAttachmentError(
  error: unknown,
): error is MatrixMissingAttachmentError {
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

export async function sendMatrixAttachmentSequence<Result>(params: {
  text: string;
  mediaUrls: readonly (string | undefined)[];
  textAlreadyVisible?: boolean;
  hasVisibleResult: () => boolean;
  send: (input: MatrixAttachmentSendInput) => Promise<Result>;
  record?: (result: Result | ChannelPartialDeliveryError["deliveryResult"]) => void;
}): Promise<{ missingAttachmentError?: MatrixMissingAttachmentError }> {
  let missingAttachmentError: MatrixMissingAttachmentError | undefined;
  const deferredNoticeIndexes: number[] = [];
  let deferredNoticeError: unknown;

  const sendNotice = async (index: number) => {
    try {
      const result = await params.send({
        index,
        text: MATRIX_MISSING_ATTACHMENT_NOTICE,
        missingAttachmentNotice: true,
      });
      params.record?.(result);
    } catch (error) {
      if (!isChannelPartialDeliveryError(error)) {
        throw error;
      }
      params.record?.(error.deliveryResult);
      if (!isMatrixMissingAttachmentError(error.cause)) {
        throw error.cause ?? error;
      }
    }
  };
  const flushDeferredNotices = async () => {
    for (const index of deferredNoticeIndexes.splice(0)) {
      await sendNotice(index);
    }
  };

  for (const [index, mediaUrl] of params.mediaUrls.entries()) {
    try {
      const result = await params.send({ index, text: index === 0 ? params.text : "", mediaUrl });
      params.record?.(result);
    } catch (error) {
      if (isChannelPartialDeliveryError(error)) {
        params.record?.(error.deliveryResult);
        if (!isMatrixMissingAttachmentError(error.cause)) {
          throw error.cause ?? error;
        }
        missingAttachmentError ??=
          error.cause instanceof MatrixMissingAttachmentError
            ? error.cause
            : new MatrixMissingAttachmentError({ cause: error.cause ?? error });
        await flushDeferredNotices();
        continue;
      }
      if (
        error instanceof MediaFetchError &&
        error.status === 404 &&
        (params.mediaUrls.length > 1 || params.textAlreadyVisible)
      ) {
        missingAttachmentError ??= new MatrixMissingAttachmentError({ cause: error });
        if (params.text.trim() || params.textAlreadyVisible || params.hasVisibleResult()) {
          await sendNotice(index);
        } else {
          deferredNoticeIndexes.push(index);
          deferredNoticeError ??= error;
        }
        continue;
      }
      throw error;
    }
    await flushDeferredNotices();
  }

  if (deferredNoticeIndexes.length > 0) {
    if (!params.hasVisibleResult()) {
      throw deferredNoticeError ?? missingAttachmentError;
    }
    await flushDeferredNotices();
  }
  return { missingAttachmentError };
}
