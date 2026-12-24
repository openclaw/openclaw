import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  formatInboundMediaUnavailableText,
  toInboundMediaFactsWithMetadata,
} from "openclaw/plugin-sdk/channel-inbound";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import { MediaFetchError, unlinkIfExists, type FetchLike } from "openclaw/plugin-sdk/media-runtime";
import { resolveExpiresAtMsFromDurationMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createHostedOutboundMediaStore,
  resolveHostedOutboundMediaRequest,
  resolveOutboundMediaAccess,
  type HostedOutboundMediaChunkRecord,
  type HostedOutboundMediaMetaRecord,
  type HostedOutboundMediaStore,
  type OutboundMediaLoadOptions,
} from "openclaw/plugin-sdk/outbound-media";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { fetchWithRuntimeDispatcherOrMockedGlobal } from "openclaw/plugin-sdk/runtime-fetch";
import { safeEqualSecret, SsrFBlockedError } from "openclaw/plugin-sdk/security-runtime";
import { normalizeSignalWireSpaceHostname } from "./account-config.js";
import { assertSmsCredentialOwnerAvailable } from "./credential-availability.js";
import { getSmsRuntime } from "./runtime.js";
import { TWILIO_MMS_MAX_BYTES } from "./twilio.js";
import type { ResolvedSmsAccount, SmsInboundMessage } from "./types.js";

const TWILIO_API_HOSTNAME = "api.twilio.com";
const TWILIO_MMS_CDN_HOSTNAME = "mms.twiliocdn.com";
const TWILIO_MEDIA_PATH_RE =
  /^\/2010-04-01\/Accounts\/([^/]+)\/Messages\/([^/]+)\/Media\/(ME[0-9a-fA-F]{32})$/u;
const SMS_INBOUND_MEDIA_TOTAL_TIMEOUT_MS = 60_000;
const SMS_INBOUND_MEDIA_RESPONSE_HEADER_TIMEOUT_MS = 30_000;
const SMS_INBOUND_MEDIA_READ_IDLE_TIMEOUT_MS = 30_000;
const SMS_INBOUND_MEDIA_BATCH_TIMEOUT_MS = 4 * 60_000;
const SMS_INBOUND_MEDIA_RETRY = {
  attempts: 2,
  minDelayMs: 500,
  maxDelayMs: 2_000,
  jitter: 0.2,
} as const;
const TWILIO_MMS_IMAGE_MAX_BYTES = 5_000_000;
const TWILIO_MMS_OTHER_MAX_BYTES = 500_000;
const TWILIO_MMS_LARGE_MEDIA_TYPES = new Set(["image/gif", "image/jpeg", "image/jpg", "image/png"]);
const TWILIO_MMS_MEDIA_ONLY_TYPES = new Set(["application/vcard"]);
const TWILIO_MMS_EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "application/vcard": ".vcf",
  "audio/3gpp": ".3gp",
  "audio/3gpp2": ".3g2",
  "audio/ac3": ".ac3",
  "audio/amr": ".amr",
  "audio/amr-nb": ".amr",
  "audio/basic": ".au",
  "audio/l24": ".l24",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/vnd.rn-realaudio": ".ra",
  "audio/vnd.wave": ".wav",
  "audio/webm": ".webm",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/tiff": ".tiff",
  "text/calendar": ".ics",
  "text/csv": ".csv",
  "text/directory": ".vcf",
  "text/richtext": ".rtx",
  "text/rtf": ".rtf",
  "text/vcard": ".vcf",
  "text/x-vcard": ".vcf",
  "video/3gpp": ".3gp",
  "video/3gpp-tt": ".3gp",
  "video/3gpp2": ".3g2",
  "video/h261": ".h261",
  "video/h263": ".h263",
  "video/h263-1998": ".h263",
  "video/h263-2000": ".h263",
  "video/h264": ".h264",
  "video/h265": ".h265",
  "video/mp4": ".mp4",
  "video/mpeg": ".mpg",
  "video/mpeg4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};
const SMS_OUTBOUND_MEDIA_TTL_MS = 10 * 60_000;
const SIGNALWIRE_MMS_MAX_MESSAGE_BYTES = 500_000;
const SIGNALWIRE_MMS_MEDIA_TYPES = new Set(["image/gif", "image/jpeg", "image/png"]);
const SIGNALWIRE_INBOUND_MMS_MAX_BYTES = 5 * 1024 * 1024;
// iPhones send a caption as an extra text/plain part next to the photo.
const SIGNALWIRE_INBOUND_MMS_MEDIA_TYPES = new Set([...SIGNALWIRE_MMS_MEDIA_TYPES, "text/plain"]);
// Observed live: the Space media URL answers with one 302 to a signed object in this bucket.
const SIGNALWIRE_MEDIA_REDIRECT_HOSTNAME = "s3.us-east-2.amazonaws.com";
const UUID_PATTERN = String.raw`[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`;
const SIGNALWIRE_MEDIA_PATH_RE = new RegExp(
  `^/api/laml/2010-04-01/Accounts/(${UUID_PATTERN})/Messages/([^/]+)/Media/${UUID_PATTERN}$`,
  "iu",
);
const SIGNALWIRE_MEDIA_REDIRECT_PATH_RE = new RegExp(
  `^/files\\.signalwire\\.com/${UUID_PATTERN}/(${UUID_PATTERN})/message-media/${UUID_PATTERN}\\.[a-z\\d]{1,8}$`,
  "iu",
);
const SMS_OUTBOUND_MEDIA_ID_RE = /^[a-f0-9]{24}$/;
const SMS_OUTBOUND_MEDIA_TOKEN_PARAM_PREFIX = "__openclaw_mms_token";
const SMS_OUTBOUND_MEDIA_NAMESPACE = "hosted-outbound-media";
const SMS_OUTBOUND_MEDIA_CHUNKS_NAMESPACE = "hosted-outbound-media-chunks";
const SMS_OUTBOUND_MEDIA_MAX_ENTRIES = 64;
const SMS_OUTBOUND_MEDIA_CHUNK_ROWS_PER_ENTRY_BUDGET = 160;
const SMS_OUTBOUND_MEDIA_MAX_CHUNK_ROWS =
  SMS_OUTBOUND_MEDIA_MAX_ENTRIES * SMS_OUTBOUND_MEDIA_CHUNK_ROWS_PER_ENTRY_BUDGET;

const hostedSmsMediaStores = new Map<string, HostedOutboundMediaStore>();
let hostedSmsMediaRuntime: ReturnType<typeof getSmsRuntime> | undefined;

type PrepareHostedSmsMediaParams = {
  account: ResolvedSmsAccount;
  mediaUrl: string;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  captionByteLength?: number;
};

function normalizeBasePath(path: string): string {
  const trimmed = path.trim();
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  let end = withLeadingSlash.length;
  while (end > 0 && withLeadingSlash[end - 1] === "/") {
    end -= 1;
  }
  return withLeadingSlash.slice(0, end);
}

function normalizeExactPath(path: string): string {
  return normalizeBasePath(path) || "/";
}

function toHostedStoreRoutePath(path: string): string {
  const normalized = normalizeExactPath(path);
  return normalized === "/" ? normalized : `${normalized}/`;
}

export function resolveSmsHostedMediaRoute(params: {
  webhookPath: string;
  publicWebhookUrl: string;
}) {
  if (!params.publicWebhookUrl.trim()) {
    throw new Error("MMS send requires channels.sms.publicWebhookUrl.");
  }
  const publicWebhookUrl = new URL(params.publicWebhookUrl);
  if (publicWebhookUrl.protocol !== "https:" || !publicWebhookUrl.hostname) {
    throw new Error("MMS send requires an HTTPS publicWebhookUrl with a hostname.");
  }
  if (publicWebhookUrl.username || publicWebhookUrl.password) {
    throw new Error("MMS send requires a publicWebhookUrl without embedded HTTP authentication.");
  }
  return {
    localRoutePath: toHostedStoreRoutePath(params.webhookPath),
    publicBaseUrl: publicWebhookUrl.origin,
    publicRoutePath: normalizeExactPath(publicWebhookUrl.pathname),
    publicSearch: publicWebhookUrl.search,
  };
}

function createHostedSmsMediaStore(
  runtime: ReturnType<typeof getSmsRuntime>,
  accountId: string,
): HostedOutboundMediaStore {
  const accountScope = createHash("sha256").update(accountId).digest("hex").slice(0, 16);
  return createHostedOutboundMediaStore({
    metadataStore: runtime.state.openKeyedStore<HostedOutboundMediaMetaRecord>({
      namespace: `${SMS_OUTBOUND_MEDIA_NAMESPACE}-${accountScope}`,
      maxEntries: SMS_OUTBOUND_MEDIA_MAX_ENTRIES,
      overflowPolicy: "reject-new",
    }),
    chunkStore: runtime.state.openKeyedStore<HostedOutboundMediaChunkRecord>({
      namespace: `${SMS_OUTBOUND_MEDIA_CHUNKS_NAMESPACE}-${accountScope}`,
      maxEntries: SMS_OUTBOUND_MEDIA_MAX_CHUNK_ROWS,
      overflowPolicy: "reject-new",
    }),
    ttlMs: SMS_OUTBOUND_MEDIA_TTL_MS,
    maxEntries: SMS_OUTBOUND_MEDIA_MAX_ENTRIES,
    maxChunkRows: SMS_OUTBOUND_MEDIA_MAX_CHUNK_ROWS,
    overflowPolicy: "reject-new",
    resolveExpiresAtMs: (ttlMs) => resolveExpiresAtMsFromDurationMs(ttlMs),
  });
}

function getHostedSmsMediaStore(accountId: string): HostedOutboundMediaStore {
  const runtime = getSmsRuntime();
  if (hostedSmsMediaRuntime !== runtime) {
    hostedSmsMediaRuntime = runtime;
    hostedSmsMediaStores.clear();
  }
  const existing = hostedSmsMediaStores.get(accountId);
  if (existing) {
    return existing;
  }
  const created = createHostedSmsMediaStore(runtime, accountId);
  hostedSmsMediaStores.set(accountId, created);
  return created;
}

type HostedSmsMediaPolicy = {
  maxBytes: number;
  optimizeImages?: false;
  validate: (media: { buffer: Buffer; contentType?: string }) => void;
};

function normalizedMediaType(contentType: string | undefined): string | undefined {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() || undefined;
}

function twilioHostedMediaPolicy(captionByteLength: number): HostedSmsMediaPolicy {
  const aggregateMediaBudget = TWILIO_MMS_IMAGE_MAX_BYTES - captionByteLength - 1;
  if (aggregateMediaBudget < 1) {
    throw new Error("Twilio MMS caption leaves no room for an attachment below 5,000,000 bytes.");
  }
  return {
    maxBytes: aggregateMediaBudget,
    validate: (media) => {
      const contentType = normalizedMediaType(media.contentType);
      if (!contentType || !Object.hasOwn(TWILIO_MMS_EXTENSION_BY_TYPE, contentType)) {
        throw new Error(
          `Twilio MMS does not support media type ${contentType || "unknown content type"}.`,
        );
      }
      if (captionByteLength > 0 && TWILIO_MMS_MEDIA_ONLY_TYPES.has(contentType)) {
        throw new Error(`Twilio MMS media type ${contentType} must be sent without a caption.`);
      }
      const maxBytes = TWILIO_MMS_LARGE_MEDIA_TYPES.has(contentType)
        ? TWILIO_MMS_IMAGE_MAX_BYTES
        : TWILIO_MMS_OTHER_MAX_BYTES;
      if (media.buffer.byteLength > maxBytes) {
        throw new Error(
          `Twilio MMS media exceeds the ${maxBytes.toLocaleString("en-US")} byte limit for ${contentType}.`,
        );
      }
      if (media.buffer.byteLength + captionByteLength >= TWILIO_MMS_IMAGE_MAX_BYTES) {
        throw new Error("Twilio MMS attachment and caption must total less than 5,000,000 bytes.");
      }
    },
  };
}

function signalWireHostedMediaPolicy(captionByteLength: number): HostedSmsMediaPolicy {
  const mediaBudget = SIGNALWIRE_MMS_MAX_MESSAGE_BYTES - captionByteLength;
  if (mediaBudget < 1) {
    throw new Error(
      "SignalWire MMS caption leaves no room for an attachment within 500,000 bytes.",
    );
  }
  return {
    maxBytes: mediaBudget,
    // SignalWire attachments are sent as-is; re-encoding would change what the agent chose to send.
    optimizeImages: false,
    validate: (media) => {
      const contentType = normalizedMediaType(media.contentType);
      if (!contentType || !SIGNALWIRE_MMS_MEDIA_TYPES.has(contentType)) {
        throw new Error(
          `SignalWire MMS supports JPEG, PNG, and GIF images only, not ${contentType || "unknown content type"}.`,
        );
      }
      if (media.buffer.byteLength + captionByteLength > SIGNALWIRE_MMS_MAX_MESSAGE_BYTES) {
        throw new Error("SignalWire MMS attachment and caption must total 500,000 bytes or less.");
      }
    },
  };
}

export async function prepareHostedSmsMedia(params: PrepareHostedSmsMediaParams) {
  const route = resolveSmsHostedMediaRoute({
    webhookPath: params.account.webhookPath,
    publicWebhookUrl: params.account.publicWebhookUrl,
  });
  const store = getHostedSmsMediaStore(params.account.accountId);
  const captionByteLength = params.captionByteLength ?? 0;
  const policy =
    params.account.provider === "signalwire"
      ? signalWireHostedMediaPolicy(captionByteLength)
      : twilioHostedMediaPolicy(captionByteLength);
  const stagedUrl = new URL(
    await store.prepareUrl({
      mediaUrl: params.mediaUrl,
      routePath: route.localRoutePath,
      publicBaseUrl: route.publicBaseUrl,
      maxBytes: Math.min(params.account.mediaMaxBytes ?? policy.maxBytes, policy.maxBytes),
      mediaAccess: resolveOutboundMediaAccess(params),
      ...(policy.optimizeImages === false ? { optimizeImages: false } : {}),
      validateBeforePersist: policy.validate,
    }),
  );
  const id = stagedUrl.pathname.split("/").at(-1) ?? "";
  const token = stagedUrl.searchParams.get("token");
  if (!SMS_OUTBOUND_MEDIA_ID_RE.test(id) || !token) {
    throw new Error("Hosted MMS media URL could not be prepared.");
  }
  const cleanup = () => store.delete(id);

  const tokenParam = `${SMS_OUTBOUND_MEDIA_TOKEN_PARAM_PREFIX}_${id}`;
  const querySeparator = route.publicSearch ? "&" : "?";
  return {
    url: `${route.publicBaseUrl}${route.publicRoutePath}${route.publicSearch}${querySeparator}${tokenParam}=${encodeURIComponent(token)}`,
    cleanup,
  };
}

function requireTwilioMediaUrl(
  rawUrl: string,
  identity: { accountSid: string; messageSid: string },
): string {
  const url = new URL(rawUrl);
  if (
    url.protocol !== "https:" ||
    url.hostname !== TWILIO_API_HOSTNAME ||
    url.port ||
    url.username ||
    url.password
  ) {
    throw new Error("Twilio MMS media URL must use https://api.twilio.com.");
  }
  const match = TWILIO_MEDIA_PATH_RE.exec(url.pathname);
  if (!match || match[1] !== identity.accountSid || match[2] !== identity.messageSid) {
    throw new Error("Twilio MMS media URL does not match the inbound message.");
  }
  return url.toString();
}

function isPlainHttpsUrl(url: URL, hostname: string): boolean {
  return (
    url.protocol === "https:" &&
    url.hostname === hostname &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

function requireSignalWireMediaUrl(
  rawUrl: string,
  identity: { spaceHostname: string; projectId: string; messageSid: string },
): string {
  const url = new URL(rawUrl);
  if (!isPlainHttpsUrl(url, identity.spaceHostname) || url.search) {
    throw new Error("SignalWire MMS media URL must use the configured Space.");
  }
  const match = SIGNALWIRE_MEDIA_PATH_RE.exec(url.pathname);
  if (
    !match ||
    match[1]?.toLowerCase() !== identity.projectId.toLowerCase() ||
    match[2] !== identity.messageSid
  ) {
    throw new Error("SignalWire MMS media URL does not match the inbound message.");
  }
  return url.toString();
}

function isSignalWireMediaRedirectUrl(url: URL, projectId: string): boolean {
  const match = SIGNALWIRE_MEDIA_REDIRECT_PATH_RE.exec(url.pathname);
  return (
    isPlainHttpsUrl(url, SIGNALWIRE_MEDIA_REDIRECT_HOSTNAME) &&
    match?.[1]?.toLowerCase() === projectId.toLowerCase() &&
    url.searchParams.has("X-Amz-Signature")
  );
}

function fetchInputUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

// The SSRF guard can allow hosts only, so this checks each hop's full path before connecting.
function createSignalWireMediaFetch(mediaUrl: string, projectId: string): FetchLike {
  return async (input, init) => {
    const url = new URL(fetchInputUrl(input));
    if (url.href !== mediaUrl && !isSignalWireMediaRedirectUrl(url, projectId)) {
      throw new SsrFBlockedError("SignalWire MMS media redirect target is not allowed.");
    }
    return await fetchWithRuntimeDispatcherOrMockedGlobal(url.href, {
      ...init,
      redirect: "manual",
    });
  };
}

function inboundMediaUnavailableBody(
  provider: ResolvedSmsAccount["provider"],
  body: string,
  count: number,
): string {
  const providerName = provider === "signalwire" ? "SignalWire" : "Twilio";
  return formatInboundMediaUnavailableText({
    body,
    notice: `[${count} ${providerName} MMS attachment${count === 1 ? "" : "s"} unavailable]`,
  });
}

function inboundMediaFileName(contentType: string | undefined, index: number): string {
  return `mms-${index + 1}${extensionForMime(contentType) ?? ".bin"}`;
}

function createInboundMediaCleanup(paths: string[]): () => Promise<void> {
  let cleanup: Promise<void> | undefined;
  return async () => {
    cleanup ??= Promise.all(paths.map(async (filePath) => await unlinkIfExists(filePath))).then(
      () => undefined,
    );
    await cleanup;
  };
}

function nestedSmsMediaErrorCandidates(candidate: Record<string, unknown>): unknown[] {
  const nested = [
    candidate.cause,
    candidate.reason,
    candidate.original,
    candidate.error,
    candidate.data,
  ];
  if (Array.isArray(candidate.errors)) {
    nested.push(...candidate.errors);
  }
  return nested;
}

function isRetryableSmsInboundMediaError(error: unknown): error is MediaFetchError {
  if (!(error instanceof MediaFetchError)) {
    return false;
  }
  if (error.code === "http_error") {
    return (
      error.status === 408 ||
      error.status === 429 ||
      (typeof error.status === "number" && error.status >= 500)
    );
  }
  if (error.code !== "fetch_failed") {
    return false;
  }
  const candidates = collectErrorGraphCandidates(error.cause, nestedSmsMediaErrorCandidates);
  if (candidates.some((candidate) => candidate instanceof SsrFBlockedError)) {
    return false;
  }
  return isTransientNetworkError(error.cause);
}

type SmsInboundMediaRuntime = { media: Pick<PluginRuntime["channel"]["media"], "saveRemoteMedia"> };
type SmsInboundMediaRequest = Omit<
  Parameters<SmsInboundMediaRuntime["media"]["saveRemoteMedia"]>[0],
  "filePathHint" | "fallbackContentType" | "maxBytes"
>;

function resolveInboundMediaSource(
  account: ResolvedSmsAccount,
  msg: SmsInboundMessage,
):
  | { maxBytes: number; prepare: (url: string, signal: AbortSignal) => SmsInboundMediaRequest }
  | string {
  if (account.provider === "twilio") {
    const callbackAccountSid = msg.accountSid;
    if (!callbackAccountSid || callbackAccountSid !== account.accountSid) {
      return "webhook account mismatch";
    }
    return {
      maxBytes: TWILIO_MMS_MAX_BYTES,
      prepare: (url, signal) => ({
        url: requireTwilioMediaUrl(url, {
          accountSid: callbackAccountSid,
          messageSid: msg.messageSid,
        }),
        requestInit: {
          headers: {
            authorization: `Basic ${Buffer.from(
              `${account.accountSid}:${account.authToken}`,
            ).toString("base64")}`,
          },
          signal,
        },
        ssrfPolicy: { hostnameAllowlist: [TWILIO_API_HOSTNAME, TWILIO_MMS_CDN_HOSTNAME] },
      }),
    };
  }
  const spaceHostname = normalizeSignalWireSpaceHostname(account.signalwireSpaceUrl);
  if (!spaceHostname) {
    return "SignalWire Space hostname isn't configured";
  }
  if (msg.accountSid?.toLowerCase() !== account.accountSid.toLowerCase()) {
    return "webhook project mismatch";
  }
  return {
    maxBytes: SIGNALWIRE_INBOUND_MMS_MAX_BYTES,
    prepare: (rawUrl, signal) => {
      const url = requireSignalWireMediaUrl(rawUrl, {
        spaceHostname,
        projectId: account.accountSid,
        messageSid: msg.messageSid,
      });
      // SignalWire media URLs are public bearer URLs; they must never carry API credentials.
      return {
        url,
        fetchImpl: createSignalWireMediaFetch(url, account.accountSid),
        requestInit: { signal },
        maxRedirects: 1,
        ssrfPolicy: { hostnameAllowlist: [spaceHostname, SIGNALWIRE_MEDIA_REDIRECT_HOSTNAME] },
      };
    },
  };
}

function isSupportedInboundMediaType(
  provider: ResolvedSmsAccount["provider"],
  contentType: string | undefined,
): boolean {
  if (provider !== "signalwire") {
    return true;
  }
  const normalized = normalizedMediaType(contentType);
  return Boolean(normalized && SIGNALWIRE_INBOUND_MMS_MEDIA_TYPES.has(normalized));
}

export async function materializeSmsInboundMedia(params: {
  account: ResolvedSmsAccount;
  msg: SmsInboundMessage;
  mediaRuntime: SmsInboundMediaRuntime;
  abortSignal?: AbortSignal;
  log?: { warn?: (message: string) => void };
}) {
  const savedPaths: string[] = [];
  const cleanup = createInboundMediaCleanup(savedPaths);
  const { provider } = params.account;
  const providerName = provider === "signalwire" ? "SignalWire" : "Twilio";
  const declaredUnavailableCount = params.msg.unavailableMediaCount ?? 0;
  const withoutMedia = (count: number) => ({
    body:
      count > 0 ? inboundMediaUnavailableBody(provider, params.msg.body, count) : params.msg.body,
    media: [],
    cleanup,
  });
  if (params.msg.media.length === 0) {
    return withoutMedia(declaredUnavailableCount);
  }
  const source = resolveInboundMediaSource(params.account, params.msg);
  if (typeof source === "string") {
    params.log?.warn?.(
      `Refused ${providerName} MMS attachments for ${params.msg.messageSid}: ${source}`,
    );
    return withoutMedia(declaredUnavailableCount + params.msg.media.length);
  }
  let remainingBytes = source.maxBytes;
  let unavailableCount = declaredUnavailableCount;
  const batchTimeoutSignal = AbortSignal.timeout(SMS_INBOUND_MEDIA_BATCH_TIMEOUT_MS);
  const credentialAbortController = new AbortController();
  const abortSignal = AbortSignal.any([
    credentialAbortController.signal,
    batchTimeoutSignal,
    ...(params.abortSignal ? [params.abortSignal] : []),
  ]);
  const savedMedia: Array<{ path: string; contentType?: string; messageId: string }> = [];
  try {
    for (const [index, media] of params.msg.media.entries()) {
      abortSignal.throwIfAborted();
      if (remainingBytes <= 0 || !isSupportedInboundMediaType(provider, media.contentType)) {
        unavailableCount += 1;
        continue;
      }
      try {
        const saved = await params.mediaRuntime.media.saveRemoteMedia({
          ...source.prepare(media.url, abortSignal),
          beforeRequest: () => {
            try {
              assertSmsCredentialOwnerAvailable(params.account);
            } catch (error) {
              credentialAbortController.abort(error);
              throw error;
            }
          },
          filePathHint: inboundMediaFileName(media.contentType, index),
          fallbackContentType: media.contentType,
          maxBytes: Math.min(params.account.mediaMaxBytes ?? remainingBytes, remainingBytes),
          timeoutMs: SMS_INBOUND_MEDIA_TOTAL_TIMEOUT_MS,
          responseHeaderTimeoutMs: SMS_INBOUND_MEDIA_RESPONSE_HEADER_TIMEOUT_MS,
          readIdleTimeoutMs: SMS_INBOUND_MEDIA_READ_IDLE_TIMEOUT_MS,
          retry: SMS_INBOUND_MEDIA_RETRY,
        });
        remainingBytes -= saved.size;
        savedPaths.push(saved.path);
        const contentType = saved.contentType ?? media.contentType;
        if (!isSupportedInboundMediaType(provider, contentType)) {
          unavailableCount += 1;
          await unlinkIfExists(saved.path);
          params.log?.warn?.(
            `Discarded ${providerName} MMS attachment ${index + 1} for ${params.msg.messageSid}: unsupported content`,
          );
          continue;
        }
        savedMedia.push({ path: saved.path, contentType, messageId: params.msg.messageSid });
      } catch (error) {
        abortSignal.throwIfAborted();
        if (isRetryableSmsInboundMediaError(error)) {
          // SignalWire redirect URLs carry signed query tokens, so keep them out of retry logs.
          throw provider === "signalwire"
            ? new MediaFetchError(
                error.code,
                `SignalWire MMS attachment ${index + 1} download failed temporarily.`,
                { status: error.status },
              )
            : error;
        }
        unavailableCount += 1;
        params.log?.warn?.(
          `Failed to download ${providerName} MMS attachment ${index + 1} for ${params.msg.messageSid}`,
        );
      }
    }

    const body =
      unavailableCount > 0
        ? inboundMediaUnavailableBody(provider, params.msg.body, unavailableCount)
        : params.msg.body;
    return {
      body,
      media: await toInboundMediaFactsWithMetadata(savedMedia),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function hostedSmsMediaFileName(id: string, contentType: string | undefined): string | undefined {
  const normalizedContentType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  const extension =
    normalizedContentType && Object.hasOwn(TWILIO_MMS_EXTENSION_BY_TYPE, normalizedContentType)
      ? TWILIO_MMS_EXTENSION_BY_TYPE[normalizedContentType]
      : undefined;
  return extension ? `mms-${id.slice(0, 10)}${extension}` : undefined;
}

export async function tryHandleHostedSmsMediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
  accountId = "default",
): Promise<boolean> {
  const candidate = resolveHostedOutboundMediaRequest(
    req,
    res,
    SMS_OUTBOUND_MEDIA_TOKEN_PARAM_PREFIX,
  );
  if (typeof candidate === "boolean") {
    return candidate;
  }
  const { url, method } = candidate;
  const routePath = toHostedStoreRoutePath(url.pathname);
  const store = getHostedSmsMediaStore(accountId);
  const metadata = await store.readMetadata(candidate.id);
  if (!metadata || metadata.routePath !== routePath) {
    res.statusCode = 404;
    res.end("Not Found");
    return true;
  }
  if (!safeEqualSecret(candidate.token, metadata.token)) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return true;
  }

  let servedMetadata = metadata;
  let body: Buffer | undefined;
  if (method === "GET") {
    const entry = await store.read(candidate.id);
    if (
      !entry ||
      entry.metadata.routePath !== routePath ||
      !safeEqualSecret(candidate.token, entry.metadata.token)
    ) {
      res.statusCode = 404;
      res.end("Not Found");
      return true;
    }
    servedMetadata = entry.metadata;
    body = entry.buffer;
  }

  const contentType = servedMetadata.contentType ?? "application/octet-stream";
  const fileName = hostedSmsMediaFileName(candidate.id, contentType);
  if (!fileName) {
    res.statusCode = 415;
    res.end("Unsupported Media Type");
    return true;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", String(servedMetadata.byteLength));
  res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(body);
  return true;
}
