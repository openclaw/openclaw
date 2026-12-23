import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { isTelegramFileRejection } from "./network-errors.js";
import { isTelegramPhotoLimitError } from "./send-error-predicates.js";
import type { TelegramPreparedSender } from "./send-prepared.js";

// Telegram Bot API sendMediaGroup accepts 2–10 items per album.
const TELEGRAM_MEDIA_GROUP_LIMIT = 10;

export class MediaRejectedError extends Error {
  constructor(
    accepted: readonly string[],
    readonly rejected: readonly { label: string; mediaUrl: string }[],
    cause: unknown,
  ) {
    super(
      `Delivered: ${accepted.join(", ") || "nothing"}. Not delivered: ${rejected.map((item) => item.label).join(", ")} (rejected by Telegram).${accepted.length > 0 ? " Don't send the delivered files again." : ""}`,
      { cause },
    );
  }
}

type MediaBatchPlan<T> = {
  mediaUrls: readonly string[];
  prepare: (mediaUrl: string, index: number) => Promise<T>;
  canGroup: (item: T, index: number) => boolean;
};

async function* planTelegramMediaBatches<T>(
  params: MediaBatchPlan<T>,
): AsyncGenerator<[T, ...T[]]> {
  let photos: [T, ...T[]] | undefined;
  for (const [index, mediaUrl] of params.mediaUrls.entries()) {
    let item: T;
    try {
      item = await params.prepare(mediaUrl, index);
    } catch (error) {
      // Preserve the preceding attachments when loading a later file fails.
      // The caller records their acceptance before this failure propagates.
      if (photos) {
        yield photos;
      }
      throw error;
    }
    if (!params.canGroup(item, index)) {
      if (photos) {
        yield photos;
        photos = undefined;
      }
      yield [item];
      continue;
    }
    if (photos) {
      photos.push(item);
    } else {
      photos = [item];
    }
    if (photos.length === TELEGRAM_MEDIA_GROUP_LIMIT) {
      yield photos;
      photos = undefined;
    }
  }
  if (photos) {
    yield photos;
  }
}

export async function deliverTelegramMediaBatches<T>(
  params: MediaBatchPlan<T> & {
    sender: TelegramPreparedSender;
    send: (batch: [T, ...T[]]) => Promise<void>;
    beforeSplit?: (batch: [T, ...T[]]) => void;
    afterBatch?: () => Promise<void>;
    onRejected: (error: unknown) => void;
  },
): Promise<T[]> {
  const attempt = async (batch: [T, ...T[]]): Promise<T[]> => {
    const acceptedCount = params.sender.parts.length;
    try {
      await params.send(batch);
      return [];
    } catch (error) {
      if (
        params.sender.parts.length > acceptedCount ||
        isChannelPartialDeliveryError(error) ||
        !isTelegramFileRejection(error)
      ) {
        throw error;
      }
      if (batch.length === 1 || !isTelegramPhotoLimitError(error)) {
        params.onRejected(error);
        return batch;
      }
    }
    params.beforeSplit?.(batch);
    const rejected: T[] = [];
    for (const item of batch) {
      rejected.push(...(await attempt([item])));
    }
    return rejected;
  };
  const rejected: T[] = [];
  for await (const batch of planTelegramMediaBatches(params)) {
    rejected.push(...(await attempt(batch)));
    await params.afterBatch?.();
  }
  const failed: T[] = [];
  for (const item of rejected) {
    failed.push(...(await attempt([item])));
    await params.afterBatch?.();
  }
  return failed;
}
