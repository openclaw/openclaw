import fs from "node:fs/promises";
import path from "node:path";
import { assertNoWindowsNetworkPath, safeFileURLToPath } from "@openclaw/fs-safe/advanced";
import {
  MAX_AUDIO_BYTES,
  MAX_VIDEO_BYTES,
  isNativeAudioMime,
} from "@openclaw/media-core/constants";
import { normalizeMimeType } from "@openclaw/media-core/mime";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  isMediaUserMessage,
  type ModelInputContent,
  type ProviderContext,
} from "../../../../packages/ai/src/provider-types.js";
import type { Context, ImageContent, TextContent } from "../../../llm/types.js";
import { DEFAULT_MEDIA_TOTAL_TIMEOUT_MS } from "../../../media/fetch.js";
import { parseInboundMediaUri } from "../../../media/inbound-media-uri.js";
import { assertLocalMediaAllowed } from "../../../media/local-media-access.js";
import {
  applyRunHydrationSuppression,
  isRecordedAudioFact,
  isImageMediaFact,
  isVideoMediaFact,
  normalizeMediaFacts,
  readRuntimePromptMediaFacts,
  readPersistedMediaFacts,
  type MediaFact,
} from "../../../media/media-facts.js";
import { resolveMediaReferenceLocalPath } from "../../../media/media-reference.js";
import type { PromptImageOrderEntry } from "../../../media/prompt-image-order.js";
import { finalizeRuntimePromptImages } from "../../../media/runtime-prompt-image-provenance.js";
import {
  readInboundImageDerivative,
  writeInboundImageDerivative,
} from "../../../media/store.image-derivatives.js";
import { getMediaDir } from "../../../media/store.js";
import { loadWebMediaRaw, type WebMediaResult } from "../../../media/web-media.js";
import { findExternalContentFrames } from "../../../security/external-content.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { resolveUserPath } from "../../../utils.js";
import {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_MAX_DIMENSION_PX,
} from "../../image-sanitization.js";
import { projectReadAudio } from "../../read-audio.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createSandboxBridgeReadFile,
  resolveSandboxedBridgeMediaPath,
} from "../../sandbox-media-paths.js";
import type { SandboxFsBridge } from "../../sandbox/fs-bridge.js";
import { getSandboxStart } from "../../sandbox/starting-context.js";
import {
  type ImageOmissionReason,
  MAX_IMAGE_INPUT_BYTES,
  sanitizeImageBlocks,
} from "../../tool-images.js";
import { prepareVideoView } from "../../tools/video-view-tool.js";
import { getAgentWorkspaceAccess } from "../../workspace-access.js";
import { log } from "../logger.js";
import {
  audioUploadText,
  mediaFactToImageRef,
  isOpenClawCliImageCachePath,
  resolveMediaFactLocalRef,
  type MediaFileRef,
  type MediaImageRef,
} from "./images.media-refs.js";
import { resolvePromptImageDecisions } from "./prompt-image-decisions.js";
import {
  type ImageFactIndex,
  type MediaImageLayout,
  readPersistedImageBlockFactIndexes,
  readPersistedMediaImageLayout,
} from "./prompt-image-metadata.js";

export { hasHydratableMediaImages } from "./images.media-refs.js";

const IMAGE_EXTENSION_PATTERN = "png|jpg|jpeg|gif|webp|bmp|tiff|tif|heic|heif";
const FILE_URL_REGEX_SOURCE = "file://[^\\s<>\"'`\\]]+\\.(?:" + IMAGE_EXTENSION_PATTERN + ")";
const WINDOWS_DRIVE_PATH_REGEX_SOURCE =
  "(?:^|\\s|[\"'`(])([A-Za-z]:[\\\\/][^\\s\"'`()\\[\\]]*\\.(?:" + IMAGE_EXTENSION_PATTERN + "))";
const PATH_REGEX_SOURCE =
  "(?:^|\\s|[\"'`(])((\\.\\.?/|[~/])[^\\s\"'`()\\[\\]]*\\.(?:" + IMAGE_EXTENSION_PATTERN + "))";
const FILE_URL_PATTERN = new RegExp(FILE_URL_REGEX_SOURCE, "gi");
const WINDOWS_DRIVE_PATH_PATTERN = new RegExp(WINDOWS_DRIVE_PATH_REGEX_SOURCE, "gi");
const PATH_PATTERN = new RegExp(PATH_REGEX_SOURCE, "gi");
const LEGACY_ATTACHMENT_MARKER_PATTERN =
  /\[(?:media attached(?:\s+\d+\/\d+)?:|Image:\s*source:)\s*[^\]]+\]/gi;

function normalizeRefForDedupe(raw: string): string {
  const projected =
    process.platform === "darwin" && raw.startsWith("/private/var/")
      ? raw.slice("/private".length)
      : raw;
  return process.platform === "win32" ? normalizeLowercaseStringOrEmpty(projected) : projected;
}

type PromptImageEntry = {
  image: ImageContent;
  factIndex: ImageFactIndex;
  derivative?: true;
  managedId?: string;
};

function managedInboundMediaId(source: string): string | undefined {
  try {
    return parseInboundMediaUri(source)?.id;
  } catch {
    return undefined;
  }
}

export function detectImageReferences(prompt: string): MediaFileRef[] {
  const refs: MediaFileRef[] = [];
  const seen = new Set<string>();
  let ownText = prompt;
  for (const { start, end } of findExternalContentFrames(prompt)) {
    ownText = ownText.slice(0, start) + " ".repeat(end - start) + ownText.slice(end);
  }
  const pathPrompt = ownText.replace(LEGACY_ATTACHMENT_MARKER_PATTERN, (marker) =>
    " ".repeat(marker.length),
  );

  const addPathRef = (raw: string, fileUrl: boolean) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    if (!fileUrl && !path.extname(trimmed)) {
      return;
    }
    let resolved = trimmed;
    try {
      if (fileUrl) {
        resolved = safeFileURLToPath(trimmed);
      } else {
        assertNoWindowsNetworkPath(trimmed, "Image path");
      }
    } catch {
      return;
    }
    if (!fileUrl && trimmed.startsWith("~")) {
      resolved = resolveUserPath(trimmed);
    }
    const dedupeKey = normalizeRefForDedupe(resolved);
    if (seen.has(dedupeKey) || isOpenClawCliImageCachePath(resolved)) {
      return;
    }
    seen.add(dedupeKey);
    refs.push({ raw: trimmed, type: "path", resolved });
  };

  for (const [pattern, group, fileUrl] of [
    [FILE_URL_PATTERN, 0, true],
    [WINDOWS_DRIVE_PATH_PATTERN, 1, false],
    [PATH_PATTERN, 1, false],
  ] as const) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(pathPrompt)) !== null) {
      if (match[group]) {
        addPathRef(match[group], fileUrl);
      }
    }
  }

  return refs;
}

function applySandboxStagedImagePaths(
  selected: MediaFact[],
  attemptMedia: readonly MediaFact[] | undefined,
): MediaFact[] {
  const stagedByUrl = new Map<string, string>();
  for (const fact of attemptMedia ?? []) {
    if (fact.staged === true && fact.path && fact.url?.startsWith("media://")) {
      stagedByUrl.set(fact.url, fact.path);
    }
  }
  if (stagedByUrl.size === 0) {
    return selected;
  }
  return selected.map((fact) => {
    const stagedPath = fact.url ? stagedByUrl.get(fact.url) : undefined;
    if (!stagedPath || fact.hydrationSuppressed === true) {
      return fact;
    }
    return { ...fact, path: stagedPath, staged: true };
  });
}

function refDedupeKey(ref: MediaFileRef, workspaceDir?: string): string {
  const resolved =
    ref.type === "path" && workspaceDir && !path.isAbsolute(ref.resolved)
      ? path.resolve(workspaceDir, ref.resolved)
      : ref.resolved;
  return `${ref.type}\0${normalizeRefForDedupe(resolved)}`;
}

function rawAliasDedupeKey(alias: string): string | undefined {
  return path.isAbsolute(alias) ||
    /^[A-Za-z]:[\\/]/.test(alias) ||
    /^[a-z][a-z0-9+.-]*:/i.test(alias)
    ? normalizeRefForDedupe(alias)
    : undefined;
}

const MEDIA_LOAD_REASON_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function describeMediaLoadFailure(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const code = "code" in current ? current.code : undefined;
    if (typeof code === "string" && MEDIA_LOAD_REASON_PATTERN.test(code)) {
      return code;
    }
    current = current.cause;
  }
  return error instanceof Error && MEDIA_LOAD_REASON_PATTERN.test(error.name)
    ? error.name
    : "unknown";
}

// Size limits arrive as a coded error, or as a RangeError from the local sandbox bridge.
function isMediaSizeLimitFailure(error: unknown): boolean {
  return (
    describeMediaLoadFailure(error) === "too-large" ||
    (error instanceof RangeError && /^File exceeds \d+ bytes$/.test(error.message))
  );
}

async function openMediaReadScope(
  ref: MediaFileRef,
  options: PromptMediaOptions,
  attachment: boolean,
) {
  options.signal?.throwIfAborted();
  const gatewayAttachment =
    attachment &&
    Boolean(
      ref.type === "media-uri" ||
      getAgentWorkspaceAccess(
        options.agentWorkspaceDir ?? options.workspaceDir,
        "prepareTurnAttachments",
      )?.prepareTurnAttachments,
    );
  const sandbox = gatewayAttachment ? undefined : options.sandbox;
  if (sandbox) {
    await getSandboxStart(sandbox.bridge)?.(options.signal);
  }
  return { gatewayAttachment, sandbox };
}

async function resolveMediaReadTarget(
  ref: MediaFileRef & { workspaceDir?: string },
  options: PromptMediaOptions,
  label: string,
  { gatewayAttachment, sandbox }: Awaited<ReturnType<typeof openMediaReadScope>>,
) {
  let targetPath = ref.resolved;

  if (!sandbox) {
    targetPath = await resolveMediaReferenceLocalPath(targetPath);
  }

  if (sandbox) {
    try {
      const resolved = await resolveSandboxedBridgeMediaPath({
        sandbox: {
          ...sandbox,
          workspaceOnly: options.workspaceOnly,
        },
        mediaPath: targetPath,
        inboundFallbackDir: "media/inbound",
        signal: options.signal,
      });
      targetPath = resolved.resolved;
    } catch (error) {
      options.signal?.throwIfAborted();
      const detail = error instanceof Error ? error.message : "";
      const reason = detail.startsWith("Sandbox media reference is not staged:")
        ? "not-staged"
        : /escapes|outside|not within/i.test(detail)
          ? "outside-workspace"
          : "invalid-path";
      const pathClass = targetPath.startsWith("media://")
        ? "managed-media"
        : path.isAbsolute(targetPath)
          ? "absolute"
          : "relative";
      log.warn(`${label}: sandbox validation failed (reason=${reason}, pathClass=${pathClass})`);
      return null;
    }
  } else if (!path.isAbsolute(targetPath)) {
    targetPath = path.resolve(ref.workspaceDir ?? options.workspaceDir, targetPath);
  }

  const localRoots = sandbox
    ? undefined
    : gatewayAttachment
      ? [getMediaDir()]
      : ((typeof options.localRoots === "function" ? options.localRoots() : options.localRoots) ??
        (options.workspaceOnly ? [options.workspaceDir] : undefined));
  return { targetPath, localRoots };
}

async function isMediaRefReadable(
  ref: MediaFileRef & { workspaceDir?: string },
  options: PromptMediaOptions,
  label: string,
): Promise<boolean> {
  try {
    const scope = await openMediaReadScope(ref, options, true);
    const target = await resolveMediaReadTarget(ref, options, label, scope);
    if (!target) {
      return false;
    }
    const { sandbox } = scope;
    const { targetPath, localRoots } = target;
    if (sandbox) {
      const stat = await sandbox.bridge.stat({
        filePath: targetPath,
        cwd: sandbox.root,
        signal: options.signal,
      });
      return stat?.type === "file";
    }
    await assertLocalMediaAllowed(targetPath, localRoots);
    return (await fs.stat(targetPath)).isFile();
  } catch {
    options.signal?.throwIfAborted();
    return false;
  }
}

async function loadMediaFromRef(
  ref: MediaFileRef & { workspaceDir?: string },
  options: PromptMediaOptions,
  label: string,
  attachment = false,
  onFailure?: (error: unknown) => void,
): Promise<WebMediaResult | null> {
  const scope = await openMediaReadScope(ref, options, attachment);
  const { sandbox } = scope;
  try {
    const target = await resolveMediaReadTarget(ref, options, label, scope);
    if (!target) {
      return null;
    }
    const { targetPath, localRoots } = target;
    const media = sandbox
      ? await loadWebMediaRaw(targetPath, {
          maxBytes: options.maxBytes,
          sandboxValidated: true,
          readFile: createSandboxBridgeReadFile({ sandbox, signal: options.signal }),
        })
      : await loadWebMediaRaw(
          targetPath,
          localRoots
            ? {
                maxBytes: options.maxBytes,
                localRoots,
                bodyTimeoutMs: DEFAULT_MEDIA_TOTAL_TIMEOUT_MS,
              }
            : { maxBytes: options.maxBytes, bodyTimeoutMs: DEFAULT_MEDIA_TOTAL_TIMEOUT_MS },
        );

    options.signal?.throwIfAborted();
    return media;
  } catch (error) {
    options.signal?.throwIfAborted();
    onFailure?.(error);
    log.warn(
      `${label}: failed to load (reason=${describeMediaLoadFailure(error)}, ref=${ref.type})`,
    );
    return null;
  }
}

type PromptImageFailureReason = ImageOmissionReason | "no image available from source";

export async function detectAndLoadPromptImages(
  params: Omit<PromptMediaOptions, "provider" | "signal" | "onCurrentTurnImageFailure"> & {
    prompt: string;
    userTurnTranscriptRecorder?: Pick<UserTurnTranscriptRecorder, "resolveMessage">;
    media?: readonly MediaFact[];
    existingImages?: ImageContent[];
    existingImageFactIndexes?: readonly ImageFactIndex[];
    imageOrder?: PromptImageOrderEntry[];
    mediaImageLayout?: MediaImageLayout;
  },
  signal?: AbortSignal,
): Promise<{
  images: ImageContent[];
  imageFactIndexes: ImageFactIndex[];
  detectedRefs: MediaFileRef[];
  failedMediaCount: number;
  failedMediaReasons?: PromptImageFailureReason[];
  loadedCount: number;
  skippedCount: number;
}> {
  signal?.throwIfAborted();
  const counts = { failedMediaCount: 0, loadedCount: 0, skippedCount: 0 };
  if (!params.model.input?.includes("image")) {
    return {
      images: [],
      imageFactIndexes: [],
      detectedRefs: [],
      ...counts,
    };
  }
  const message = await params.userTurnTranscriptRecorder?.resolveMessage();
  const recordedMedia = message ? readPersistedMediaFacts(message) : undefined;
  const media = applySandboxStagedImagePaths(
    normalizeMediaFacts(
      recordedMedia ? applyRunHydrationSuppression(recordedMedia, params.media) : params.media,
    ),
    params.sandbox ? params.media : undefined,
  );
  const mediaImageLayout =
    (message ? readPersistedMediaImageLayout(message) : undefined) ?? params.mediaImageLayout;
  const omittedFactIndexes = new Set(mediaImageLayout?.suppressedFactIndexes ?? []);
  const hydrationSuppressedFactIndexes = new Set(
    media.flatMap((fact, index) => (fact.hydrationSuppressed === true ? [index] : [])),
  );
  const suppressed = new Set([...omittedFactIndexes, ...hydrationSuppressedFactIndexes]);
  const imageFactIndexes = media.flatMap((fact, factIndex) =>
    isImageMediaFact(fact) && !suppressed.has(factIndex) ? [factIndex] : [],
  );
  const refs = media.map(mediaFactToImageRef).filter((ref): ref is MediaImageRef => Boolean(ref));
  const refsByFact = new Map(refs.map((ref) => [ref.factIndex, ref]));
  const inferredSlots = (() => {
    if (params.imageOrder?.length === imageFactIndexes.length) {
      return params.imageOrder.map((kind, index) => ({
        kind,
        factIndex: imageFactIndexes[index],
      }));
    }
    if (params.imageOrder?.length) {
      const pending = [...imageFactIndexes];
      return [
        ...params.imageOrder.map((kind) => ({
          kind,
          ...(kind === "offloaded" && pending.length ? { factIndex: pending.shift() } : {}),
        })),
        ...pending.map((factIndex) => ({ kind: "offloaded" as const, factIndex })),
      ];
    }
    return imageFactIndexes.map((factIndex, imageIndex) => ({
      factIndex,
      kind:
        !media[factIndex]?.path &&
        !media[factIndex]?.url &&
        imageIndex < (params.existingImages?.length ?? 0)
          ? ("inline" as const)
          : ("offloaded" as const),
    }));
  })();
  // Hydration suppression only blocks reloading a fact from its source; inline
  // slots keep replaying already-persisted image blocks. Explicit layout
  // omissions drop the slot entirely.
  const slots = mediaImageLayout?.slots.length
    ? mediaImageLayout.slots.filter(
        (slot) =>
          slot.factIndex === undefined ||
          (!omittedFactIndexes.has(slot.factIndex) &&
            !(slot.kind === "offloaded" && hydrationSuppressedFactIndexes.has(slot.factIndex))),
      )
    : inferredSlots;
  const layoutInlineIndexes = (mediaImageLayout?.slots ?? slots).flatMap((slot) =>
    slot.kind === "inline" ? [slot.factIndex ?? null] : [],
  );
  const existingIndexes =
    (message ? readPersistedImageBlockFactIndexes(message) : undefined) ??
    params.existingImageFactIndexes ??
    (layoutInlineIndexes.length === (params.existingImages?.length ?? 0)
      ? layoutInlineIndexes
      : params.existingImages?.map(() => null));
  const unusedExisting = (params.existingImages ?? [])
    .map((image, index) => ({
      image,
      factIndex: existingIndexes?.[index] ?? null,
    }))
    .filter((entry) => entry.factIndex === null || !omittedFactIndexes.has(entry.factIndex));
  const takeExisting = (
    factIndex: number | undefined,
    allowUnowned: boolean,
  ): PromptImageEntry | undefined => {
    const exact = unusedExisting.findIndex((entry) => entry.factIndex === factIndex);
    const index =
      exact >= 0
        ? exact
        : allowUnowned
          ? unusedExisting.findIndex((entry) => entry.factIndex === null)
          : -1;
    return index >= 0 ? unusedExisting.splice(index, 1)[0] : undefined;
  };
  const attachmentRefs = slots.flatMap((slot) =>
    slot.kind === "offloaded" && slot.factIndex !== undefined
      ? (refsByFact.get(slot.factIndex) ?? [])
      : [],
  );
  const attachmentKeys = new Set(
    attachmentRefs.map((ref) => refDedupeKey(ref, ref.workspaceDir ?? params.workspaceDir)),
  );
  const attachmentRawKeys = new Set(
    attachmentRefs.flatMap((ref) => ref.aliases.flatMap((alias) => rawAliasDedupeKey(alias) ?? [])),
  );
  const promptRefs = detectImageReferences(params.prompt).filter(
    (ref) =>
      !attachmentRawKeys.has(rawAliasDedupeKey(ref.raw) ?? "") &&
      !attachmentKeys.has(refDedupeKey(ref, params.workspaceDir)),
  );
  const detectedRefs = [
    ...refs.flatMap(({ detect, hydrate, raw, type, resolved }) =>
      detect !== false &&
      (hydrate || (!resolved.startsWith("http://") && !resolved.startsWith("https://")))
        ? [{ raw, type, resolved }]
        : [],
    ),
    ...promptRefs,
  ];
  const loadRef = async (ref: MediaFileRef & { workspaceDir?: string }, attachment = false) => {
    const loadedMedia = await loadMediaFromRef(
      ref,
      { ...params, maxBytes: MAX_IMAGE_INPUT_BYTES, signal },
      "Native image",
      attachment,
    );
    if (!loadedMedia || loadedMedia.kind !== "image") {
      counts.skippedCount++;
      return null;
    }
    const image: ImageContent = {
      type: "image",
      data: loadedMedia.buffer.toString("base64"),
      mimeType: loadedMedia.contentType ?? "image/jpeg",
    };
    counts.loadedCount++;
    return image;
  };
  const derivativeVariant = `${params.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX}x${params.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES}`;
  const promptImages: PromptImageEntry[] = [];
  const failedMediaReasons = new Set<PromptImageFailureReason>();
  for (const slot of slots) {
    signal?.throwIfAborted();
    const ref = slot.factIndex === undefined ? undefined : refsByFact.get(slot.factIndex);
    const managedId =
      ref?.hydrate && ref.type === "media-uri" ? managedInboundMediaId(ref.resolved) : undefined;
    const derivative = managedId
      ? await readInboundImageDerivative(managedId, derivativeVariant).catch(() => undefined)
      : undefined;
    const existing = takeExisting(slot.factIndex, slot.kind === "inline");
    if (derivative && ref) {
      promptImages.push({
        image: { type: "image", data: derivative.toString("base64"), mimeType: "image/jpeg" },
        factIndex: ref.factIndex,
        derivative: true,
      });
      counts.loadedCount++;
      continue;
    }
    if (existing) {
      promptImages.push(existing);
      continue;
    }
    const image = ref?.hydrate ? await loadRef(ref, true) : null;
    if ((ref?.hydrate || slot.kind === "inline") && !image) {
      counts.failedMediaCount++;
      failedMediaReasons.add("no image available from source");
    }
    if (image) {
      promptImages.push({ image, factIndex: ref?.factIndex ?? null, managedId });
    }
  }
  promptImages.push(...unusedExisting);
  for (const ref of promptRefs) {
    const image = await loadRef(ref);
    if (image) {
      promptImages.push({ image, factIndex: null });
    }
  }
  const imageSanitization = {
    maxBytes: params.maxBytes,
    maxDimensionPx: params.maxDimensionPx,
    verifyDecodability: true,
  };
  const structuredImageSanitization = {
    ...imageSanitization,
    onOmission: (reason: ImageOmissionReason) => failedMediaReasons.add(reason),
  };
  const sanitized: PromptImageEntry[] = [];
  let dropped = 0;
  for (const entry of promptImages) {
    signal?.throwIfAborted();
    if (entry.derivative) {
      sanitized.push({ image: entry.image, factIndex: entry.factIndex });
      continue;
    }
    const result = await sanitizeImageBlocks(
      [entry.image],
      "prompt:images",
      entry.factIndex === null ? imageSanitization : structuredImageSanitization,
    );
    const image = result.images[0];
    if (image) {
      sanitized.push({
        image: { type: "image", data: image.data, mimeType: image.mimeType },
        factIndex: entry.factIndex,
      });
      if (entry.managedId && image.mimeType === "image/jpeg" && image.data !== entry.image.data) {
        await writeInboundImageDerivative(
          entry.managedId,
          derivativeVariant,
          Buffer.from(image.data, "base64"),
        ).catch((error: unknown) => {
          log.warn(`Native image: could not store a resized copy: ${String(error)}`);
        });
      }
    }
    dropped += result.dropped;
    if (result.dropped > 0 && entry.factIndex !== null) {
      counts.failedMediaCount++;
    }
  }
  if (dropped > 0) {
    log.warn(`Native image: dropped ${dropped} image(s) after sanitization (prompt:images).`);
  }

  return {
    ...finalizeRuntimePromptImages(sanitized),
    ...(failedMediaReasons.size ? { failedMediaReasons: [...failedMediaReasons] } : {}),
    detectedRefs,
    ...counts,
  };
}

export function formatPromptImageHydrationError(
  result: { failedMediaCount: number; failedMediaReasons?: PromptImageFailureReason[] },
  input: "plugin harness" | "CLI",
): string {
  const reasons = result.failedMediaReasons?.join(", ");
  return `failed to hydrate ${result.failedMediaCount} structured image attachment(s) for ${input} input${reasons ? ` (${reasons})` : ""}`;
}

type PromptMediaOptions = {
  workspaceDir: string;
  agentWorkspaceDir?: string;
  model: { input?: string[] };
  maxBytes?: number;
  maxDimensionPx?: number;
  workspaceOnly?: boolean;
  localRoots?: readonly string[] | (() => readonly string[]);
  sandbox?: { root: string; bridge: SandboxFsBridge };
  provider?: boolean;
  supportsNativeAudio?: boolean;
  preserveAudioHistory?: boolean;
  supportsNativeVideo?: boolean;
  videoViewOwner?: AbortSignal;
  videoView?: ReturnType<typeof prepareVideoView>;
  signal?: AbortSignal;
  onCurrentTurnImageFailure?: (count: number) => void;
  imageSessionKey?: string;
};

export function buildPromptImageFailureNotice(count: number): string {
  return `System note: ${count} image attachment${count === 1 ? "" : "s"} could not be loaded; their image contents are unavailable. Tell the user and ask them to resend ${count === 1 ? "the image" : "the images"}; do not claim inspection.`;
}

const VIDEO_OMISSION = {
  unsupported: "(video omitted: provider does not support native video)",
  unavailable: "(video omitted: source unavailable)",
  invalid: "(video omitted: invalid video MIME type)",
  limit: "(video omitted: native video byte limit exceeded)",
} as const;

const unsupportedAudio = Object.freeze({
  type: "text",
  text: "(audio omitted: model does not support audio input)",
} as const);
const unsupportedVideo = Object.freeze({ type: "text", text: VIDEO_OMISSION.unsupported } as const);

async function materializeAudioFact(
  fact: MediaFact,
  options: PromptMediaOptions,
  budget: { remaining: number },
  current: boolean,
): Promise<ModelInputContent> {
  if (!options.supportsNativeAudio) {
    const upload = audioUploadText(fact);
    if (upload) {
      return { type: "text", text: upload };
    }
    if (current) {
      throw new Error("Choose a model that accepts audio input to send this recording.");
    }
    return unsupportedAudio;
  }
  if (budget.remaining === 0 || (fact.sizeBytes ?? 0) > budget.remaining) {
    if (current) {
      throw new Error(
        "The recordings exceed the audio input limit. Send fewer recordings together.",
      );
    }
    return { type: "text", text: "(audio omitted: recording history limit reached)" };
  }
  const ref = resolveMediaFactLocalRef(fact);
  const loaded =
    ref &&
    (await loadMediaFromRef(
      { ...ref, workspaceDir: fact.workspaceDir },
      { ...options, maxBytes: budget.remaining },
      "Native audio",
      true,
    ));
  options.signal?.throwIfAborted();
  const mimeType = normalizeMimeType(loaded?.contentType);
  if (
    loaded?.kind !== "audio" ||
    loaded.buffer.length > budget.remaining ||
    !isNativeAudioMime(mimeType)
  ) {
    if (current) {
      throw new Error(
        fact.audioUpload
          ? "This upload is unavailable. Attach the original audio file again."
          : "Unable to load the recording. Choose Record audio to record a new clip, then send it again.",
      );
    }
    return { type: "text", text: "(audio omitted: recording unavailable)" };
  }
  budget.remaining -= loaded.buffer.length;
  return { type: "audio", data: loaded.buffer.toString("base64"), mimeType };
}

export async function materializeCurrentInputAudio(
  media: readonly MediaFact[],
  options: Omit<PromptMediaOptions, "model" | "provider" | "supportsNativeAudio">,
) {
  const budget = { remaining: MAX_AUDIO_BYTES };
  const clips: { mimeType: string; data: string }[] = [];
  for (const fact of media) {
    if (!fact.nativeAudio) {
      continue;
    }
    const block = await materializeAudioFact(
      fact,
      { ...options, model: {}, supportsNativeAudio: true },
      budget,
      true,
    );
    if (block.type === "audio") {
      clips.push({ mimeType: block.mimeType, data: block.data });
    }
  }
  if (!clips.length) {
    throw new Error("Unable to load the recording. Attach the original audio again.");
  }
  return clips;
}

async function materializeVideoFact(
  fact: MediaFact,
  budget: { remaining: number },
  options: PromptMediaOptions,
): Promise<ModelInputContent> {
  if ((fact.sizeBytes ?? 0) > budget.remaining) {
    return { type: "text", text: VIDEO_OMISSION.limit };
  }
  const ref = resolveMediaFactLocalRef(fact);
  const loaded = ref
    ? await loadMediaFromRef(
        { ...ref, workspaceDir: fact.workspaceDir },
        { ...options, maxBytes: budget.remaining },
        "Native video",
        true,
      )
    : null;
  if (!loaded) {
    return { type: "text", text: VIDEO_OMISSION.unavailable };
  }
  const mimeType = normalizeMimeType(loaded.contentType);
  if (loaded.kind !== "video" || !mimeType?.startsWith("video/")) {
    return { type: "text", text: VIDEO_OMISSION.invalid };
  }
  if (loaded.buffer.length > budget.remaining) {
    return { type: "text", text: VIDEO_OMISSION.limit };
  }
  budget.remaining -= loaded.buffer.length;
  return { type: "video", data: loaded.buffer.toString("base64"), mimeType };
}

async function materializePromptMediaMessages(
  messages: AgentMessage[],
  options: PromptMediaOptions,
  reserveReadAudio?: (budget: { remaining: number }) => void,
): Promise<AgentMessage[]> {
  let beforeHistory = reserveReadAudio;
  let hydrated: AgentMessage[] | undefined;
  const videoBudget = { remaining: MAX_VIDEO_BYTES };
  const audioBudget = { remaining: MAX_AUDIO_BYTES };
  const activeUserIndex = messages.findLastIndex(isMediaUserMessage);
  const newestFirst = options.provider && options.supportsNativeAudio;
  for (let offset = 0; offset < messages.length; offset++) {
    const index = newestFirst ? messages.length - 1 - offset : offset;
    if (beforeHistory && !options.preserveAudioHistory && index < activeUserIndex) {
      beforeHistory(audioBudget);
      beforeHistory = undefined;
    }
    const message = messages[index];
    if (message?.role !== "user") {
      continue;
    }
    const runtimeMedia = readRuntimePromptMediaFacts(message);
    const meta = Reflect.get(message, "__openclaw");
    const resolvedMedia = runtimeMedia ?? readPersistedMediaFacts(message) ?? [];
    const mediaImageLayout = readPersistedMediaImageLayout(message);
    if (!resolvedMedia.length) {
      continue;
    }
    const content = Array.isArray(message.content)
      ? message.content
      : [{ type: "text" as const, text: message.content }];
    const existingImages = content.filter((block): block is ImageContent => block.type === "image");
    const load = (media: readonly MediaFact[], inlineImages: ImageContent[]) =>
      detectAndLoadPromptImages(
        {
          ...options,
          prompt: "",
          media,
          existingImages: inlineImages,
          existingImageFactIndexes: readPersistedImageBlockFactIndexes(message),
          mediaImageLayout,
        },
        options.signal,
      );
    const result = !options.model.input?.includes("image")
      ? { images: [], imageFactIndexes: [], failedMediaCount: 0 }
      : options.imageSessionKey &&
          (existingImages.length > 0 || resolvedMedia.some(isImageMediaFact))
        ? await resolvePromptImageDecisions({
            sessionKey: options.imageSessionKey,
            message,
            messageIndex: index,
            media: resolvedMedia,
            existingImages,
            load,
          })
        : await load(resolvedMedia, existingImages);
    const { images, imageFactIndexes } = result;
    const projectedContent = await (async (): Promise<ModelInputContent[]> => {
      const nativeAudio = resolvedMedia.some((fact) => fact.nativeAudio);
      const projected: ModelInputContent[] = content.filter(
        (block): block is TextContent =>
          block.type === "text" && block !== unsupportedAudio && block !== unsupportedVideo,
      );
      if (
        !options.provider &&
        !options.supportsNativeAudio &&
        resolvedMedia.some(isRecordedAudioFact)
      ) {
        projected.push(unsupportedAudio);
      }
      if (!nativeAudio && !resolvedMedia.some(isVideoMediaFact)) {
        return [...projected, ...images];
      }
      const imagesByFact = new Map<number, ImageContent[]>();
      const factlessImages: ImageContent[] = [];
      images.forEach((image, imageIndex) => {
        const factIndex = imageFactIndexes[imageIndex];
        if (factIndex == null) {
          factlessImages.push(image);
        } else {
          imagesByFact.set(factIndex, [...(imagesByFact.get(factIndex) ?? []), image]);
        }
      });
      const recordings: ModelInputContent[] = [];
      if (options.provider && nativeAudio) {
        for (let i = resolvedMedia.length - 1; i >= 0; i--) {
          const fact = resolvedMedia[i];
          if (fact?.nativeAudio) {
            recordings.push(
              await materializeAudioFact(fact, options, audioBudget, index === activeUserIndex),
            );
          }
        }
      }
      for (const [factIndex, fact] of resolvedMedia.entries()) {
        if (isImageMediaFact(fact)) {
          projected.push(...(imagesByFact.get(factIndex) ?? []));
        } else if (options.provider && fact.nativeAudio) {
          projected.push(recordings.pop()!);
        } else if (isVideoMediaFact(fact)) {
          const source = resolveMediaFactLocalRef(fact);
          const ref =
            source?.type === "path" &&
            path.dirname(source.resolved) === path.join(getMediaDir(), "inbound")
              ? resolveMediaFactLocalRef({
                  url: `media://inbound/${encodeURIComponent(path.basename(source.resolved))}`,
                })
              : source;
          const upload = resolveMediaFactLocalRef({ url: fact.url });
          const managed = [ref, upload].find((item) => item?.type === "media-uri");
          if (
            options.videoView &&
            ref &&
            managed &&
            asNonArrayRecord(meta).mediaSourceRecorded === true &&
            !fact.source &&
            (!fact.hydrationSuppressed ||
              (index === activeUserIndex &&
                [source, upload].some((item) => item?.type === "media-uri"))) &&
            !fact.unresolvedThisTurn
          ) {
            if (
              index !== activeUserIndex &&
              !(await isMediaRefReadable(
                { ...ref, workspaceDir: fact.workspaceDir },
                options,
                "Video attachment",
              ))
            ) {
              projected.push({ type: "text", text: VIDEO_OMISSION.unavailable });
              continue;
            }
            projected.push(
              options.videoView.offer(managed.resolved, async (signal) => {
                let tooLarge = false;
                const loaded = await loadMediaFromRef(
                  { ...ref, workspaceDir: fact.workspaceDir },
                  { ...options, signal, maxBytes: MAX_VIDEO_BYTES },
                  "Video attachment",
                  true,
                  (error) => {
                    tooLarge = isMediaSizeLimitFailure(error);
                  },
                );
                if (tooLarge || (loaded && loaded.buffer.length > MAX_VIDEO_BYTES)) {
                  throw new Error(
                    `Video attachment is too large. Inspection is limited to ${MAX_VIDEO_BYTES / 1024 / 1024} MiB. Attach a shorter or smaller copy.`,
                  );
                }
                if (loaded?.kind !== "video") {
                  throw new Error(
                    "Video attachment is unavailable. It may have expired or been removed. Ask the user to attach the video again.",
                  );
                }
                return loaded.buffer;
              }),
            );
            continue;
          }
          projected.push(
            options.provider && options.supportsNativeVideo !== false
              ? await materializeVideoFact(fact, videoBudget, options)
              : unsupportedVideo,
          );
        }
      }
      projected.push(...factlessImages);
      return nativeAudio
        ? projected.filter((part) => part.type !== "text" || part.text.trim())
        : projected;
    })();
    if ((options.provider || options.onCurrentTurnImageFailure) && result.failedMediaCount > 0) {
      if (index === activeUserIndex) {
        options.onCurrentTurnImageFailure?.(result.failedMediaCount);
      }
      if (
        !projectedContent.some(
          (block) =>
            block.type === "text" &&
            block.text === buildPromptImageFailureNotice(result.failedMediaCount),
        )
      ) {
        projectedContent.push({
          type: "text",
          text: buildPromptImageFailureNotice(result.failedMediaCount),
        });
      }
    }
    hydrated ??= messages.slice();
    if (options.provider) {
      hydrated[index] = {
        role: "user",
        content: projectedContent,
        timestamp: message.timestamp,
        ...(message.runtimeContextCarrier ? { runtimeContextCarrier: true } : {}),
        ...(message.runtimeContextCarrierRetained !== undefined
          ? { runtimeContextCarrierRetained: message.runtimeContextCarrierRetained }
          : {}),
      } as ProviderContext["messages"][number] as AgentMessage;
      continue;
    }
    const nextMeta = { ...asNonArrayRecord(meta) };
    if (result.images.length > 0) {
      nextMeta.mediaImageBlockFactIndexes = result.imageFactIndexes;
    } else {
      delete nextMeta.mediaImageBlockFactIndexes;
    }
    const hydratedMessage = {
      ...message,
      content: projectedContent,
    } as AgentMessage;
    if (Object.keys(nextMeta).length > 0) {
      Reflect.set(hydratedMessage, "__openclaw", nextMeta);
    } else {
      Reflect.deleteProperty(hydratedMessage, "__openclaw");
    }
    hydrated[index] = hydratedMessage;
  }
  beforeHistory?.(audioBudget);
  return hydrated ?? messages;
}

export async function hydratePromptMediaMessages(
  messages: AgentMessage[],
  options: Omit<PromptMediaOptions, "provider">,
): Promise<AgentMessage[]> {
  return await materializePromptMediaMessages(messages, options);
}

export async function materializeProviderContext(
  params: Omit<PromptMediaOptions, "provider" | "model" | "maxBytes"> & {
    context: Context;
    readAudioOwner?: AbortSignal;
    inputTransforms?: Parameters<typeof projectReadAudio>[3];
  },
): Promise<ProviderContext> {
  // Synthetic recordings belong to one projection, never to its input history.
  const isRecording = (message: Context["messages"][number]) =>
    message.role === "user" &&
    message.synthetic &&
    "readAudio" in message &&
    message.readAudio === true;
  const input = params.context;
  const lastRecording = input.messages.findLastIndex(isRecording);
  const owner = params.supportsNativeAudio && params.readAudioOwner;
  const videoView =
    params.videoViewOwner &&
    params.supportsNativeVideo !== true &&
    params.context.tools?.some((tool) => tool.name === "video_view")
      ? prepareVideoView(params.videoViewOwner, Boolean(owner))
      : undefined;
  let insertions: ReturnType<typeof projectReadAudio>;
  const messages = await materializePromptMediaMessages(
    input.messages as AgentMessage[],
    {
      ...params,
      videoView,
      model: { input: ["text", "image"] },
      provider: true,
    },
    owner
      ? (budget) => {
          insertions = projectReadAudio(
            input,
            owner,
            budget,
            params.inputTransforms,
            params.preserveAudioHistory,
            lastRecording + 1,
          );
        }
      : undefined,
  );
  params.signal?.throwIfAborted();
  const context: ProviderContext =
    messages === input.messages ? input : ({ ...input, messages } as ProviderContext);
  if (!insertions && lastRecording < 0) {
    return context;
  }
  const projected: ProviderContext["messages"] = [];
  for (const [index, message] of context.messages.entries()) {
    if (lastRecording >= 0 && isRecording(input.messages[index]!)) {
      continue;
    }
    projected.push(message);
    const recording = insertions?.get(index);
    if (recording) {
      projected.push(recording);
    }
  }
  return { ...context, messages: projected };
}
