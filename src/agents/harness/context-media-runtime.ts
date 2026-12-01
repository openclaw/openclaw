import path from "node:path";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ImageContent } from "../../llm/types.js";
import { prepareFileContextFromMedia } from "../../media-understanding/file-context.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { isImageMediaFact, readPersistedMediaFacts } from "../../media/media-facts.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import { detectAndLoadPromptImages } from "../embedded-agent-runner/run/images.js";
import {
  readPersistedImageBlockFactIndexes,
  readPersistedMediaImageLayout,
} from "../embedded-agent-runner/run/prompt-image-metadata.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import { sanitizeImageBlocks } from "../tool-images.js";
import type { AgentHarnessContextMedia } from "./host-capability-types.js";

/** Restores model input without changing the canonical source row or invoking channel delivery. */
export async function prepareHarnessContextMedia(params: {
  message: AgentMessage;
  maxChars: number;
  config?: OpenClawConfig;
  workspaceDir: string;
  agentWorkspaceDir?: string;
  modelInput: string[];
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  channelId?: string;
  accountId?: string;
  /** Whether the attempt's prepared filesystem policy is Full access; omitted keeps session roots. */
  fullAccess?: boolean;
  sandbox?: { root: string; bridge: SandboxFsBridge };
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<AgentHarnessContextMedia> {
  params.assertCurrent();
  if (
    (params.message.role !== "user" && params.message.role !== "assistant") ||
    isTranscriptOnlyOpenClawAssistantMessage(params.message) ||
    params.maxChars < 0
  ) {
    return { images: [] };
  }
  if (!Number.isFinite(params.maxChars)) {
    throw new Error("Context media requires a finite character budget");
  }
  if (params.message.role === "assistant") {
    return params.maxChars === 0 ? { images: [] } : prepareAssistantContextImages(params);
  }
  const message = params.message;
  const media = readPersistedMediaFacts(message) ?? [];
  const inlineImages = Array.isArray(message.content)
    ? message.content.flatMap((part) => (part.type === "image" ? [part] : []))
    : [];
  if (!media.length && !inlineImages.length) {
    return { images: [] };
  }
  const imageFacts = media.filter(isImageMediaFact);
  const hasImageAttachments = imageFacts.length > 0 || inlineImages.length > 0;
  const imageOnly = hasImageAttachments && imageFacts.length === media.length;
  if (params.maxChars === 0) {
    return { images: [], hasImageAttachments, imageOnly };
  }
  const files = await prepareFileContextFromMedia({
    media,
    config: params.config ?? {},
    workspaceDir: params.workspaceDir,
    channelId: params.channelId,
    accountId: params.accountId,
    maxChars: params.maxChars,
    assertCurrent: params.assertCurrent,
    signal: params.signal,
  });
  params.assertCurrent();
  const text = [files.text];
  if (hasImageAttachments) {
    text.push(buildInboundMediaNoteProjection({ media: imageFacts }).text ?? "[Image attachment]");
  }
  if (!params.modelInput.includes("image")) {
    if (hasImageAttachments || files.images.length) {
      text.push("[Attachment images omitted: this model does not support image input]");
    }
    return { text: text.filter(Boolean).join("\n\n"), images: [], hasImageAttachments, imageOnly };
  }
  const limits = { ...resolveImageSanitizationLimits(params.config), maxBytes: MAX_IMAGE_BYTES };
  const workspaceOnly = resolveEffectiveToolFsWorkspaceOnly({
    cfg: params.config,
    agentId: params.agentId,
  });
  const inlineFactIndexes = readPersistedImageBlockFactIndexes(message);
  let localRoots: readonly string[] | undefined;
  const rawImages = await detectAndLoadPromptImages({
    prompt: "",
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    model: { input: params.modelInput },
    media,
    mediaImageLayout: readPersistedMediaImageLayout(message),
    existingImages: inlineImages,
    existingImageFactIndexes: inlineFactIndexes,
    workspaceOnly,
    localRoots: workspaceOnly
      ? undefined
      : () => (localRoots ??= resolveContextMediaLocalRoots(params)),
    sandbox: params.sandbox,
    ...limits,
  });
  params.assertCurrent();
  const entries = rawImages.images.map((image, index) => ({
    image,
    sourceIndex: rawImages.imageFactIndexes[index] ?? media.length + index,
  }));
  // The loader counts failed media facts; inline-only blocks have no fact to
  // charge, so include their sanitation drops in the visible disposition too.
  const unownedInlineCount = inlineImages.filter(
    (_, index) => inlineFactIndexes?.[index] == null,
  ).length;
  const retainedUnownedCount = rawImages.imageFactIndexes.filter((index) => index === null).length;
  let failedImages =
    rawImages.failedMediaCount + Math.max(0, unownedInlineCount - retainedUnownedCount);
  for (const page of files.images) {
    params.assertCurrent();
    const sanitized = await sanitizeImageBlocks([page], "context:file", limits);
    params.assertCurrent();
    failedImages += sanitized.dropped;
    for (const image of sanitized.images) {
      entries.push({ image, sourceIndex: page.attachmentIndex });
    }
  }
  // A historical reload failure does not invalidate an earlier image answer.
  if (failedImages) {
    text.push(
      `[${failedImages} referenced image${failedImages === 1 ? "" : "s"} not included in this context]`,
    );
  }
  if (hasImageAttachments && !rawImages.images.length && !rawImages.failedMediaCount) {
    text.push("[Referenced image contents are not included in this context]");
  }
  return {
    hasImageAttachments,
    imageOnly,
    text: text.filter(Boolean).join("\n\n"),
    images: entries
      // Stable sorting retains page order within each attachment.
      .toSorted((left, right) => left.sourceIndex - right.sourceIndex)
      .map(({ image }) => image),
  };
}

/**
 * Host roots for a retained-media read. Only a Full-access attempt keeps the agent-scoped roots
 * and adds its own workspace, so a session running in a worktree still reads media retained from
 * the canonical workspace before it moved there. Any other attempt (sandboxed, workspace-confined
 * or unstated) keeps the session-scoped roots: its own workspace, without the shared one.
 */
function resolveContextMediaLocalRoots(
  params: Parameters<typeof prepareHarnessContextMedia>[0],
): readonly string[] {
  const config = params.config ?? {};
  if (params.fullAccess !== true) {
    return getAgentScopedMediaLocalRoots(config, params.agentId, params.workspaceDir);
  }
  const roots = getAgentScopedMediaLocalRoots(config, params.agentId);
  const sessionRoot = path.resolve(params.workspaceDir);
  return roots.includes(sessionRoot) ? roots : [...roots, sessionRoot];
}

async function prepareAssistantContextImages(
  params: Parameters<typeof prepareHarnessContextMedia>[0],
): Promise<{ text?: string; images: ImageContent[] }> {
  const blocks = readAssistantDisplayContent(params.message).filter(
    (block) => block.type === "image",
  );
  if (!blocks.length) {
    return { images: [] };
  }
  if (!params.modelInput.includes("image")) {
    return {
      text: "[Attachment images omitted: this model does not support image input]",
      images: [],
    };
  }
  const idempotencyKey = Reflect.get(params.message, "idempotencyKey");
  if (
    !params.agentId ||
    !params.sessionKey ||
    !params.sessionId ||
    typeof idempotencyKey !== "string" ||
    !idempotencyKey.trim()
  ) {
    return { text: "[Referenced image contents are not included in this context]", images: [] };
  }
  const { readManagedOutgoingContextImage } =
    await import("../../gateway/managed-image-attachments.js");
  params.assertCurrent();
  const images: ImageContent[] = [];
  let failed = 0;
  for (const block of blocks) {
    params.assertCurrent();
    const image =
      typeof block.artifactId === "string"
        ? await readManagedOutgoingContextImage({
            agentId: params.agentId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            idempotencyKey,
            artifactId: block.artifactId,
            maxBytes: MAX_IMAGE_BYTES,
            assertCurrent: params.assertCurrent,
          })
        : null;
    params.assertCurrent();
    if (image) {
      images.push({
        type: "image",
        data: image.buffer.toString("base64"),
        mimeType: image.mimeType,
      });
    } else {
      failed++;
    }
  }
  const sanitized = await sanitizeImageBlocks(images, "context:assistant", {
    ...resolveImageSanitizationLimits(params.config),
    maxBytes: MAX_IMAGE_BYTES,
  });
  params.assertCurrent();
  failed += sanitized.dropped;
  return {
    ...(failed
      ? {
          text: `[${failed} referenced image${failed === 1 ? "" : "s"} not included in this context]`,
        }
      : {}),
    images: sanitized.images,
  };
}
