import fs from "node:fs/promises";
import path from "node:path";
import { isWindowsNetworkPath } from "@openclaw/fs-safe/advanced";
import { mediaKindFromMime } from "@openclaw/media-core/constants";
import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { detectMime, mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  mapContainerPathToWorkspaceRoot,
  resolvePathFromInput,
  resolveSandboxPathMapping,
  toRelativeWorkspacePath,
} from "../../agents/path-policy.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import { createSandboxBridgeReadFile } from "../../agents/sandbox-media-paths.js";
import {
  assertMediaNotDataUrl,
  resolveAllowedManagedMediaPath,
  resolveSandboxedMediaSource,
} from "../../agents/sandbox-paths.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { withSandboxRuntimeStatusInWorker } from "../../agents/sandbox/runtime-status.js";
import type { SandboxContext, SandboxWorkspaceAccess } from "../../agents/sandbox/types.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import { hasNodeErrorCode, isPathInside } from "../../infra/path-guards.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { ImageOptimizationLimitError } from "../../media/image-optimization-error.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import { HostReadMediaTypeError, LocalMediaAccessError } from "../../media/local-media-access.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { resolveInboundMediaReference } from "../../media/media-reference.js";
import { resolveOutboundAttachmentFromUrl } from "../../media/outbound-attachment.js";
import type { RelativeMediaSplit } from "../../media/parse-output.js";
import { resolveAgentScopedHostOutboundMediaAccess } from "../../media/read-capability.js";
import { saveMediaFile } from "../../media/store.js";
import { SaveMediaSourceError } from "../../media/store.shared.js";
import { captureChannelReadAuthority } from "../../shared/channel-read-authority.js";
import {
  appendReplyMediaFailures,
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyMediaFailure,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { parseReplyDirectives } from "./reply-directives.js";

const FILE_URL_RE = /^file:/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HAS_FILE_EXT_RE = /\.\w{1,10}$/;
const MAX_FAILURE_LABEL_LENGTH = 180;
const HOST_FILE_URL_BLOCKED =
  "Host-local MEDIA file URLs are blocked in normal replies. Use a safe path or the message tool.";

function resolveReplyMediaFailureLabel(media: string, index: number): string {
  const trimmed = media.trim();
  let source = trimmed;
  if (SCHEME_RE.test(trimmed)) {
    try {
      source = new URL(trimmed).pathname;
    } catch {}
  }
  const label = basenameFromAnyPath(source)
    .replace(/\p{Cc}/gu, "")
    .trim();
  return truncateUtf16Safe(label || `Attachment ${index + 1}`, MAX_FAILURE_LABEL_LENGTH);
}

function resolveReplyMediaFailureCode(error: unknown): ReplyMediaFailure["code"] {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (
      ((current instanceof FsSafeError || current instanceof SaveMediaSourceError) &&
        current.code === "too-large") ||
      current instanceof ImageOptimizationLimitError
    ) {
      return "file-too-large";
    }
    if (
      ((current instanceof LocalMediaAccessError || current instanceof FsSafeError) &&
        current.code === "not-found") ||
      (depth === 0 && hasNodeErrorCode(current, "ENOENT"))
    ) {
      return "file-not-found";
    }
    if (
      current instanceof HostReadMediaTypeError ||
      (current instanceof LocalMediaAccessError && current.code === "unsupported-media-type")
    ) {
      return "unsupported-format";
    }
    current = current.cause;
  }
  return "delivery-failed";
}

function createReplyMediaFailure(media: string, index: number, error: unknown): ReplyMediaFailure {
  const mimeType = mimeTypeFromFilePath(media);
  const kind = mediaKindFromMime(mimeType);
  return {
    code: resolveReplyMediaFailureCode(error),
    kind: kind === "image" || kind === "audio" || kind === "video" ? kind : "document",
    label: resolveReplyMediaFailureLabel(media, index),
    ...(mimeType ? { mimeType } : {}),
  };
}

function isLikelyLocalMediaSource(media: string): boolean {
  return (
    FILE_URL_RE.test(media) ||
    media.startsWith("~") ||
    WINDOWS_DRIVE_RE.test(media) ||
    (!SCHEME_RE.test(media) &&
      (media.includes("/") || media.includes("\\") || HAS_FILE_EXT_RE.test(media)))
  );
}

type PreparedReplyMediaSource = {
  mediaUrl: string;
  trustedLocalMedia: boolean;
  fileName?: string;
  mimeType?: string;
};

export type PreparedReplyMedia = readonly {
  source: string;
  outcome: PreparedReplyMediaSource | { failure: ReplyMediaFailure; notFile?: boolean };
}[];

type ReplyMediaSourcePreparationParams = {
  cfg: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  workspaceDir: string;
  sessionWorkspaceDir?: string;
  workspaceOnly?: boolean;
  allowHostWorkspace?: boolean;
  messageProvider?: string;
  accountId?: string;
  requesterOrigin?: RequesterOrigin;
  requesterSenderId?: string;
  requesterSenderName?: string;
  requesterSenderUsername?: string;
  requesterSenderE164?: string;
  sandboxRoot?: string;
  sandboxContainerWorkdir?: string;
  mediaAccess?: OutboundMediaAccess;
  workspaceMediaAccess?: OutboundMediaAccess;
  htmlPublication?: "explicit";
  workspaceMediaRoot?: string;
  sourceRoot?: string;
  localMediaMaxBytes?: number;
};

export function createReplyMediaSourcePreparer(
  params: ReplyMediaSourcePreparationParams,
  readSource?: CapturedSessionEntryReadSource,
): (sources: readonly string[]) => Promise<PreparedReplyMedia> {
  const agentId =
    params.agentId ??
    (params.sessionKey
      ? resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg })
      : undefined);
  const maxBytes = resolveOutboundMediaMaxBytes({
    cfg: params.cfg,
    channel: params.messageProvider,
    accountId: params.accountId,
  });
  const explicitSandboxRoot = params.sandboxRoot?.trim();
  let sandboxWorkspacePromise:
    | Promise<
        | {
            root: string;
            containerWorkdir?: string;
            workspaceAccess: SandboxWorkspaceAccess;
          }
        | undefined
      >
    | undefined = explicitSandboxRoot
    ? Promise.resolve({
        root: explicitSandboxRoot,
        containerWorkdir: params.sandboxContainerWorkdir,
        workspaceAccess: params.workspaceMediaAccess?.readFile ? "ro" : "none",
      })
    : undefined;
  const persistedMediaBySource = new Map<
    string,
    { version?: string; saved: Promise<{ path: string; contentType?: string }> }
  >();

  const resolveSandboxWorkspace = async () => {
    sandboxWorkspacePromise ??= import("../../agents/sandbox/context.js").then(
      async ({ ensureSandboxWorkspaceForSession }) => {
        const sandbox = await ensureSandboxWorkspaceForSession(
          {
            config: params.cfg,
            agentId,
            sessionKey: params.sessionKey,
            workspaceDir: params.workspaceDir,
          },
          readSource,
        );
        return sandbox
          ? {
              root: sandbox.workspaceDir,
              containerWorkdir: sandbox.containerWorkdir,
              workspaceAccess: sandbox.workspaceAccess ?? "none",
            }
          : undefined;
      },
    );
    return await sandboxWorkspacePromise;
  };

  const persistLocalReplyMedia = async (
    media: string,
    sessionWorkspaceDir?: string,
    workspaceDir?: string,
    sourceRoot?: string,
  ): Promise<{ path: string; contentType?: string }> => {
    const managedMediaPath = sourceRoot ? undefined : await resolveAllowedManagedMediaPath(media);
    if (managedMediaPath) {
      return {
        path: managedMediaPath,
        contentType: mimeTypeFromFilePath(managedMediaPath),
      };
    }
    if (
      params.workspaceMediaRoot &&
      !resolveAbsoluteWorkspaceMedia(media) &&
      !(await resolveInboundMediaReference(media))
    ) {
      throw new Error("Attachment path is outside the remote workspace.");
    }
    const cacheKey = JSON.stringify([media, sessionWorkspaceDir, workspaceDir, sourceRoot]);
    const sandboxed = Boolean(await resolveSandboxWorkspace());
    const sourcePath = resolveLocalMediaPath(media);
    const stat =
      sourcePath &&
      !isWindowsNetworkPath(sourcePath) &&
      (await fs.stat(sourcePath, { bigint: true }).catch(() => undefined));
    const version = stat ? `${stat.size}:${stat.mtimeNs}` : undefined;
    const cached = persistedMediaBySource.get(cacheKey);
    if (cached && (!version || version === cached.version)) {
      return await cached.saved;
    }
    const mediaAccess = resolveAgentScopedHostOutboundMediaAccess({
      cfg: params.cfg,
      agentId,
      workspaceDir: workspaceDir ?? params.workspaceDir,
      sessionWorkspaceDir: sessionWorkspaceDir ?? params.sessionWorkspaceDir,
      workspaceOnly: params.workspaceOnly,
      allowHostWorkspace: params.allowHostWorkspace,
      mediaSources: sandboxed ? undefined : [media],
      ...(sourceRoot ? { sourceRoot } : {}),
      mediaAccess: params.mediaAccess,
      workspaceMediaAccess: params.workspaceMediaAccess,
      sessionKey: params.sessionKey,
      messageProvider: params.sessionKey ? undefined : params.messageProvider,
      accountId: params.accountId,
      requesterSenderId: params.requesterSenderId,
      requesterSenderName: params.requesterSenderName,
      requesterSenderUsername: params.requesterSenderUsername,
      requesterSenderE164: params.requesterSenderE164,
      requesterOrigin: params.requesterOrigin,
    });
    const localMediaMaxBytes = params.localMediaMaxBytes;
    const persistPromise = (async () => {
      const localPath = localMediaMaxBytes ? resolveLocalMediaPath(media) : undefined;
      const localKind = localPath ? mediaKindFromMime(mimeTypeFromFilePath(localPath)) : undefined;
      if (
        localPath &&
        (localKind === "audio" || localKind === "video") &&
        localMediaMaxBytes &&
        mediaAccess.openFile
      ) {
        await using opened = await mediaAccess.openFile(localPath, {
          maxBytes: localMediaMaxBytes,
        });
        if (opened) {
          const header = Buffer.alloc(8192);
          const { bytesRead } = await opened.handle.read(header, 0, header.length, 0);
          const prefix = header.subarray(0, bytesRead);
          const kind = mediaKindFromMime(await detectMime({ buffer: prefix }));
          if (kind !== "audio" && kind !== "video") {
            throw new HostReadMediaTypeError(
              "Host-local audio/video sends require a buffer-verified media type.",
            );
          }
          const saved = await saveMediaFile(
            opened,
            "outbound",
            localMediaMaxBytes,
            path.basename(localPath),
            prefix,
          );
          return { path: saved.path, contentType: saved.contentType };
        }
      }
      return await resolveOutboundAttachmentFromUrl(media, maxBytes, {
        mediaAccess,
        htmlPublication: params.htmlPublication,
        ...(sourceRoot ? { sourceRoot } : {}),
      });
    })()
      .then((saved) => ({
        ...saved,
        contentType: saved.contentType ?? mimeTypeFromFilePath(media) ?? "application/octet-stream",
      }))
      .catch((err: unknown) => {
        persistedMediaBySource.delete(cacheKey);
        throw err;
      });
    persistedMediaBySource.set(cacheKey, { version, saved: persistPromise });
    return await persistPromise;
  };

  const prepareLocalReplyMedia = async (
    media: string,
    sessionWorkspaceDir?: string,
    workspaceDir?: string,
    sourceRoot = params.sourceRoot,
  ): Promise<PreparedReplyMediaSource> => {
    const persisted = await persistLocalReplyMedia(
      media,
      sessionWorkspaceDir,
      workspaceDir,
      sourceRoot,
    );
    return {
      mediaUrl: persisted.path,
      trustedLocalMedia: true,
      fileName: path.basename(media),
      ...(persisted.contentType ? { mimeType: persisted.contentType } : {}),
    };
  };

  const resolveWorkspaceRelativeMedia = (media: string): string => {
    const relativeWorkspacePath = toRelativeWorkspacePath(params.workspaceDir, media, {
      cwd: params.workspaceDir,
    });
    return resolvePathFromInput(relativeWorkspacePath, params.workspaceDir);
  };

  const resolveAbsoluteWorkspaceMedia = (media: string): string | undefined => {
    if (FILE_URL_RE.test(media) || (!path.isAbsolute(media) && !WINDOWS_DRIVE_RE.test(media))) {
      return undefined;
    }
    try {
      return resolveWorkspaceRelativeMedia(media);
    } catch {
      return undefined;
    }
  };

  const normalizeMediaSource = async (raw: string): Promise<PreparedReplyMediaSource> => {
    const trimmed = raw.trim();
    const source = /^media:\/\//i.test(trimmed)
      ? ((await resolveInboundMediaReference(trimmed))?.physicalPath ?? trimmed)
      : trimmed;
    const mapping = params.workspaceMediaRoot
      ? resolveSandboxPathMapping(
          [{ hostRoot: params.workspaceDir, containerRoot: params.workspaceMediaRoot }],
          source,
        )
      : null;
    const media = mapping?.hostPath ?? source;
    if (media) {
      assertMediaNotDataUrl(media);
    }
    if (!media || isPassThroughRemoteMediaSource(media)) {
      return { mediaUrl: media, trustedLocalMedia: false };
    }
    const sandboxWorkspace = await resolveSandboxWorkspace();
    const workspaceMounted = !sandboxWorkspace || sandboxWorkspace.workspaceAccess !== "none";
    const absoluteWorkspaceMedia = workspaceMounted
      ? resolveAbsoluteWorkspaceMedia(media)
      : undefined;
    if (absoluteWorkspaceMedia) {
      return prepareLocalReplyMedia(
        absoluteWorkspaceMedia,
        sandboxWorkspace?.root,
        undefined,
        sandboxWorkspace ? params.workspaceDir : undefined,
      );
    }
    const isRelativeLocalMedia =
      isLikelyLocalMediaSource(media) &&
      !FILE_URL_RE.test(media) &&
      !media.startsWith("~") &&
      !path.isAbsolute(media) &&
      !WINDOWS_DRIVE_RE.test(media);
    const useRemoteWorkspace =
      workspaceMounted &&
      isRelativeLocalMedia &&
      params.workspaceMediaRoot &&
      params.workspaceMediaAccess?.readFile;
    if (sandboxWorkspace && !useRemoteWorkspace) {
      const sandboxSource = resolvePathFromInput(
        mapContainerPathToWorkspaceRoot({
          filePath: media,
          root: sandboxWorkspace.root,
          containerWorkdir: sandboxWorkspace.containerWorkdir ?? "/workspace",
        }),
        sandboxWorkspace.root,
      );
      const sourceRoot = isPathInside(sandboxWorkspace.root, sandboxSource)
        ? sandboxWorkspace.root
        : undefined;
      let sandboxResolvedMedia: string;
      try {
        sandboxResolvedMedia = await resolveSandboxedMediaSource({
          media,
          sandboxRoot: sandboxWorkspace.root,
          containerWorkdir: sandboxWorkspace.containerWorkdir,
        });
      } catch (err) {
        if (FILE_URL_RE.test(media)) {
          throw new Error(HOST_FILE_URL_BLOCKED, { cause: err });
        }
        throw err;
      }
      return prepareLocalReplyMedia(
        sourceRoot ? sandboxSource : sandboxResolvedMedia,
        sandboxWorkspace.root,
        workspaceMounted ? undefined : sandboxWorkspace.root,
        sourceRoot,
      );
    }
    if (isRelativeLocalMedia) {
      return prepareLocalReplyMedia(
        resolveWorkspaceRelativeMedia(media),
        sandboxWorkspace?.root,
        undefined,
        sandboxWorkspace ? params.workspaceDir : undefined,
      );
    }
    if (!isLikelyLocalMediaSource(media)) {
      return { mediaUrl: media, trustedLocalMedia: false };
    }
    if (FILE_URL_RE.test(media)) {
      throw new Error(HOST_FILE_URL_BLOCKED);
    }
    return prepareLocalReplyMedia(media);
  };

  const prepareSources = async (
    sources: readonly string[],
    normalize = normalizeMediaSource,
  ): Promise<PreparedReplyMedia> => {
    const prepared: Array<PreparedReplyMedia[number]> = [];
    for (const [index, source] of sources.entries()) {
      try {
        prepared.push({ source, outcome: await normalize(source) });
      } catch (error) {
        const failure = createReplyMediaFailure(source, index, error);
        if (
          failure.code !== "file-too-large" &&
          params.workspaceMediaRoot &&
          isLikelyLocalMediaSource(source)
        ) {
          failure.label = truncateUtf16Safe(
            `Remote file: ${failure.label}`,
            MAX_FAILURE_LABEL_LENGTH,
          );
        }
        const notFile =
          (error instanceof FsSafeError ||
            error instanceof LocalMediaAccessError ||
            error instanceof SaveMediaSourceError) &&
          error.code === "not-file";
        prepared.push({ source, outcome: notFile ? { failure, notFile } : { failure } });
        logVerbose(`dropping blocked reply media: reason=${failure.code}`);
      }
    }
    return prepared;
  };

  if (
    explicitSandboxRoot ||
    params.workspaceMediaAccess ||
    params.allowHostWorkspace === false ||
    resolveSandboxConfigForAgent(params.cfg, agentId).backend !== "ssh"
  ) {
    return prepareSources;
  }
  return async (sources) => {
    if (!sources.some(isLikelyLocalMediaSource)) {
      return prepareSources(sources);
    }
    const assertCurrent = captureChannelReadAuthority() ?? (() => {});
    return withSandboxRuntimeStatusInWorker(
      { cfg: params.cfg, agentId, sessionKey: params.sessionKey },
      { env: process.env, cwd: process.cwd(), assertCurrent, readSource },
      async (preparedRuntimeStatus) => {
        let sandbox: SandboxContext | null = null;
        try {
          if (preparedRuntimeStatus.sandboxed) {
            const { resolveSandboxContext } = await import("../../agents/sandbox/context.js");
            assertCurrent();
            sandbox = await resolveSandboxContext({
              config: params.cfg,
              agentId,
              sessionKey: params.sessionKey,
              workspaceDir: params.workspaceDir,
              preparedRuntimeStatus,
              assertCurrent,
            });
          }
          if (sandbox && !sandbox.fsBridge) {
            throw new Error("SSH sandbox has no filesystem bridge for reply media");
          }
        } catch (error) {
          sandbox?.[Symbol.dispose]?.();
          assertCurrent();
          return prepareSources(sources, async (source) => {
            const managedPath = await resolveAllowedManagedMediaPath(
              (await resolveInboundMediaReference(source))?.physicalPath ?? source,
            );
            if (managedPath) {
              return prepareLocalReplyMedia(managedPath);
            }
            if (isLikelyLocalMediaSource(source)) {
              throw error;
            }
            return normalizeMediaSource(source);
          });
        }
        using lifetime = { [Symbol.dispose]: () => sandbox?.[Symbol.dispose]?.() };
        void lifetime;
        if (!sandbox) {
          return prepareSources(sources);
        }
        const readable = sandbox.workspaceAccess !== "none";
        return await createReplyMediaSourcePreparer({
          ...params,
          workspaceDir: sandbox.workspaceDir,
          sandboxRoot: sandbox.workspaceDir,
          sandboxContainerWorkdir: sandbox.containerWorkdir,
          workspaceMediaRoot: sandbox.containerWorkdir,
          allowHostWorkspace: readable,
          workspaceMediaAccess: readable
            ? {
                localRoots: [sandbox.workspaceDir],
                workspaceDir: sandbox.workspaceDir,
                readFile: createSandboxBridgeReadFile({
                  sandbox: { root: sandbox.workspaceDir, bridge: sandbox.fsBridge! },
                }),
              }
            : undefined,
        })(sources);
      },
    );
  };
}

function canTryJoinedPath(outcome: PreparedReplyMedia[number]["outcome"] | undefined) {
  return (
    outcome &&
    "failure" in outcome &&
    (outcome.failure.code === "file-not-found" || outcome.notFile)
  );
}

export async function prepareReplyPayloadMedia(
  payloads: readonly ReplyPayload[],
  prepare: ReturnType<typeof createReplyMediaSourcePreparer>,
): Promise<PreparedReplyMedia> {
  const sources = new Set<string>();
  const groups = new Map<string, readonly string[]>();
  const longerPaths = new Map<string, readonly string[]>();
  for (const payload of payloads) {
    const splits = getReplyPayloadMetadata(payload)?.relativeMediaSplits;
    for (const source of resolveSendableOutboundReplyParts(payload).mediaUrls) {
      const split = splits?.get(source);
      if (!split) {
        sources.add(source);
        continue;
      }
      const { parts, prefix } = split;
      if (prefix) {
        groups.set(prefix, parts.slice(0, -1));
        longerPaths.set(source, [...parts, prefix]);
      } else {
        groups.set(source, parts);
      }
      for (const part of parts) {
        sources.add(part);
      }
    }
  }
  const prepared = [...(await prepare([...sources]))];
  for (const candidates of [groups, longerPaths]) {
    if (!candidates.size) {
      continue;
    }
    const missing = new Set(
      prepared.filter(({ outcome }) => canTryJoinedPath(outcome)).map(({ source }) => source),
    );
    const alternatives: string[] = [];
    for (const [source, parts] of candidates) {
      if (!sources.has(source) && parts.every((part) => missing.has(part))) {
        alternatives.push(source);
        sources.add(source);
      }
    }
    if (alternatives.length) {
      prepared.push(...(await prepare(alternatives)));
    }
  }
  return prepared;
}

export function applyPreparedReplyMedia(
  payload: ReplyPayload,
  prepared: PreparedReplyMedia,
): ReplyPayload {
  const mediaList = resolveSendableOutboundReplyParts(payload).mediaUrls;
  if (!mediaList.length || !prepared.length) {
    return payload;
  }
  const bySource = new Map(prepared.map(({ source, outcome }) => [source, outcome]));
  const splits = getReplyPayloadMetadata(payload)?.relativeMediaSplits;
  const normalizedMedia: string[] = [];
  const normalizedAttachments: NonNullable<ReplyPayload["attachments"]> = [];
  const previousSourceUrls = getReplyPayloadMetadata(payload)?.replyMediaSourceUrls;
  const sourcesByReference = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let hasTrustedLocalMedia = payload.trustedLocalMedia === true;
  const mediaFailures: ReplyMediaFailure[] = [];
  const failureSources = new Map(getReplyPayloadMetadata(payload)?.assistantMediaFailureSources);
  let caption: RelativeMediaSplit["listCaption"];
  const mediaEntries = collectReplyMediaEntries(payload, mediaList).flatMap((entry) => {
    const { url, attachment } = entry;
    const split = splits?.get(url);
    if (!split) {
      return [{ url, attachment, original: url }];
    }
    const { parts, prefix } = split;
    const missing = (part: string) => canTryJoinedPath(bySource.get(part));
    const references =
      prefix && bySource.has(prefix) && parts.slice(0, -1).every(missing)
        ? [prefix, ...parts.slice(-1)]
        : parts;
    if (bySource.has(url) && (!prefix || references[0] === prefix) && references.every(missing)) {
      return [{ url, attachment, original: url }];
    }
    caption ??= split.listCaption;
    return references
      .filter((part) => bySource.has(part))
      .map((part) => ({ url: part, attachment, original: url }));
  });
  for (const { url: media, original, attachment } of mediaEntries) {
    const normalized: PreparedReplyMedia[number]["outcome"] = bySource.get(media) ?? {
      mediaUrl: media,
      trustedLocalMedia: false,
    };
    if ("failure" in normalized) {
      mediaFailures.push(normalized.failure);
      failureSources.set(normalized.failure, media);
      continue;
    }
    if (!normalized.mediaUrl) {
      continue;
    }
    const normalizedKey = normalizeMediaReferenceForComparison(normalized.mediaUrl);
    const sourceKey = normalizeMediaReferenceForComparison(original);
    const sourceUrls = sourcesByReference.get(normalizedKey) ?? new Set<string>();
    for (const source of previousSourceUrls?.get(sourceKey) ?? []) {
      sourceUrls.add(source);
    }
    if (normalized.mediaUrl !== media) {
      sourceUrls.add(original);
      sourceUrls.add(media);
    }
    if (sourceUrls.size > 0) {
      sourcesByReference.set(normalizedKey, sourceUrls);
    }
    if (seen.has(normalized.mediaUrl)) {
      continue;
    }
    seen.add(normalized.mediaUrl);
    normalizedMedia.push(normalized.mediaUrl);
    hasTrustedLocalMedia ||= normalized.trustedLocalMedia;
    const existingAttachment = attachment ?? {};
    const normalizedAttachment = {
      ...existingAttachment,
      ...(normalized.fileName && !existingAttachment.name ? { name: normalized.fileName } : {}),
      ...(normalized.mimeType && !existingAttachment.mimeType
        ? { mimeType: normalized.mimeType }
        : {}),
      ...(normalized.trustedLocalMedia ? { trustedLocalMedia: true } : {}),
    };
    if (normalized.mediaUrl !== media) {
      for (const field of ["path", "url", "mediaUrl", "filePath"] as const) {
        if (normalizedAttachment[field] !== undefined) {
          normalizedAttachment[field] = normalized.mediaUrl;
        }
      }
    }
    normalizedAttachments.push(normalizedAttachment);
  }

  const replyMediaSourceUrls =
    sourcesByReference.size > 0
      ? new Map<string, readonly string[]>(
          [...sourcesByReference].map(([key, sources]) => [key, [...sources]]),
        )
      : undefined;
  const resolvedText =
    caption && caption.text === (payload.text ?? "")
      ? parseReplyDirectives(caption.source, {
          extractMarkdownImages: caption.extractMarkdownImages,
          preserveTrailingWhitespace: caption.preserveTrailingWhitespace,
          knownMedia: { mediaUrls: mediaEntries.map(({ url }) => url) },
        }).text
      : payload.text;
  const text = appendReplyMediaFailures(resolvedText, mediaFailures);
  const previousMediaFailures = getReplyPayloadMetadata(payload)?.assistantMediaFailures ?? [];
  const assistantMediaFailures = [...previousMediaFailures, ...mediaFailures];

  const normalized = copyReplyPayloadMetadata(payload, {
    ...payload,
    text,
    mediaUrl: normalizedMedia[0],
    mediaUrls: normalizedMedia.length > 0 ? normalizedMedia : undefined,
    attachments: normalizedAttachments.some((attachment) => Object.keys(attachment).length > 0)
      ? normalizedAttachments
      : undefined,
    ...(normalizedMedia.length > 0 && hasTrustedLocalMedia ? { trustedLocalMedia: true } : {}),
  });
  return setReplyPayloadMetadata(normalized, {
    replyMediaSourceUrls,
    ...(mediaFailures.length > 0
      ? { assistantMediaFailures, assistantMediaFailureSources: failureSources }
      : {}),
  });
}

export function createReplyMediaPathNormalizer(
  params: Parameters<typeof createReplyMediaSourcePreparer>[0],
  readSource?: CapturedSessionEntryReadSource,
): (payload: ReplyPayload) => Promise<ReplyPayload> {
  const prepare = createReplyMediaSourcePreparer(params, readSource);
  return async (payload) =>
    applyPreparedReplyMedia(payload, await prepareReplyPayloadMedia([payload], prepare));
}

export type ReplyMediaContext = {
  normalizePayload: (payload: ReplyPayload) => Promise<ReplyPayload>;
};

export function createReplyMediaContext(
  params: Parameters<typeof createReplyMediaPathNormalizer>[0] & {
    mediaNormalizationOwner?: "gateway";
  },
): ReplyMediaContext {
  return {
    normalizePayload:
      params.mediaNormalizationOwner === "gateway"
        ? async (payload) => payload
        : createReplyMediaPathNormalizer(params),
  };
}
