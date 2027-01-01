import { basenameFromMediaSource } from "@openclaw/fs-safe/advanced";
import { canonicalizeBase64, estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { extensionForMime } from "@openclaw/media-core/mime";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { assertMediaNotDataUrl, resolveSandboxedMediaSource } from "../../agents/sandbox-paths.js";
import { readStringArrayParam, readToolStringParam } from "../../agents/tools/common.js";
import type { AgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { extractExecDirective } from "../../auto-reply/reply/exec/directive.js";
import { resolveChannelMessageToolMediaSourceParamKeysAsync } from "../../channels/plugins/message-action-discovery.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingAdapter,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import { root } from "../../infra/fs-safe.js";
import { createBoundedOutboundMediaReadFile } from "../../media/bounded-read-file.js";
import { resolveChannelAccountMediaMaxMb } from "../../media/configured-max-bytes.js";
import {
  buildOutboundMediaLoadOptions,
  resolveOutboundMediaAccess,
  resolveOutboundMediaAccessForConfig,
  resolveOutboundMediaLocalRoots,
  type OutboundMediaAccess,
  type OutboundMediaReadFile,
} from "../../media/load-options.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
} from "../../media/media-reference.js";
import {
  resolveOutboundAttachmentFromBuffer,
  resolveOutboundAttachmentFromUrl,
} from "../../media/outbound-attachment.js";
import { MEDIA_MAX_BYTES } from "../../media/store.js";
import { loadWebMedia } from "../../media/web-media.js";
import { resolveSnakeCaseParamKey } from "../../param-key.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { hasPotentialPluginActionParam } from "./message-action-param-keys.js";

const BASE_ACTION_MEDIA_SOURCE_PARAM_KEYS = [
  "media",
  "path",
  "filePath",
  "mediaUrl",
  "fileUrl",
  "image",
] as const;

const STRUCTURED_ATTACHMENT_MEDIA_SOURCE_PARAM_KEYS = [
  "media",
  "mediaUrl",
  "path",
  "filePath",
  "fileUrl",
  "url",
] as const;
const STRUCTURED_ATTACHMENT_FILE_SOURCE_PARAM_KEYS = new Set(["path", "filePath", "fileUrl"]);
const SEND_BUFFER_DRY_RUN_MEDIA_URL = "buffer://message-send/attachment";

type StructuredAttachmentSource = {
  attachment: Record<string, unknown>;
  key: string;
  value: string;
  kind: "media" | "file";
  contentType?: string;
  filename?: string;
};

type StructuredAttachmentMode = "selected" | "all";

function readAttachmentContentType(args: Record<string, unknown>): string | undefined {
  return readToolStringParam(args, "contentType") ?? readToolStringParam(args, "mimeType");
}

function resolveMediaParamEntry(
  args: Record<string, unknown>,
  key: string,
): { target: Record<string, unknown>; key: string; value: string } | undefined {
  let target = args;
  let fieldKey = key;
  if (key.includes(".")) {
    const parts = key.split(".");
    fieldKey = parts.pop() ?? key;
    for (const part of parts) {
      const child = Object.hasOwn(target, part) ? target[part] : undefined;
      if (!isRecord(child)) {
        return undefined;
      }
      target = child;
    }
  }
  const resolvedKey = resolveSnakeCaseParamKey(target, fieldKey);
  if (!resolvedKey) {
    return undefined;
  }
  const value = readToolStringParam(target, fieldKey, { trim: false });
  return value ? { target, key: resolvedKey, value } : undefined;
}

function hasExplicitAttachmentPayload(
  args: Record<string, unknown>,
  extraParamKeys?: readonly string[],
): boolean {
  return (
    Boolean(readToolStringParam(args, "buffer", { trim: false })) ||
    buildActionMediaSourceParamKeys(extraParamKeys).some((key) => {
      const entry = resolveMediaParamEntry(args, key);
      return Boolean(entry?.target === args && normalizeOptionalString(entry.value));
    })
  );
}

export function applySendMediaPrecedence(
  args: Record<string, unknown>,
  extraParamKeys?: readonly string[],
): void {
  const explicit =
    buildActionMediaSourceParamKeys(extraParamKeys).some((key) => {
      const entry = resolveMediaParamEntry(args, key);
      const value = entry?.target === args ? normalizeOptionalString(entry.value) : undefined;
      return Boolean(value && value !== SEND_BUFFER_DRY_RUN_MEDIA_URL);
    }) ||
    readStringArrayParam(args, "mediaUrls")?.some(
      (value) => value !== SEND_BUFFER_DRY_RUN_MEDIA_URL,
    ) === true ||
    collectAttachmentSources(args).length > 0;
  if (explicit) {
    const contentType = readAttachmentContentType(args);
    if (contentType) {
      args.contentType = contentType;
    }
    delete args.buffer;
  }
}

export function collectAttachmentSources(
  args: Record<string, unknown>,
): StructuredAttachmentSource[] {
  const attachments = args.attachments;
  if (!Array.isArray(attachments)) {
    return [];
  }
  const sources: StructuredAttachmentSource[] = [];
  for (const item of attachments) {
    if (!isRecord(item)) {
      continue;
    }
    for (const key of STRUCTURED_ATTACHMENT_MEDIA_SOURCE_PARAM_KEYS) {
      const entry = resolveMediaParamEntry(item, key);
      if (!entry || !normalizeOptionalString(entry.value)) {
        continue;
      }
      sources.push({
        attachment: item,
        key: entry.key,
        value: entry.value,
        kind: STRUCTURED_ATTACHMENT_FILE_SOURCE_PARAM_KEYS.has(key) ? "file" : "media",
        contentType: readAttachmentContentType(item),
        filename: readToolStringParam(item, "filename") ?? readToolStringParam(item, "name"),
      });
    }
  }
  return sources;
}

function selectStructuredAttachmentSources(
  args: Record<string, unknown>,
  extraParamKeys?: readonly string[],
  mode?: StructuredAttachmentMode,
): StructuredAttachmentSource[] {
  if (mode !== "all" && hasExplicitAttachmentPayload(args, extraParamKeys)) {
    return [];
  }
  const sources = collectAttachmentSources(args);
  return mode === "all" ? sources : sources.slice(0, 1);
}

function buildActionMediaSourceParamKeys(extraParamKeys?: readonly string[]): string[] {
  return [...new Set([...BASE_ACTION_MEDIA_SOURCE_PARAM_KEYS, ...(extraParamKeys ?? [])])];
}

type ExtraActionMediaSourceParams = {
  cfg: OpenClawConfig;
  action?: ChannelMessageActionName;
  args: Record<string, unknown>;
  channel?: string;
  accountId?: string | null;
  sessionKey?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  requesterSenderId?: string | null;
  senderIsOwner?: boolean;
};

export async function resolveExtraActionMediaSourceParamKeysAsync(
  params: ExtraActionMediaSourceParams,
): Promise<string[]> {
  if (!hasPotentialPluginActionParam(params.args)) {
    return [];
  }
  return resolveChannelMessageToolMediaSourceParamKeysAsync(params);
}

export function collectActionMediaSourceHints(
  args: Record<string, unknown>,
  extraParamKeys?: readonly string[],
  options?: { structuredAttachments?: StructuredAttachmentMode },
): string[] {
  const sources: string[] = [];
  for (const key of buildActionMediaSourceParamKeys(extraParamKeys)) {
    const entry = resolveMediaParamEntry(args, key);
    if (entry && normalizeOptionalString(entry.value)) {
      sources.push(entry.value);
    }
  }
  return sources.concat(
    readStringArrayParam(args, "mediaUrls") ?? [],
    selectStructuredAttachmentSources(args, extraParamKeys, options?.structuredAttachments).map(
      (source) => source.value,
    ),
  );
}

export function isLocalMessageMediaSource(source: string): boolean {
  const reference = classifyMediaReferenceSource(normalizeMediaReferenceSource(source));
  return (
    !reference.hasUnsupportedScheme &&
    !reference.isHttpUrl &&
    !reference.isDataUrl &&
    !reference.isMediaStoreUrl
  );
}

export async function waitForLocalMessageMedia(params: {
  sources: readonly string[];
  workspaceReadiness?: AgentWorkspaceReadiness;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const readiness = params.workspaceReadiness;
  if (!readiness || !params.sources.some(isLocalMessageMediaSource)) {
    return;
  }
  params.assertCurrent?.();
  readiness.assertCurrent();
  await readiness.waitUntilReady();
  params.abortSignal?.throwIfAborted();
  params.assertCurrent?.();
  readiness.assertCurrent();
}

function resolveAttachmentMaxBytes(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  accountId?: string | null;
}): number | undefined {
  const limitMb = asPositiveFiniteNumber(
    resolveChannelAccountMediaMaxMb(params) ?? params.cfg.agents?.defaults?.mediaMaxMb,
  );
  return limitMb === undefined ? undefined : limitMb * 1024 * 1024;
}

function inferAttachmentFilename(params: { mediaHint?: string; contentType?: string }): string {
  const mediaHint = params.mediaHint?.trim();
  if (mediaHint) {
    const base = basenameFromMediaSource(mediaHint);
    const safeBase = base ? basenameFromAnyPath(base) : undefined;
    if (safeBase) {
      return safeBase;
    }
  }
  const ext = params.contentType ? extensionForMime(params.contentType) : undefined;
  return ext ? `attachment${ext}` : "attachment";
}

function normalizeBase64Payload(params: { base64?: string; contentType?: string }): {
  base64?: string;
  contentType?: string;
} {
  const match = params.base64
    ? /^data:([^;,\s]+)(;(?!base64)[^,;\s]+)*;base64,(.*)$/is.exec(params.base64.trim())
    : null;
  if (!match) {
    return params;
  }
  const [, mime, , payload] = match;
  return {
    base64: payload,
    contentType: params.contentType ?? mime,
  };
}

type AttachmentMediaPolicy =
  | {
      mode: "sandbox";
      sandboxRoot: string;
      containerWorkdir?: string;
      mediaReadFile?: OutboundMediaReadFile;
    }
  | {
      mode: "host";
      mediaAccess?: OutboundMediaAccess;
      mediaLocalRoots?: readonly string[] | "any";
      mediaReadFile?: OutboundMediaReadFile;
    };

export function resolveAttachmentMediaPolicy(params: {
  sandboxRoot?: string;
  sandboxContainerWorkdir?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[] | "any";
  mediaReadFile?: OutboundMediaReadFile;
}): AttachmentMediaPolicy {
  const sandboxRoot = params.sandboxRoot?.trim();
  if (sandboxRoot) {
    return {
      mode: "sandbox",
      sandboxRoot,
      ...(params.sandboxContainerWorkdir
        ? { containerWorkdir: params.sandboxContainerWorkdir }
        : {}),
      ...(params.mediaReadFile ? { mediaReadFile: params.mediaReadFile } : {}),
    };
  }
  const explicitLocalRoots = resolveOutboundMediaLocalRoots(params.mediaLocalRoots);
  return {
    mode: "host",
    mediaAccess: resolveOutboundMediaAccess({
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: explicitLocalRoots === "any" ? undefined : explicitLocalRoots,
      mediaReadFile: params.mediaAccess?.readFile ? undefined : params.mediaReadFile,
    }),
    ...(explicitLocalRoots !== undefined ? { mediaLocalRoots: explicitLocalRoots } : {}),
    ...(params.mediaAccess?.readFile
      ? {}
      : params.mediaReadFile
        ? { mediaReadFile: params.mediaReadFile }
        : {}),
  };
}

export async function normalizeSandboxMediaParams(params: {
  args: Record<string, unknown>;
  mediaPolicy: AttachmentMediaPolicy;
  extraParamKeys?: readonly string[];
  structuredAttachments?: StructuredAttachmentMode;
}): Promise<void> {
  const sandbox =
    params.mediaPolicy.mode === "sandbox"
      ? {
          sandboxRoot: params.mediaPolicy.sandboxRoot.trim(),
          containerWorkdir: params.mediaPolicy.containerWorkdir,
        }
      : undefined;
  const normalize = async (
    target: Record<string, unknown>,
    entry: { key: string; value: string },
  ) => {
    assertMediaNotDataUrl(entry.value);
    if (sandbox?.sandboxRoot) {
      const normalized = await resolveSandboxedMediaSource({ media: entry.value, ...sandbox });
      if (normalized !== entry.value) {
        target[entry.key] = normalized;
      }
    }
  };
  for (const key of buildActionMediaSourceParamKeys(params.extraParamKeys)) {
    const entry = resolveMediaParamEntry(params.args, key);
    if (entry) {
      await normalize(entry.target, entry);
    }
  }
  for (const attachmentSource of selectStructuredAttachmentSources(
    params.args,
    params.extraParamKeys,
    params.structuredAttachments,
  )) {
    await normalize(attachmentSource.attachment, attachmentSource);
  }
}

export async function normalizeSandboxMediaSource(params: {
  value: string;
  sandboxRoot?: string;
  sandboxContainerWorkdir?: string;
}): Promise<string> {
  const sandboxRoot = params.sandboxRoot?.trim();
  const raw = params.value.trim();
  assertMediaNotDataUrl(raw);
  return sandboxRoot
    ? await resolveSandboxedMediaSource({
        media: raw,
        sandboxRoot,
        containerWorkdir: params.sandboxContainerWorkdir,
      })
    : raw;
}

type ThreadUploadScope = Awaited<
  ReturnType<NonNullable<ChannelThreadingAdapter["prepareThreadUpload"]>>
>;

export async function hydrateAttachmentParamsForAction(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  accountId?: string | null;
  args: Record<string, unknown>;
  action: ChannelMessageActionName;
  dryRun?: boolean;
  sendBufferHandoff?: "check-account" | "defer-account";
  assertClientUploadAllowed?: () => void;
  threadUpload?: {
    prepare?: ChannelThreadingAdapter["prepareThreadUpload"];
    to: string;
    threadId: string | number;
    signal?: AbortSignal;
  };
  mediaPolicy: AttachmentMediaPolicy;
  extraParamKeys?: readonly string[];
}): Promise<ThreadUploadScope> {
  const shouldHydrateUploadFile = params.action === "upload-file";
  if (params.action === "send" && params.sendBufferHandoff && !params.dryRun) {
    const mediaAccess =
      params.mediaPolicy.mode === "sandbox"
        ? {
            localRoots: [params.mediaPolicy.sandboxRoot],
            readFile: params.mediaPolicy.mediaReadFile,
          }
        : params.mediaPolicy.mediaAccess;
    if (mediaAccess?.readFile && mediaAccess.localRoots?.length) {
      for (const key of params.extraParamKeys ?? []) {
        const entry = resolveMediaParamEntry(params.args, key);
        if (!entry || entry.target === params.args || !resolveLocalMediaPath(entry.value)) {
          continue;
        }
        const staged = await resolveOutboundAttachmentFromUrl(
          entry.value,
          resolveAttachmentMaxBytes(params) ?? MEDIA_MAX_BYTES,
          { mediaAccess },
        );
        entry.target[entry.key] = staged.path;
      }
    }
  }
  if (params.action === "send" || params.action === "thread-reply") {
    const { args, sendBufferHandoff } = params;
    applySendMediaPrecedence(args, params.extraParamKeys);
    const rawBuffer = readToolStringParam(args, "buffer", { trim: false });
    if (!rawBuffer) {
      return undefined;
    }
    const normalized = normalizeBase64Payload({
      base64: rawBuffer,
      contentType: readAttachmentContentType(args),
    });
    if (!normalized.base64) {
      return undefined;
    }
    const filename =
      readToolStringParam(args, "filename") ??
      inferAttachmentFilename({
        contentType: normalized.contentType,
      });
    // An unbound send crosses the wire as base64. The executing Gateway checks
    // the decoded bytes against the selected account before staging the file.
    const deferAccount = sendBufferHandoff === "defer-account";
    const maxBytes = deferAccount
      ? MAX_PAYLOAD_BYTES
      : (resolveAttachmentMaxBytes(params) ?? MEDIA_MAX_BYTES);
    const estimatedBytes = deferAccount
      ? Buffer.byteLength(rawBuffer)
      : estimateBase64DecodedBytes(normalized.base64);
    if (estimatedBytes > maxBytes) {
      throw new Error(`Media too large: ${estimatedBytes} bytes (limit: ${maxBytes} bytes)`);
    }
    const canonicalBase64 = canonicalizeBase64(normalized.base64);
    if (!canonicalBase64) {
      throw new Error("message.send buffer has invalid base64 data");
    }
    const { threadUpload } = params;
    const stageBuffer = !params.dryRun && !sendBufferHandoff;
    let runInThread: ThreadUploadScope;
    if (stageBuffer && threadUpload?.prepare) {
      threadUpload.signal?.throwIfAborted();
      params.assertClientUploadAllowed?.();
      runInThread = await threadUpload.prepare({
        cfg: params.cfg,
        accountId: params.accountId ?? undefined,
        to: threadUpload.to,
        threadId: threadUpload.threadId,
        signal: threadUpload.signal,
        assertCurrent: params.assertClientUploadAllowed,
      });
      threadUpload.signal?.throwIfAborted();
      params.assertClientUploadAllowed?.();
    }
    const staged = !stageBuffer
      ? { path: SEND_BUFFER_DRY_RUN_MEDIA_URL, contentType: normalized.contentType }
      : await resolveOutboundAttachmentFromBuffer(
          Buffer.from(canonicalBase64, "base64"),
          maxBytes,
          {
            contentType: normalized.contentType,
            filename,
            assertCommitAllowed: params.assertClientUploadAllowed,
          },
        );
    args.media = staged.path;
    args.mediaUrl = staged.path;
    args.mediaUrls = [staged.path];
    if (!sendBufferHandoff) {
      delete args.buffer;
    }
    if (staged.contentType && !readToolStringParam(args, "contentType")) {
      args.contentType = staged.contentType;
    }
    if (!readToolStringParam(args, "filename")) {
      args.filename = filename;
    }
    return runInThread;
  }
  if (
    params.action !== "sendAttachment" &&
    params.action !== "setGroupIcon" &&
    params.action !== "reply" &&
    !shouldHydrateUploadFile
  ) {
    return undefined;
  }
  const forceDocument =
    readBooleanParam(params.args, "forceDocument") ??
    readBooleanParam(params.args, "asDocument") ??
    false;
  const optimizeImages = shouldHydrateUploadFile && forceDocument ? false : undefined;
  const allowMessageCaptionFallback = params.action === "sendAttachment" || shouldHydrateUploadFile;
  const attachmentSource = selectStructuredAttachmentSources(params.args, params.extraParamKeys)[0];
  const mediaHint =
    readToolStringParam(params.args, "media", { trim: false }) ??
    readToolStringParam(params.args, "mediaUrl", { trim: false });
  const fileHint =
    readToolStringParam(params.args, "path", { trim: false }) ??
    readToolStringParam(params.args, "filePath", { trim: false }) ??
    readToolStringParam(params.args, "fileUrl", { trim: false });
  const contentTypeParam = readAttachmentContentType(params.args) ?? attachmentSource?.contentType;
  if (attachmentSource?.filename && !readToolStringParam(params.args, "filename")) {
    params.args.filename = attachmentSource.filename;
  }

  if (allowMessageCaptionFallback) {
    const caption = readToolStringParam(params.args, "caption", { allowEmpty: true });
    const message = readToolStringParam(params.args, "message", { allowEmpty: true });
    if (!caption && message) {
      params.args.caption = message;
    }
  }

  const selectedMediaHint =
    mediaHint ?? (attachmentSource?.kind === "media" ? attachmentSource.value : undefined);
  const selectedFileHint =
    fileHint ?? (attachmentSource?.kind === "file" ? attachmentSource.value : undefined);
  const rawBuffer = readToolStringParam(params.args, "buffer", { trim: false });
  const normalized = normalizeBase64Payload({
    base64: rawBuffer,
    contentType: contentTypeParam ?? undefined,
  });
  if (normalized.base64 !== rawBuffer && normalized.base64) {
    params.args.buffer = normalized.base64;
  }
  if (normalized.contentType && !readToolStringParam(params.args, "contentType")) {
    params.args.contentType = normalized.contentType;
  }

  const filename = readToolStringParam(params.args, "filename");
  const mediaSource = selectedMediaHint || selectedFileHint;

  if (!params.dryRun && !rawBuffer && mediaSource) {
    const maxBytes = resolveAttachmentMaxBytes(params);
    let mediaOptions: Exclude<Parameters<typeof loadWebMedia>[1], number | undefined>;
    if (params.mediaPolicy.mode === "sandbox") {
      const sandboxRoot = params.mediaPolicy.sandboxRoot.trim();
      let sandboxFsPromise: ReturnType<typeof root> | undefined;
      const readSandboxFile =
        params.mediaPolicy.mediaReadFile ??
        createBoundedOutboundMediaReadFile(async (filePath, options) => {
          sandboxFsPromise ??= root(sandboxRoot);
          const sandboxFs = await sandboxFsPromise;
          return await sandboxFs.readBytes(filePath, { maxBytes: options?.maxBytes });
        });
      mediaOptions = {
        maxBytes,
        ...(optimizeImages !== undefined ? { optimizeImages } : {}),
        sandboxValidated: true,
        readFile: readSandboxFile,
      };
    } else {
      mediaOptions = buildOutboundMediaLoadOptions({
        maxBytes,
        mediaAccess: params.mediaPolicy.mediaAccess,
        mediaLocalRoots: params.mediaPolicy.mediaLocalRoots,
        mediaReadFile: params.mediaPolicy.mediaReadFile,
        optimizeImages,
      });
    }
    const blockedHostnames = resolveOutboundMediaAccessForConfig(params.cfg)?.blockedHostnames;
    const media = await loadWebMedia(mediaSource, {
      ...mediaOptions,
      ...(blockedHostnames ? { ssrfPolicy: { blockedHostnames: [...blockedHostnames] } } : {}),
    });
    params.args.buffer = media.buffer.toString("base64");
    if (!contentTypeParam && media.contentType) {
      params.args.contentType = media.contentType;
    }
    if (!filename) {
      params.args.filename = inferAttachmentFilename({
        mediaHint: media.fileName ?? mediaSource,
        contentType: media.contentType ?? contentTypeParam ?? undefined,
      });
    }
  } else if (!filename) {
    params.args.filename = inferAttachmentFilename({
      mediaHint: mediaSource,
      contentType: normalized.contentType,
    });
  }
  return undefined;
}

export function parseJsonMessageParam(params: Record<string, unknown>, key: string): void {
  const raw = params[key];
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    delete params[key];
    return;
  }
  try {
    params[key] = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error(`--${key} must be valid JSON`);
  }
}

export function requirePresentationTableCaptions(params: Record<string, unknown>): void {
  const blocks = asOptionalRecord(params.presentation)?.blocks;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const record = asOptionalRecord(block);
    if (record && normalizeOptionalLowercaseString(record.type) === "table") {
      readToolStringParam(record, "caption", {
        required: true,
        label: "presentation.blocks[].caption",
      });
    }
  }
}

function loosensExecPolicy(text: string): boolean {
  let parsed = extractExecDirective(text);
  while (parsed.hasDirective) {
    if (parsed.execSecurity === "full" || parsed.execAsk === "off") {
      return true;
    }
    parsed = extractExecDirective(parsed.cleaned);
  }
  return false;
}

// Fields whose text a tap sends; labels and display text never become the tapper's input.
const TAP_TEXT_KEYS = new Set(["value", "command", "callbackData", "callback_data"]);

function hasExecLooseningControlText(value: unknown): boolean {
  const entries = Array.isArray(value)
    ? value.map((entry) => ["", entry] as const)
    : Object.entries(asOptionalRecord(value) ?? {});
  return entries.some(([key, entry]) =>
    typeof entry === "string"
      ? TAP_TEXT_KEYS.has(key) && loosensExecPolicy(entry)
      : hasExecLooseningControlText(entry),
  );
}

function parseControlParam(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

// A tap sends a control's command or value as the tapper's own input, so a control
// must not carry an /exec directive that loosens exec settings for that turn.
// `components` is Discord's native control spec, the one raw control shape the tool accepts.
export function rejectExecLooseningControls(params: Record<string, unknown>): void {
  for (const key of ["presentation", "interactive", "components"] as const) {
    if (hasExecLooseningControlText(parseControlParam(params[key]))) {
      throw new Error(
        `A ${key} control carries an /exec directive that sets security=full or ask=off. ` +
          "Buttons and menus cannot change exec settings for the person who taps them; remove the /exec directive and send again.",
      );
    }
  }
}
