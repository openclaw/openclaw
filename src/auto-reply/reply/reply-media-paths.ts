import path from "node:path";
import { sanitizeUntrustedFileName } from "@openclaw/fs-safe/advanced";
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
import { isPathInside } from "../../infra/path-guards.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { MediaFetchError, shouldRetryMediaFetch } from "../../media/fetch.js";
import { ImageOptimizationLimitError } from "../../media/image-optimization-error.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import { HostReadMediaTypeError, LocalMediaAccessError } from "../../media/local-media-access.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { resolveInboundMediaReference } from "../../media/media-reference.js";
import { resolveOutboundAttachmentFromUrl } from "../../media/outbound-attachment.js";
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
    } catch {
      // Fall through to path-style basename handling for malformed sources.
    }
  }
  return truncateUtf16Safe(
    sanitizeUntrustedFileName(basenameFromAnyPath(source), `Attachment ${index + 1}`),
    MAX_FAILURE_LABEL_LENGTH,
  );
}

function resolveReplyMediaFailureCode(error: unknown): ReplyMediaFailure["code"] {
  let current: unknown = error;
  // Media loaders wrap filesystem/policy errors; bound cause traversal so malformed cycles fail safe.
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (
      ((current instanceof FsSafeError || current instanceof SaveMediaSourceError) &&
        current.code === "too-large") ||
      (current instanceof MediaFetchError && current.code === "max_bytes") ||
      current instanceof ImageOptimizationLimitError
    ) {
      return "file-too-large";
    }
    if (
      ((current instanceof LocalMediaAccessError || current instanceof FsSafeError) &&
        current.code === "not-found") ||
      (current instanceof MediaFetchError && current.status === 404)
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
    ...(error instanceof MediaFetchError ? { remote: true } : {}),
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

/** Delivery facts only; contains no live reader or transcript changes. */
export type PreparedReplyMedia = readonly {
  source: string;
  outcome: PreparedReplyMediaSource | { failure: ReplyMediaFailure };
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
  /** Supplied only by the explicit current-source send owner, never by reply text. */
  htmlPublication?: "explicit";
  /** Physical remote alias of the captured logical workspace. */
  workspaceMediaRoot?: string;
  /** Streams local audio/video up to this size instead of the channel cap. */
  localMediaMaxBytes?: number;
};

export function createReplyMediaSourcePreparer(
  params: ReplyMediaSourcePreparationParams,
  readSource?: CapturedSessionEntryReadSource,
): (sources: readonly string[]) => Promise<PreparedReplyMedia> {
  // Prefer an explicit agentId so callers without a resolved sessionKey (e.g.
  // `openclaw agent --deliver` with `--reply-channel/--reply-to`) still get
  // the stricter agent-scoped file-read policy applied during staging.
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
        // A caller-held workspace reader is proof of a mounted read path; otherwise fail closed.
        workspaceAccess: params.workspaceMediaAccess?.readFile ? "ro" : "none",
      })
    : undefined;
  const persistedMediaBySource = new Map<string, Promise<{ path: string; contentType?: string }>>();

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
              // Fail closed when access metadata is absent: treat as unmounted.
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
    // A workspace path keeps its source namespace even if a link now points at managed media.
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
    const cached = persistedMediaBySource.get(cacheKey);
    if (cached) {
      return await cached;
    }
    const mediaAccess = resolveAgentScopedHostOutboundMediaAccess({
      cfg: params.cfg,
      agentId,
      workspaceDir: workspaceDir ?? params.workspaceDir,
      sessionWorkspaceDir: sessionWorkspaceDir ?? params.sessionWorkspaceDir,
      workspaceOnly: params.workspaceOnly,
      allowHostWorkspace: params.allowHostWorkspace,
      mediaSources: (await resolveSandboxWorkspace()) ? undefined : [media],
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
          // Native host media keeps the same magic-byte requirement as buffered host reads.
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
    persistedMediaBySource.set(cacheKey, persistPromise);
    return await persistPromise;
  };

  const prepareLocalReplyMedia = async (
    media: string,
    sessionWorkspaceDir?: string,
    workspaceDir?: string,
    sourceRoot?: string,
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
    // Canonical references from history must pass the same policy as their stored file.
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
    // A sandboxed session whose workspace is not mounted into the sandbox
    // (workspaceAccess "none") must not read host-workspace files through media
    // staging; the sandbox branch below owns those paths and fails closed.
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
    // Use the remote reader for relative workspace output only when sandbox policy
    // permits workspace access; otherwise keep the sandbox's fail-closed path.
    const useRemoteWorkspace =
      workspaceMounted &&
      isRelativeLocalMedia &&
      params.workspaceMediaRoot &&
      params.workspaceMediaAccess?.readFile;
    if (sandboxWorkspace && !useRemoteWorkspace) {
      // Select the namespace from the supplied spelling, before managed/temp alias resolution.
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
        // Without a mounted workspace, the session's media workspace is its sandbox,
        // never the host agent workspace.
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
        prepared.push({ source, outcome: { failure } });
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

/** Applies already-prepared bytes after final answer selection, without reopening files. */
export function applyPreparedReplyMedia(
  payload: ReplyPayload,
  prepared: PreparedReplyMedia,
): ReplyPayload {
  const mediaList = resolveSendableOutboundReplyParts(payload).mediaUrls;
  if (!mediaList.length || !prepared.length) {
    return payload;
  }
  const bySource = new Map(prepared.map(({ source, outcome }) => [source, outcome]));
  const normalizedMedia: string[] = [];
  const normalizedAttachments: NonNullable<ReplyPayload["attachments"]> = [];
  const previousSourceUrls = getReplyPayloadMetadata(payload)?.replyMediaSourceUrls;
  const sourcesByReference = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let hasTrustedLocalMedia = payload.trustedLocalMedia === true;
  const mediaFailures: ReplyMediaFailure[] = [];
  const mediaEntries = collectReplyMediaEntries(payload, mediaList);
  for (const { url: media, attachment } of mediaEntries) {
    const normalized: PreparedReplyMedia[number]["outcome"] = bySource.get(media) ?? {
      mediaUrl: media,
      trustedLocalMedia: false,
    };
    if ("failure" in normalized) {
      mediaFailures.push(normalized.failure);
      continue;
    }
    if (!normalized.mediaUrl) {
      continue;
    }
    const normalizedKey = normalizeMediaReferenceForComparison(normalized.mediaUrl);
    const sourceKey = normalizeMediaReferenceForComparison(media);
    const sourceUrls = sourcesByReference.get(normalizedKey) ?? new Set<string>();
    for (const source of previousSourceUrls?.get(sourceKey) ?? []) {
      sourceUrls.add(source);
    }
    if (normalized.mediaUrl !== media) {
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
  const text = appendReplyMediaFailures(payload.text, mediaFailures);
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
    ...(mediaFailures.length > 0 ? { assistantMediaFailures } : {}),
  });
}

export function applyReplyMediaLoadFailure(
  payload: ReplyPayload,
  source: string,
  error: unknown,
  canRetryBeforeDispatch: boolean,
): ReplyPayload {
  if (canRetryBeforeDispatch && shouldRetryMediaFetch(error)) {
    throw error;
  }
  const failure = createReplyMediaFailure(source, 0, error);
  if (
    !(error instanceof MediaFetchError) &&
    !(error instanceof LocalMediaAccessError) &&
    !(error instanceof SaveMediaSourceError) &&
    failure.code !== "file-too-large"
  ) {
    throw error;
  }
  return applyPreparedReplyMedia(payload, [{ source, outcome: { failure } }]);
}

export function createReplyMediaPathNormalizer(
  params: Parameters<typeof createReplyMediaSourcePreparer>[0],
  readSource?: CapturedSessionEntryReadSource,
): (payload: ReplyPayload) => Promise<ReplyPayload> {
  const prepare = createReplyMediaSourcePreparer(params, readSource);
  return async (payload) =>
    applyPreparedReplyMedia(
      payload,
      await prepare(resolveSendableOutboundReplyParts(payload).mediaUrls),
    );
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
