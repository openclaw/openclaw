import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ImageContent } from "../../llm/types.js";
import { prepareFileContextFromMedia } from "../../media-understanding/file-context.js";
import {
  isImageMediaFact,
  readPersistedMediaFacts,
  type MediaFact,
} from "../../media/media-facts.js";
import { readPersistedMediaImageLayout } from "../../media/prompt-image-input.js";
import { sessionMediaLocalRoots } from "../../media/session-media-local-roots.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import {
  detectAndLoadPromptImages,
  materializeCurrentInputAudio,
} from "../embedded-agent-runner/run/images.js";
import { readPersistedImageBlockFactIndexes } from "../embedded-agent-runner/run/prompt-image-metadata.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.js";
import { resolveSessionPermissionCoreToolPolicy } from "../session-permission-exec-mode.js";
import { sanitizeImageBlocks } from "../tool-images.js";
import type { AgentHarnessContextMedia } from "./host-capability-types.js";

type HarnessMediaScope = Omit<
  Parameters<typeof prepareHarnessContextMedia>[0],
  "maxChars" | "message" | "assertCurrent"
>;

function harnessMediaRoots(params: HarnessMediaScope) {
  return params.workspaceOnly
    ? undefined
    : sessionMediaLocalRoots({
        cfg: params.config,
        agentId: params.agentId,
        sessionWorkspaceDir: params.workspaceDir,
        sessionOnly:
          params.permissionMode !== undefined &&
          resolveSessionPermissionCoreToolPolicy({ mode: params.permissionMode }).workspaceOnly,
      });
}

export function prepareHarnessInputAudio(
  params: HarnessMediaScope & { media: readonly MediaFact[] },
) {
  return materializeCurrentInputAudio(params.media, {
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    localRoots: harnessMediaRoots(params),
    workspaceOnly: params.workspaceOnly,
    sandbox: params.sandbox,
    signal: params.signal,
  });
}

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
  workspaceOnly: boolean;
  permissionMode?: EmbeddedRunAttemptParams["permissionMode"];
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
  const { workspaceOnly } = params;
  const inlineFactIndexes = readPersistedImageBlockFactIndexes(message);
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
    localRoots: harnessMediaRoots(params),
    sandbox: params.sandbox,
    ...limits,
  });
  params.assertCurrent();
  const entries = rawImages.images.map((image, index) => ({
    image,
    sourceIndex: rawImages.imageFactIndexes[index] ?? media.length + index,
  }));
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
      .toSorted((left, right) => left.sourceIndex - right.sourceIndex)
      .map(({ image }) => image),
  };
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
  const { readManagedOutgoingContextImages } =
    await import("../../gateway/managed-image-attachments.js");
  params.assertCurrent();
  const originals = readManagedOutgoingContextImages({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    idempotencyKey,
    artifactIds: blocks.flatMap((block) =>
      typeof block.artifactId === "string" ? [block.artifactId] : [],
    ),
    maxBytes: MAX_IMAGE_BYTES,
    assertCurrent: params.assertCurrent,
  });
  const images: ImageContent[] = [];
  for await (const { buffer, mimeType } of originals) {
    params.assertCurrent();
    images.push({ type: "image", data: buffer.toString("base64"), mimeType });
  }
  const sanitized = await sanitizeImageBlocks(images, "context:assistant", {
    ...resolveImageSanitizationLimits(params.config),
    maxBytes: MAX_IMAGE_BYTES,
  });
  params.assertCurrent();
  const failed = blocks.length - sanitized.images.length;
  return {
    ...(failed
      ? {
          text: `[${failed} referenced image${failed === 1 ? "" : "s"} not included in this context]`,
        }
      : {}),
    images: sanitized.images,
  };
}
