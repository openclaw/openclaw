import type { MessageMetadata } from "@slack/types";
import type { Block, ChatPostMessageResponse, KnownBlock, WebClient } from "@slack/web-api";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import {
  extractErrorCode,
  PlatformMessageNotDispatchedError,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { logVerbose, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalObjectRecord,
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { formatSlackError, getSlackWebApiErrorData } from "./errors.js";
import { buildSlackLiteralText } from "./literal-text.js";
import {
  buildSlackMessageIdentityPayload,
  hasSlackMessageIdentity,
  type SlackPostMessageIdentity,
} from "./post-message-identity.js";
import type {
  SlackBasePostMessagePayload,
  SlackPostMessagePayload,
  SlackUnfurlOptions,
} from "./post-message-payload.js";

const SLACK_COMMERCIAL_API_HOSTNAME = "slack.com";
const SLACK_COMMERCIAL_UPLOAD_HOSTNAME = "files.slack.com";
const SLACK_GOV_API_HOSTNAME = "slack-gov.com";
const SLACK_GOV_UPLOAD_HOSTNAME = "files.slack-gov.com";
const SLACK_COMMERCIAL_UPLOAD_SSRF_POLICY = {
  hostnameAllowlist: [SLACK_COMMERCIAL_UPLOAD_HOSTNAME],
  allowRfc2544BenchmarkRange: true,
} satisfies SsrFPolicy;
const SLACK_GOV_UPLOAD_SSRF_POLICY = {
  hostnameAllowlist: [SLACK_GOV_UPLOAD_HOSTNAME],
  allowRfc2544BenchmarkRange: true,
} satisfies SsrFPolicy;
const SLACK_UPLOAD_POST_TIMEOUT_MS = 120_000;
const SLACK_DNS_RETRY_CODES = new Set(["EAI_AGAIN", "ENOTFOUND", "UND_ERR_DNS_RESOLVE_FAILED"]);
const SLACK_DNS_RETRY_ATTEMPTS = 2;
const SLACK_DNS_RETRY_BASE_DELAY_MS = 250;

export function rethrowSlackPermanentOutboundApiRejection(err: unknown): never {
  const rawData =
    isRecord(err) && err.code === "slack_webapi_platform_error" ? err.data : undefined;
  const data = isRecord(rawData) ? rawData : undefined;
  const code = data?.error;
  if (data?.ok === false && (code === "messages_tab_disabled" || code === "account_inactive")) {
    throw new PlatformMessageNotDispatchedError(`Slack outbound delivery rejected: ${code}`, {
      cause: err,
      retryable: false,
    });
  }
  throw err;
}

function hasSlackDnsRequestSignal(err: unknown): boolean {
  let current = asOptionalObjectRecord(err);
  const seen = new Set<unknown>();
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (seen.has(current)) {
      return false;
    }
    seen.add(current);
    const rawCode = current.code;
    const code = typeof rawCode === "string" ? rawCode.toUpperCase() : undefined;
    if (code && SLACK_DNS_RETRY_CODES.has(code)) {
      return true;
    }
    const message = current instanceof Error ? current.message : "";
    if (/\b(EAI_AGAIN|ENOTFOUND|UND_ERR_DNS_RESOLVE_FAILED)\b/i.test(message)) {
      return true;
    }
    current = asOptionalObjectRecord(current.original ?? current.cause);
  }
  return false;
}

function resolveSlackUploadTimeoutLogUrl(url: string): string | undefined {
  return URL.parse(url)?.origin;
}

function buildSlackUploadFailureCause(error: unknown): Error {
  const httpStatus =
    error instanceof Error
      ? /^Failed to upload file: HTTP (\d{3})$/u.exec(error.message)?.[1]
      : undefined;
  const cause = new Error(
    httpStatus
      ? `Slack external upload returned HTTP ${httpStatus}`
      : "Slack external upload transfer failed",
  );
  cause.name = readErrorName(error) || cause.name;
  const code = extractErrorCode(error) ?? (httpStatus ? `HTTP_${httpStatus}` : undefined);
  if (code) {
    (cause as NodeJS.ErrnoException).code = code;
  }
  return cause;
}

function parseSlackUploadHttpUrl(value: string, label: string): URL {
  const parsed = URL.parse(value);
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return parsed;
  }
  throw new Error(`${label} must use a valid HTTP or HTTPS URL`);
}

function normalizeSlackHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, "");
}

function resolveSlackUploadPolicy(url: URL, source: "api" | "upload"): SsrFPolicy | undefined {
  if (url.protocol !== "https:" || (source === "api" && url.port)) {
    return undefined;
  }
  const hostname = normalizeSlackHostname(url.hostname);
  const [commercial, government] =
    source === "api"
      ? [SLACK_COMMERCIAL_API_HOSTNAME, SLACK_GOV_API_HOSTNAME]
      : [SLACK_COMMERCIAL_UPLOAD_HOSTNAME, SLACK_GOV_UPLOAD_HOSTNAME];
  if (hostname === commercial) {
    return SLACK_COMMERCIAL_UPLOAD_SSRF_POLICY;
  }
  if (hostname === government) {
    return SLACK_GOV_UPLOAD_SSRF_POLICY;
  }
  return undefined;
}

function normalizeSlackOrigin(url: URL): string {
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${normalizeSlackHostname(url.hostname)}${port}`;
}

function resolveSlackUploadTransportPolicy(params: { uploadUrl: string; slackApiUrl?: string }): {
  requireHttps: boolean;
  policy: SsrFPolicy;
} {
  if (!params.slackApiUrl) {
    return { requireHttps: true, policy: SLACK_COMMERCIAL_UPLOAD_SSRF_POLICY };
  }
  const apiUrl = parseSlackUploadHttpUrl(params.slackApiUrl, "Configured Slack API URL");
  const officialApiPolicy = resolveSlackUploadPolicy(apiUrl, "api");
  if (officialApiPolicy) {
    return { requireHttps: true, policy: officialApiPolicy };
  }
  const uploadUrl = parseSlackUploadHttpUrl(params.uploadUrl, "Slack external upload URL");
  const slackOwnedUploadPolicy = resolveSlackUploadPolicy(uploadUrl, "upload");
  if (slackOwnedUploadPolicy) {
    return { requireHttps: true, policy: slackOwnedUploadPolicy };
  }
  if (normalizeSlackOrigin(uploadUrl) !== normalizeSlackOrigin(apiUrl)) {
    throw new Error("Slack external upload URL must match the configured Slack API origin");
  }
  return {
    requireHttps: apiUrl.protocol === "https:",
    policy: {
      hostnameAllowlist: [uploadUrl.hostname],
      allowedOrigins: [uploadUrl.origin],
      allowRfc2544BenchmarkRange: true,
    },
  };
}

export async function withSlackDnsRequestRetry<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  return await retryAsync(fn, {
    attempts: SLACK_DNS_RETRY_ATTEMPTS + 1,
    minDelayMs: 0,
    shouldRetry: hasSlackDnsRequestSignal,
    delayMs: ({ attempt }) => SLACK_DNS_RETRY_BASE_DELAY_MS * Math.max(1, attempt),
    onRetry: ({ attempt }) => {
      logVerbose(
        `slack send: retrying ${operation} after transient DNS request error (${attempt}/${SLACK_DNS_RETRY_ATTEMPTS})`,
      );
    },
    sleep: (delayMs) => sleepWithAbort(delayMs),
  });
}

export function requireSlackPostMessageTimestamp(
  response: Partial<Pick<ChatPostMessageResponse, "error" | "ok" | "ts">>,
): string {
  if (response.ok === false) {
    throw new Error(
      `Slack chat.postMessage failed: ${formatSlackError(response.error, "unknown error")}`,
    );
  }
  const timestamp = response.ts?.trim();
  if (!timestamp) {
    throw new Error("Slack chat.postMessage returned no message timestamp");
  }
  return timestamp;
}

function classifySlackCustomIdentityError(err: unknown): "scope" | "argument" | undefined {
  const data = getSlackWebApiErrorData(err);
  const code = normalizeLowercaseStringOrEmpty(data?.error);
  if (code === "invalid_arguments" || code === "invalid_arg_name") {
    return "argument";
  }
  if (code !== "missing_scope") {
    return undefined;
  }
  const needed = normalizeLowercaseStringOrEmpty(data?.needed);
  if (needed.includes("chat:write.customize")) {
    return "scope";
  }
  const scopes = [
    ...normalizeTrimmedStringList(data?.response_metadata?.scopes),
    ...normalizeTrimmedStringList(data?.response_metadata?.acceptedScopes),
  ].map((scope) => normalizeLowercaseStringOrEmpty(scope));
  return scopes.includes("chat:write.customize") ? "scope" : undefined;
}

export function slackComparisonText(accepted: string, rendered: string, sourceMarkdown?: string) {
  return accepted === rendered ? (sourceMarkdown ?? accepted) : accepted;
}

export async function postSlackMessageBestEffort(params: {
  client: WebClient;
  channelId: string;
  text: string;
  threadTs?: string;
  replyBroadcast?: boolean;
  sourceMarkdown?: string;
  identity?: SlackPostMessageIdentity;
  blocks?: (Block | KnownBlock)[];
  metadata?: MessageMetadata;
  mrkdwn?: boolean;
  literalText?: boolean;
  unfurl?: SlackUnfurlOptions;
}) {
  const threadPayload =
    params.replyBroadcast && params.threadTs
      ? { thread_ts: params.threadTs, reply_broadcast: true as const }
      : params.threadTs
        ? { thread_ts: params.threadTs }
        : {};
  const basePayload: SlackBasePostMessagePayload = {
    channel: params.channelId,
    text: params.text,
    ...(params.blocks?.length ? { blocks: params.blocks } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
    ...(params.mrkdwn !== undefined ? { mrkdwn: params.mrkdwn } : {}),
    ...threadPayload,
    unfurl_links: params.unfurl?.unfurlLinks ?? false,
    ...(params.unfurl?.unfurlMedia !== undefined
      ? { unfurl_media: params.unfurl.unfurlMedia }
      : {}),
    ...(params.literalText ? buildSlackLiteralText(params.text) : {}),
  };
  const postChatMessage = params.client.chat.postMessage.bind(params.client.chat);
  const post = async (payload: SlackPostMessagePayload, identity?: SlackPostMessageIdentity) => ({
    response: await withSlackDnsRequestRetry("chat.postMessage", () =>
      postChatMessage(payload),
    ).catch(rethrowSlackPermanentOutboundApiRejection),
    identity,
  });
  const identity = params.identity;
  const posted = await (async () => {
    try {
      if (!identity) {
        return await post(basePayload);
      }
      return await post(
        { ...basePayload, ...buildSlackMessageIdentityPayload(identity) },
        identity,
      );
    } catch (err) {
      if (!identity || !hasSlackMessageIdentity(identity)) {
        throw err;
      }
      const rejection = classifySlackCustomIdentityError(err);
      if (!rejection) {
        throw err;
      }
      if (
        rejection === "argument" &&
        identity.username &&
        (identity.iconUrl || identity.iconEmoji)
      ) {
        logVerbose("slack send: custom icon rejected, retrying with username only");
        try {
          return await post(
            { ...basePayload, username: identity.username },
            { username: identity.username },
          );
        } catch (retryError) {
          if (!classifySlackCustomIdentityError(retryError)) {
            throw retryError;
          }
        }
      }
      logVerbose("slack send: custom identity rejected, retrying without custom identity");
      return post(basePayload);
    }
  })();
  const timestamp = requireSlackPostMessageTimestamp(posted.response);
  const acceptedText = posted.response.message?.text ?? basePayload.text;
  return {
    ...posted,
    comparisonText: slackComparisonText(
      acceptedText,
      basePayload.text,
      params.replyBroadcast ? params.sourceMarkdown : undefined,
    ),
    response: { ...posted.response, ts: timestamp },
  };
}

export async function uploadSlackFile(params: {
  client: WebClient;
  completionClient?: WebClient;
  channelId: string;
  mediaUrl: string;
  mediaAccess?: OutboundMediaAccess;
  uploadFileName?: string;
  uploadTitle?: string;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  optimizeImages?: boolean;
  caption?: string;
  threadTs?: string;
  maxBytes?: number;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
  auditContext?: string;
}): Promise<string> {
  const { buffer, contentType, fileName } = await loadOutboundMediaFromUrl(params.mediaUrl, {
    maxBytes: params.maxBytes,
    mediaAccess: params.mediaAccess,
    mediaLocalRoots: params.mediaLocalRoots,
    mediaReadFile: params.mediaReadFile,
    ...(params.optimizeImages !== undefined ? { optimizeImages: params.optimizeImages } : {}),
  }).catch((error: unknown) => {
    const code = extractErrorCode(error);
    if (code === "too-large" || code === "max_bytes") {
      throw new PlatformMessageNotDispatchedError("Slack media exceeds the upload size limit", {
        cause: error,
        retryable: false,
      });
    }
    throw error;
  });
  const uploadFileName =
    params.uploadFileName ?? fileName ?? `upload${extensionForMime(contentType) ?? ""}`;
  const uploadTitle = params.uploadTitle ?? uploadFileName;
  const uploadUrlResp = await withSlackDnsRequestRetry("files.getUploadURLExternal", () =>
    params.client.files.getUploadURLExternal({
      filename: uploadFileName,
      length: buffer.length,
    }),
  ).catch(rethrowSlackPermanentOutboundApiRejection);
  if (!uploadUrlResp.ok || !uploadUrlResp.upload_url || !uploadUrlResp.file_id) {
    throw new Error(`Failed to get upload URL: ${uploadUrlResp.error ?? "unknown error"}`);
  }
  const uploadFileId = uploadUrlResp.file_id;
  const uploadTransport = resolveSlackUploadTransportPolicy({
    uploadUrl: uploadUrlResp.upload_url,
    slackApiUrl: params.client.slackApiUrl,
  });
  const { signal: uploadTimeoutSignal, cleanup: cleanupUploadTimeout } = buildTimeoutAbortSignal({
    timeoutMs: SLACK_UPLOAD_POST_TIMEOUT_MS,
    operation: "slack-upload-file",
    url: resolveSlackUploadTimeoutLogUrl(uploadUrlResp.upload_url),
  });
  try {
    const { response: uploadResp, release } = await fetchWithSsrFGuard(
      withTrustedEnvProxyGuardedFetchMode({
        url: uploadUrlResp.upload_url,
        init: {
          method: "POST",
          ...(contentType ? { headers: { "Content-Type": contentType } } : {}),
          body: new Blob([bufferToBlobPart(buffer)]),
        },
        timeoutMs: SLACK_UPLOAD_POST_TIMEOUT_MS,
        signal: uploadTimeoutSignal,
        beforeRequest: params.assertDirectAdapterHandoff,
        requireHttps: uploadTransport.requireHttps,
        policy: uploadTransport.policy,
        capture: false,
        auditContext: params.auditContext ?? "slack-upload-file",
      }),
    );
    try {
      if (uploadResp.status !== 200) {
        throw new Error(`Failed to upload file: HTTP ${uploadResp.status}`);
      }
    } finally {
      await uploadResp.body?.cancel().catch(() => undefined);
      await release();
    }
  } catch (error) {
    const outcome = uploadTimeoutSignal?.aborted ? "timed out" : "failed";
    throw new PlatformMessageNotDispatchedError(
      `Slack external upload ${outcome} before completion dispatch`,
      { cause: buildSlackUploadFailureCause(error) },
    );
  } finally {
    cleanupUploadTimeout();
  }

  await params.onPlatformSendDispatch?.();
  const completionClient = params.completionClient ?? params.client;
  const completeResp = await withSlackDnsRequestRetry("files.completeUploadExternal", () =>
    completionClient.files.completeUploadExternal({
      files: [{ id: uploadFileId, title: uploadTitle }],
      channel_id: params.channelId,
      ...(params.caption ? { initial_comment: params.caption } : {}),
      ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
    }),
  );
  if (!completeResp.ok) {
    throw new Error(`Failed to complete upload: ${completeResp.error ?? "unknown error"}`);
  }
  return uploadFileId;
}
