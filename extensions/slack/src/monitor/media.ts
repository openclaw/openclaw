import fs from "node:fs/promises";
import type { WebClient as SlackWebClient } from "@slack/web-api";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { normalizeHostname } from "openclaw/plugin-sdk/host-runtime";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { resolveRequestUrl } from "openclaw/plugin-sdk/request-url";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  normalizeOptionalLowercaseString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  racePromiseWithAbortSignal,
  raceWithTimeout,
  resolveTimeoutMs,
} from "openclaw/plugin-sdk/time-runtime";
import { formatSlackFileReference } from "../file-reference.js";
import type { SlackAttachment, SlackFile } from "../types.js";
import { formatSlackForwardedMessage } from "./block-text.js";
import {
  MAX_SLACK_MEDIA_FILES,
  type SlackMediaPreparation,
  type SlackMediaResult,
} from "./media-types.js";
import {
  type FetchLike,
  captureChannelReadAuthority,
  fetchWithRuntimeDispatcher,
  MediaFetchError,
  saveRemoteMedia,
  slackMediaLog,
  unlinkIfExists,
} from "./media.runtime.js";
import { isGovSlackClient } from "./slack-client-kind.js";
export type { SlackMediaResult } from "./media-types.js";

function isSlackHostname(hostname: string, govSlack: boolean): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return false;
  }
  if (govSlack) {
    return normalized === "files.slack-gov.com";
  }
  const allowedSuffixes = ["slack.com", "slack-edge.com", "slack-files.com"];
  return allowedSuffixes.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`),
  );
}

function assertSlackFileUrl(rawUrl: string, govSlack: boolean): URL {
  const parsed = URL.parse(rawUrl);
  if (!parsed) {
    throw new Error(`Invalid Slack file URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing Slack file URL with non-HTTPS protocol: ${parsed.protocol}`);
  }
  if (!isSlackHostname(parsed.hostname, govSlack)) {
    throw new Error(
      `Refusing to send Slack token to non-Slack host "${parsed.hostname}" (url: ${rawUrl})`,
    );
  }
  return parsed;
}

function captureSlackMediaReadGuard(params: {
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
}): (() => void) | undefined {
  const inherited = captureChannelReadAuthority();
  const { assertCurrent, abortSignal } = params;
  if (!assertCurrent && !abortSignal) {
    return inherited;
  }
  return () => {
    inherited?.();
    abortSignal?.throwIfAborted();
    assertCurrent?.();
  };
}

function createSlackMediaFetch(
  govSlack: boolean,
  assertReadAuthority = captureChannelReadAuthority(),
): FetchLike {
  return async (input, init) => {
    const url = resolveRequestUrl(input);
    if (!url) {
      throw new Error("Unsupported fetch input: expected string, URL, or Request");
    }
    const parsed = assertSlackFileUrl(url, govSlack);
    const fetchImpl = "dispatcher" in (init ?? {}) ? fetchWithRuntimeDispatcher : globalThis.fetch;
    assertReadAuthority?.();
    return fetchImpl(parsed.href, { ...init, redirect: "manual" });
  };
}

const SLACK_MEDIA_SSRF_POLICY = {
  allowedHostnames: ["*.slack.com", "*.slack-edge.com", "*.slack-files.com"],
  hostnameAllowlist: ["*.slack.com", "*.slack-edge.com", "*.slack-files.com"],
  allowRfc2544BenchmarkRange: true,
};
const SLACK_GOV_MEDIA_SSRF_POLICY = {
  hostnameAllowlist: ["files.slack-gov.com"],
  allowRfc2544BenchmarkRange: true,
};
type SlackMediaDownloadParams = {
  url: string;
  token: string;
  maxBytes: number;
  govSlack: boolean;
  cfg?: OpenClawConfig;
  readIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
};

async function saveSlackMedia(
  params: SlackMediaDownloadParams & {
    assertReadAuthority?: () => void;
    file?: SlackFile;
  },
): ReturnType<typeof saveRemoteMedia> {
  const { abortSignal } = params;
  abortSignal?.throwIfAborted();
  const url = assertSlackFileUrl(params.url, params.govSlack).href;
  const totalTimeoutMs =
    params.totalTimeoutMs ?? resolveTimeoutMs("plugin.slack.media.download", 120_000, params.cfg);
  const timeoutAbortController = totalTimeoutMs ? new AbortController() : undefined;
  const abortSignals = [abortSignal, timeoutAbortController?.signal].filter(
    (signal): signal is AbortSignal => Boolean(signal),
  );
  const signal = abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0];
  const savePromise = saveRemoteMedia({
    url,
    fetchImpl: createSlackMediaFetch(params.govSlack, params.assertReadAuthority),
    beforeRequest: params.assertReadAuthority,
    assertCurrent: params.assertCurrent ?? abortSignal?.throwIfAborted.bind(abortSignal),
    requestInit: {
      headers: { Authorization: `Bearer ${params.token}` },
      ...(signal ? { signal } : {}),
    },
    ...(params.file
      ? {
          filePathHint: params.file.name,
          fallbackContentType: resolveSlackMediaMimetype(params.file),
        }
      : {}),
    maxBytes: params.maxBytes,
    ssrfPolicy: params.govSlack ? SLACK_GOV_MEDIA_SSRF_POLICY : SLACK_MEDIA_SSRF_POLICY,
    readIdleTimeoutMs:
      params.readIdleTimeoutMs ??
      resolveTimeoutMs("plugin.slack.media.read-idle", 60_000, params.cfg),
  });

  if (!totalTimeoutMs) {
    return await racePromiseWithAbortSignal(savePromise, abortSignal);
  }
  return await raceWithTimeout(
    savePromise,
    totalTimeoutMs,
    () => {
      timeoutAbortController?.abort();
      throw new Error(`slack media download timed out after ${totalTimeoutMs}ms`);
    },
    { ref: false, signal: abortSignal },
  );
}

function resolveSlackMediaMimetype(
  file: SlackFile,
  fetchedContentType?: string,
): string | undefined {
  const mime = fetchedContentType ?? file.mimetype;
  if (file.subtype === "slack_audio" && mime?.startsWith("video/")) {
    return mime.replace("video/", "audio/");
  }
  return mime;
}

function looksLikeHtmlBuffer(buffer: Buffer): boolean {
  const head = normalizeLowercaseStringOrEmpty(buffer.subarray(0, 512).toString("utf-8"));
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

async function looksLikeHtmlFile(filePath: string): Promise<boolean> {
  const handle = await fs.open(filePath, "r").catch(() => null);
  if (!handle) {
    return false;
  }
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    return looksLikeHtmlBuffer(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const MAX_SLACK_MEDIA_CONCURRENCY = 3;
const MAX_SLACK_FORWARDED_ATTACHMENTS = 8;
const SLACK_MEDIA_LIMIT_REASON = `omitted: ${MAX_SLACK_MEDIA_FILES}-file limit`;

async function downloadSlackMediaFile(
  params: SlackMediaDownloadParams & {
    file: SlackFile;
  },
): Promise<SlackMediaResult> {
  const assertReadAuthority = captureSlackMediaReadGuard(params);
  assertReadAuthority?.();
  const saved = await saveSlackMedia({ ...params, assertReadAuthority });

  const fileMime = normalizeOptionalLowercaseString(params.file.mimetype);
  const fileName = normalizeLowercaseStringOrEmpty(params.file.name);
  const isExpectedHtml =
    fileMime === "text/html" || fileName.endsWith(".html") || fileName.endsWith(".htm");
  if (!isExpectedHtml) {
    const detectedMime = normalizeOptionalLowercaseString(saved.contentType?.split(";")[0]);
    if (detectedMime === "text/html" || (await looksLikeHtmlFile(saved.path))) {
      await unlinkIfExists(saved.path);
      throw new Error("blocked: unexpected HTML content");
    }
  }

  const contentType = resolveSlackMediaMimetype(params.file, saved.contentType);
  const label = saved.fileName ?? params.file.name;
  return {
    path: saved.path,
    size: saved.size,
    ...(contentType ? { contentType } : {}),
    ...(label ? { fileName: label } : {}),
    placeholder: `[Slack file: ${formatSlackFileReference({ ...params.file, name: label })}]`,
  };
}

function resolveForwardedAttachmentImageUrl(
  attachment: SlackAttachment,
  govSlack: boolean,
): string | null {
  const rawUrl = attachment.image_url?.trim();
  if (!rawUrl) {
    return null;
  }
  try {
    return assertSlackFileUrl(rawUrl, govSlack).href;
  } catch {
    return null;
  }
}

function resolveOverLimitReason(error: unknown, overLimitReason: string | undefined) {
  return error instanceof MediaFetchError && error.code === "max_bytes"
    ? overLimitReason
    : undefined;
}

export async function resolveSlackMedia(params: {
  files?: SlackFile[];
  client?: SlackWebClient;
  isRefreshedFileAllowed?: (file: SlackFile) => boolean;
  token: string;
  maxBytes: number;
  overLimitReason?: string;
  cfg?: OpenClawConfig;
  readIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  preloadedMedia?: ReadonlyMap<SlackFile, SlackMediaResult>;
  unavailableFiles?: Map<SlackFile, string>;
  preparedMedia?: SlackMediaPreparation;
}): Promise<SlackMediaResult[] | null> {
  const assertCurrent = captureSlackMediaReadGuard(params);
  const govSlack = isGovSlackClient(params.client);
  const files = params.files ?? [];
  const limitedFiles =
    files.length > MAX_SLACK_MEDIA_FILES ? files.slice(0, MAX_SLACK_MEDIA_FILES) : files;
  for (const file of files.slice(MAX_SLACK_MEDIA_FILES)) {
    params.unavailableFiles?.set(file, SLACK_MEDIA_LIMIT_REASON);
  }
  const refreshFileUrl = async (file: SlackFile): Promise<string | null> => {
    const { client, isRefreshedFileAllowed } = params;
    if (!file.id || !client) {
      return null;
    }
    const assertRefreshCurrent = captureSlackMediaReadGuard(params);
    try {
      assertRefreshCurrent?.();
      const info = await racePromiseWithAbortSignal(
        client.files.info({ file: file.id }),
        params.abortSignal,
      );
      assertRefreshCurrent?.();
      const freshFile = info.file as SlackFile | undefined;
      if (freshFile && isRefreshedFileAllowed?.(freshFile) === false) {
        logVerbose(`slack: refreshed file metadata rejected for file id=${file.id}`);
        return null;
      }
      const freshUrl = freshFile?.url_private_download ?? freshFile?.url_private;
      if (freshUrl) {
        return freshUrl;
      }
      logVerbose(`slack: files.info returned no private URL for file id=${file.id}`);
      return null;
    } catch {
      assertRefreshCurrent?.();
      logVerbose(`slack: files.info failed for file id=${file.id}`);
      return null;
    }
  };

  const { results, hasError, firstError } = await runTasksWithConcurrency({
    tasks: limitedFiles.map((file) => async (): Promise<SlackMediaResult | null> => {
      assertCurrent?.();
      const key = normalizeOptionalString(file.id) ?? file;
      const preloaded = params.preloadedMedia?.get(file);
      if (preloaded) {
        params.preparedMedia?.set(key, { media: preloaded });
        return preloaded;
      }
      const prepared = params.preparedMedia?.get(key);
      if (prepared) {
        if (prepared.reason) {
          params.unavailableFiles?.set(file, prepared.reason);
        }
        return prepared.media;
      }
      const eventUrl = file.url_private_download ?? file.url_private;
      let url = eventUrl ?? (await refreshFileUrl(file));
      let reason = "no private download URL";
      for (let attempt = 0; url && attempt < 2; attempt += 1) {
        try {
          const media = await downloadSlackMediaFile({ ...params, file, url, govSlack });
          assertCurrent?.();
          params.preparedMedia?.set(key, { media });
          return media;
        } catch (error) {
          assertCurrent?.();
          const overLimit = resolveOverLimitReason(error, params.overLimitReason);
          if (overLimit) {
            reason = overLimit;
            break;
          }
          reason = redactToolPayloadText(formatErrorMessage(error))
            .replace(/\s+/g, " ")
            .slice(0, 200);
        }
        url = attempt === 0 && eventUrl ? await refreshFileUrl(file) : null;
      }
      assertCurrent?.();
      params.unavailableFiles?.set(file, reason);
      params.preparedMedia?.set(key, { media: null, reason });
      slackMediaLog.warn("slack: file unavailable", {
        fileId: file.id,
        reason: reason === "no private download URL" ? "missing-url" : "download-failed",
      });
      return null;
    }),
    limit: MAX_SLACK_MEDIA_CONCURRENCY,
    errorMode: "stop",
  });
  if (hasError) {
    throw toErrorObject(firstError, "Slack media read failed");
  }
  const resolved = results.filter((result): result is SlackMediaResult => result !== null);

  return resolved.length > 0 ? resolved : null;
}

export async function resolveSlackAttachmentContent(params: {
  files?: SlackFile[];
  attachments?: SlackAttachment[];
  client?: SlackWebClient;
  token: string;
  maxBytes: number;
  overLimitReason?: string;
  cfg?: OpenClawConfig;
  readIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  preloadedMedia?: ReadonlyMap<SlackFile, SlackMediaResult>;
  preparedMedia?: SlackMediaPreparation;
}): Promise<{
  textByAttachment: Map<SlackAttachment, string>;
  media: SlackMediaResult[];
  files?: (SlackFile & { reason: string })[];
  unavailableMediaForAttachments?: (attachments: readonly SlackAttachment[]) => {
    files: (SlackFile & { reason: string })[];
    unavailableMediaCount: number;
  };
  unavailableMediaCount: number;
} | null> {
  const forwardedAttachments = (params.attachments ?? [])
    .filter((attachment) => attachment.is_share === true)
    .slice(0, MAX_SLACK_FORWARDED_ATTACHMENTS);
  const candidates = [
    ...(params.files ?? []),
    ...forwardedAttachments.flatMap((attachment) => attachment.files ?? []),
  ];
  if (forwardedAttachments.length === 0 && candidates.length === 0) {
    return null;
  }

  const fileGroups = new Map<string, SlackFile[]>();
  const allFiles = candidates
    .filter((file) => {
      const fileId = normalizeOptionalString(file.id);
      if (!fileId) {
        return true;
      }
      const group = fileGroups.get(fileId);
      if (group) {
        group.push(file);
        return false;
      }
      fileGroups.set(fileId, [file]);
      return true;
    })
    .map((file, index) => {
      if (index >= MAX_SLACK_MEDIA_FILES) {
        return file;
      }
      const group = fileGroups.get(normalizeOptionalString(file.id) ?? "");
      const preloaded = group?.find((candidate) => params.preloadedMedia?.has(candidate));
      if (preloaded) {
        return preloaded;
      }
      if (!group || file.url_private_download || file.url_private) {
        return file;
      }
      const downloadable = group.find(
        (candidate) => candidate.url_private_download || candidate.url_private,
      );
      return downloadable ? Object.assign({}, file, downloadable) : file;
    });
  const pendingFiles = new Map<SlackFile | string, SlackFile>(
    allFiles
      .slice(0, MAX_SLACK_MEDIA_FILES)
      .map((file) => [normalizeOptionalString(file.id) ?? file, file]),
  );
  const unavailableFileReasons = new Map<SlackFile, string>();
  const resolveFiles = (files?: SlackFile[]) =>
    resolveSlackMedia({
      ...params,
      unavailableFiles: unavailableFileReasons,
      files: files?.flatMap((file) => {
        const key = normalizeOptionalString(file.id) ?? file;
        const selected = pendingFiles.get(key);
        pendingFiles.delete(key);
        return selected ? [selected] : [];
      }),
    });
  const textByAttachment = new Map<SlackAttachment, string>();
  const unavailableImages: SlackAttachment[] = [];
  const govSlack = isGovSlackClient(params.client);

  const { results, hasError, firstError } = await runTasksWithConcurrency({
    tasks: [
      () => resolveFiles(params.files),
      async () => {
        const attachmentMedia: SlackMediaResult[] = [];
        for (const att of forwardedAttachments) {
          const textBlocks: string[] = [];
          const text = att.text?.trim() || att.fallback?.trim();
          if (text) {
            textBlocks.push(formatSlackForwardedMessage(text, att.author_name));
          }

          const imageUrl = resolveForwardedAttachmentImageUrl(att, govSlack);
          if (imageUrl) {
            let prepared = params.preparedMedia?.get(att);
            if (!prepared) {
              try {
                const assertReadAuthority = captureSlackMediaReadGuard(params);
                const saved = await saveSlackMedia({
                  ...params,
                  url: imageUrl,
                  govSlack,
                  assertReadAuthority,
                });
                const label = saved.fileName ?? "forwarded image";
                prepared = {
                  media: {
                    path: saved.path,
                    size: saved.size,
                    contentType: saved.contentType,
                    ...(saved.fileName ? { fileName: saved.fileName } : {}),
                    placeholder: `[Forwarded image: ${label}]`,
                  },
                };
              } catch (error) {
                params.abortSignal?.throwIfAborted();
                const overLimit = resolveOverLimitReason(error, params.overLimitReason);
                prepared = { media: null, ...(overLimit ? { reason: overLimit } : {}) };
                slackMediaLog.warn("slack: forwarded image unavailable");
              }
              params.abortSignal?.throwIfAborted();
              params.preparedMedia?.set(att, prepared);
            }
            if (prepared.media) {
              attachmentMedia.push(prepared.media);
            } else {
              if (prepared.reason) {
                textBlocks.push(`[Forwarded image unavailable (${prepared.reason})]`);
              }
              unavailableImages.push(att);
            }
          }
          if (textBlocks.length) {
            textByAttachment.set(att, textBlocks.join("\n\n"));
          }
          attachmentMedia.push(...((await resolveFiles(att.files)) ?? []));
        }
        return attachmentMedia;
      },
    ],
    limit: 2,
    errorMode: "stop",
  });
  if (hasError) {
    throw toErrorObject(firstError, "Slack attachment read failed");
  }

  const allMedia = results.flatMap((media) => media ?? []);
  const unavailableFiles = allFiles.flatMap((file, index) => {
    if (index >= MAX_SLACK_MEDIA_FILES) {
      unavailableFileReasons.set(file, SLACK_MEDIA_LIMIT_REASON);
    }
    const reason = unavailableFileReasons.get(file);
    return reason ? [{ ...file, reason }] : [];
  });
  const unavailableMediaCount = unavailableImages.length + unavailableFiles.length;
  if (
    textByAttachment.size === 0 &&
    allMedia.length === 0 &&
    allFiles.length === 0 &&
    unavailableMediaCount === 0
  ) {
    return null;
  }
  return {
    textByAttachment,
    media: allMedia,
    unavailableMediaCount,
    ...(unavailableFiles.length > 0 ? { files: unavailableFiles } : {}),
    ...(unavailableMediaCount > 0
      ? {
          unavailableMediaForAttachments: (attachments: readonly SlackAttachment[]) => {
            const selected = new Set(attachments);
            const fileKeys = new Set(
              forwardedAttachments
                .filter((attachment) => selected.has(attachment))
                .flatMap((attachment) => attachment.files ?? [])
                .map((file) => normalizeOptionalString(file.id) ?? file),
            );
            const files = allFiles.flatMap((file) => {
              const reason = unavailableFileReasons.get(file);
              return reason && fileKeys.has(normalizeOptionalString(file.id) ?? file)
                ? [{ ...file, reason }]
                : [];
            });
            return {
              files,
              unavailableMediaCount:
                files.length +
                unavailableImages.filter((attachment) => selected.has(attachment)).length,
            };
          },
        }
      : {}),
  };
}
