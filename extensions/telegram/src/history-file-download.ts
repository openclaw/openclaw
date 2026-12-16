import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  imageResultFromFile,
  jsonResult,
  readPositiveIntegerParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { resolveMediaBufferPath } from "openclaw/plugin-sdk/media-store";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveTelegramMediaRuntimeOptions } from "./accounts.js";
import { TelegramBotApiFileTooLargeError } from "./bot-handlers.media.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import { isTelegramHistoryNodeAllowed, readTelegramHistory } from "./history-policy.js";
import { openTelegramHistoryRead, type TelegramHistoryReadContext } from "./history-read.js";
import type { TelegramCachedMessageNode } from "./message-cache-codec.js";
import { resolveRetainedTelegramMedia } from "./retained-media.js";
import { withTelegramApiContext } from "./send-context.js";

const TELEGRAM_FILE_REF_PREFIX = "telegram:file/";
const HISTORY_SCAN_PAGE_SIZE = 100;
const HISTORY_SCAN_MAX_PAGES = 5;
const DOWNLOAD_BUDGET_MS = 2 * 60_000;
const TELEGRAM_INLINE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

const mediaLog = createSubsystemLogger("telegram/media");

function readTelegramFileRef(params: Record<string, unknown>): string {
  const raw = readStringParam(params, "fileId");
  if (!raw) {
    throw new Error(
      'Telegram download-file requires fileId: the mediaRef from action="read" (telegram:file/...).',
    );
  }
  const fileId = raw.startsWith(TELEGRAM_FILE_REF_PREFIX)
    ? raw.slice(TELEGRAM_FILE_REF_PREFIX.length)
    : raw;
  if (!/^[\w-]+$/.test(fileId)) {
    throw new Error("Telegram download-file fileId is not a Telegram file reference.");
  }
  return `${TELEGRAM_FILE_REF_PREFIX}${fileId}`;
}

type TelegramHistoryRead = Awaited<ReturnType<typeof openTelegramHistoryRead>>;

async function findReadableMediaMessage(
  read: TelegramHistoryRead,
  mediaRef: string,
  messageId: number | undefined,
): Promise<TelegramCachedMessageNode | undefined> {
  const { scope, policy, cache } = read;
  if (messageId !== undefined) {
    const node = await cache.get({ ...scope, messageId: String(messageId) });
    return node?.mediaRef === mediaRef && (await isTelegramHistoryNodeAllowed({ ...policy, node }))
      ? node
      : undefined;
  }
  let before: string | undefined;
  for (let page = 0; page < HISTORY_SCAN_MAX_PAGES; page++) {
    const result = await readTelegramHistory({
      ...policy,
      cache,
      before,
      limit: HISTORY_SCAN_PAGE_SIZE,
    });
    const match = result.messages.findLast((node) => node.mediaRef === mediaRef);
    if (match) {
      return match;
    }
    if (!result.hasMore || result.messages.length === 0) {
      return undefined;
    }
    before = result.messages[0]!.messageId;
  }
  return undefined;
}

export async function downloadTelegramHistoryFileAction(
  params: Record<string, unknown>,
  cfg: OpenClawConfig,
  context?: TelegramHistoryReadContext,
): Promise<AgentToolResult<unknown>> {
  const mediaRef = readTelegramFileRef(params);
  const messageId = readPositiveIntegerParam(params, "messageId");
  const read = await openTelegramHistoryRead(params, cfg, context);
  const { scope, policy, cache, assertCurrent, assertSenderAllowed } = read;
  const node = await findReadableMediaMessage(read, mediaRef, messageId);
  assertCurrent();
  if (!node) {
    return jsonResult({
      ok: false,
      error:
        "File not found in the readable history of the current Telegram group/topic. Pass the mediaRef returned by action=read for this conversation.",
    });
  }
  const fileId = mediaRef.slice(TELEGRAM_FILE_REF_PREFIX.length);
  const accountConfig = mergeTelegramAccountConfig(policy.cfg, scope.accountId);
  const maxBytes = (accountConfig.mediaMaxMb ?? 100) * 1024 * 1024;
  const retained = resolveRetainedTelegramMedia({
    media: node.resolvedMedia,
    sourceMessage: node.sourceMessage,
    maxBytes,
    ttlHours: policy.cfg.attachments?.ttlHours,
  });
  let path =
    retained && node.resolvedMedia
      ? await resolveMediaBufferPath(node.resolvedMedia.id).catch(() => undefined)
      : undefined;
  let contentType = path ? retained?.contentType : undefined;
  let size = path ? node.resolvedMedia?.size : undefined;
  let downloaded: Awaited<ReturnType<typeof resolveMedia>> | undefined;
  if (!path) {
    let media: Awaited<ReturnType<typeof resolveMedia>>;
    try {
      media = await withTelegramApiContext(
        {
          cfg: policy.cfg,
          accountId: scope.accountId,
          assertPlatformSendAuthorized: assertCurrent,
        },
        async ({ api, account, transport }) =>
          await resolveMedia({
            ctx: {
              message: node.sourceMessage,
              getFile: async (signal) => await api.getFile(fileId, signal),
            },
            maxBytes,
            ...resolveTelegramMediaRuntimeOptions({
              cfg: policy.cfg,
              accountId: scope.accountId,
              token: account.token,
              transport,
            }),
            budget: AbortSignal.timeout(DOWNLOAD_BUDGET_MS),
          }),
      );
    } catch (err) {
      assertCurrent();
      mediaLog.warn(`history media download failed: ${String(err)}`, { chatId: scope.chatId });
      return jsonResult({
        ok: false,
        error:
          err instanceof TelegramBotApiFileTooLargeError
            ? err.message
            : err instanceof MediaFetchError && err.code === "max_bytes"
              ? "Telegram attachment exceeds the configured media size limit."
              : "Telegram attachment could not be downloaded.",
      });
    }
    if (!media) {
      return jsonResult({
        ok: false,
        error: "This Telegram attachment type cannot be downloaded.",
      });
    }
    downloaded = media;
    path = media.path;
    contentType = media.contentType;
    size = media.size;
  }
  await assertSenderAllowed();
  assertCurrent();
  if (downloaded) {
    try {
      await cache.recordResolvedMedia({
        accountId: scope.accountId,
        chatId: scope.chatId,
        messageId: node.messageId,
        media: downloaded,
        botUserId: policy.botUserId,
      });
    } catch (err) {
      mediaLog.warn(`history media record failed: ${String(err)}`, { chatId: scope.chatId });
    }
  }
  const details = {
    ok: true,
    messageId: node.messageId,
    mediaRef,
    path,
    ...(contentType ? { contentType } : {}),
  };
  if (
    contentType?.toLowerCase().startsWith("image/") &&
    size !== undefined &&
    size <= TELEGRAM_INLINE_IMAGE_MAX_BYTES
  ) {
    return await imageResultFromFile({
      label: "telegram-file",
      path,
      extraText: `Saved to ${path}`,
      details: { ...details, media: { outbound: false } },
      imageSanitization: { maxDimensionPx: policy.cfg.agents?.defaults?.imageMaxDimensionPx },
    });
  }
  return jsonResult({
    ...details,
    media: { mediaUrl: path, outbound: false, ...(contentType ? { contentType } : {}) },
  });
}
