import path from "node:path";
import {
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  type MessagingToolSend,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgentHarnessToolResultTelemetry } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { RemoteWorkspaceFileReader } from "openclaw/plugin-sdk/file-access-runtime";
import {
  generatedImageAssetFromBase64,
  parseImageDataUrl,
} from "openclaw/plugin-sdk/image-generation";
import { sanitizeInlineImageDataUrl } from "openclaw/plugin-sdk/inline-image-data-url-runtime";
import { resolveGeneratedMediaMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { estimateBase64DecodedBytes } from "openclaw/plugin-sdk/media-runtime";
import {
  normalizeMediaReferenceForComparison,
  saveMediaBuffer,
} from "openclaw/plugin-sdk/media-store";
import { isRecord, readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexThreadItem, JsonObject } from "./protocol.js";
import { codexMediaContentKey, readCodexMediaContentKeys } from "./remote-workspace-media.js";

const GENERATED_IMAGE_MEDIA_SUBDIR = "tool-image-generation";
const TOOL_OUTPUT_IMAGE_MEDIA_SUBDIR = "tool-output-images";
const MAX_TOOL_OUTPUT_IMAGES = 8;

type PreparedToolOutputImage = {
  itemId: string;
  outputIds: readonly string[];
  base64: string;
  mimeType: string;
};

type GeneratedImageResult = {
  itemId: string;
  result: string;
  mimeType?: string;
  revisedPrompt?: string;
  source: "native" | "raw" | "tool-output";
};

export class CodexGeneratedMediaProjection {
  private readonly itemIds = new Set<string>();
  private generatedMediaObserved = false;
  private readonly mediaByItemId = new Map<
    string,
    { mediaUrl?: string; savedPath?: string; contentKey?: string; generated?: boolean }
  >();
  private readonly gatewayMaterializedItemIds = new Set<string>();
  private readonly pendingMaterializationsByItemId = new Map<string, Promise<void>>();
  private readonly observedToolOutputImageIds = new Set<string>();
  private readonly byteBudgetedToolOutputImageIds = new Set<string>();
  private readonly hostDynamicToolCallIds = new Set<string>();
  private readonly nativeImageViewPathById = new Map<string, string>();
  private readonly toolOutputImageItemIdsByOutputId = new Map<string, Set<string>>();
  private readonly pendingFunctionToolOutputs = new Map<
    string,
    { outputIds: readonly string[]; images: PreparedToolOutputImage[] }
  >();
  private toolOutputImageBytes = 0;

  constructor(
    private readonly config: EmbeddedRunAttemptParams["config"],
    private readonly remote?: {
      remoteWorkspaceRoot?: string;
      readFile?: RemoteWorkspaceFileReader;
      requestTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ) {}

  hasGeneratedMedia(): boolean {
    return this.generatedMediaObserved;
  }

  async recordItemIdentity(item: CodexThreadItem | undefined): Promise<void> {
    if (!item?.id) {
      return;
    }
    if (item.type === "dynamicToolCall") {
      this.hostDynamicToolCallIds.add(item.id);
      for (const [outputId, pending] of this.pendingFunctionToolOutputs) {
        if (pending.outputIds.includes(item.id)) {
          this.pendingFunctionToolOutputs.delete(outputId);
        }
      }
      return;
    }
    if (item.type !== "imageView") {
      return;
    }
    const sourcePath = readString(item, "path")?.trim();
    if (!sourcePath) {
      return;
    }
    this.nativeImageViewPathById.set(item.id, sourcePath);
    for (const itemId of this.toolOutputImageItemIdsByOutputId.get(item.id) ?? []) {
      this.mediaByItemId.set(itemId, { ...this.mediaByItemId.get(itemId), savedPath: sourcePath });
    }
    for (const [outputId, pending] of this.pendingFunctionToolOutputs) {
      if (!pending.outputIds.includes(item.id)) {
        continue;
      }
      this.pendingFunctionToolOutputs.delete(outputId);
      await this.materializePreparedToolOutputImages(pending.images, sourcePath);
    }
  }

  async recordNative(item: CodexThreadItem | undefined): Promise<void> {
    await this.recordItemIdentity(item);
    if (item?.type !== "imageGeneration") {
      return;
    }
    // Image generation is already a billable side effect even if its remote
    // artifact cannot be transferred into this gateway's media store.
    this.generatedMediaObserved = true;
    this.itemIds.add(item.id);
    const savedPath = readString(item, "savedPath")?.trim();
    if (savedPath) {
      this.mediaByItemId.set(item.id, { ...this.mediaByItemId.get(item.id), savedPath });
    }
    const result = readString(item, "result");
    if (result) {
      await this.recordImage({
        itemId: item.id,
        result,
        revisedPrompt: readString(item, "revisedPrompt"),
        source: "native",
      });
      return;
    }
    if (savedPath) {
      if (this.remote?.remoteWorkspaceRoot) {
        if (!this.remote.readFile) {
          embeddedAgentLog.warn("codex remote image has no app-server file transfer", {
            itemId: item.id,
          });
          return;
        }
        try {
          const bytes = await this.remote.readFile({
            path: savedPath,
            maxBytes: resolveGeneratedMediaMaxBytes(this.config, "image"),
            signal: this.remote.signal,
            timeoutMs: this.remote.requestTimeoutMs,
          });
          if (!bytes.length) {
            embeddedAgentLog.warn("codex remote image file returned no inline bytes", {
              itemId: item.id,
            });
            return;
          }
          await this.recordImage({
            itemId: item.id,
            result: bytes.toString("base64"),
            revisedPrompt: readString(item, "revisedPrompt"),
            source: "native",
          });
        } catch (error) {
          embeddedAgentLog.warn("codex app-server remote image file read failed", {
            itemId: item.id,
            error,
          });
        }
        return;
      }
      if (this.mediaByItemId.get(item.id)?.mediaUrl) {
        return;
      }
      const contentKeys = await readCodexMediaContentKeys(
        [savedPath],
        resolveGeneratedMediaMaxBytes(this.config, "image"),
        [path.dirname(savedPath)],
      );
      // A sibling event may have materialized this item while the file was read.
      const existing = this.mediaByItemId.get(item.id);
      if (!existing?.mediaUrl) {
        this.mediaByItemId.set(item.id, {
          ...existing,
          mediaUrl: savedPath,
          contentKey: [...contentKeys.values()][0],
          generated: true,
        });
      }
    }
  }

  async recordRaw(item: JsonObject): Promise<void> {
    const type = readString(item, "type");
    if (type === "custom_tool_call_output") {
      const outputIds = readRawToolOutputIds(item);
      if (outputIds.some((id) => this.hostDynamicToolCallIds.has(id))) {
        return;
      }
      await this.materializePreparedToolOutputImages(
        this.prepareRawToolOutputImages(item, outputIds),
      );
      return;
    }
    if (type === "function_call_output") {
      const outputIds = readRawToolOutputIds(item);
      // Function outputs also carry OpenClaw dynamic-tool results. Only a
      // correlated Codex-native imageView may promote its model input into a
      // reply attachment; unknown and explicitly host-owned calls
      // fail closed so media.outbound=false cannot be bypassed.
      if (outputIds.some((id) => this.hostDynamicToolCallIds.has(id))) {
        return;
      }
      const outputId = outputIds[0];
      if (!outputId || this.pendingFunctionToolOutputs.has(outputId)) {
        return;
      }
      const images = this.prepareRawToolOutputImages(item, outputIds);
      if (images.length === 0) {
        return;
      }
      const sourcePath = outputIds
        .map((id) => this.nativeImageViewPathById.get(id))
        .find((candidate): candidate is string => Boolean(candidate));
      if (sourcePath) {
        await this.materializePreparedToolOutputImages(images, sourcePath);
      } else {
        // Prepared bytes have already passed the same projection-wide count
        // and decoded-byte budgets as immediately materialized images. Keep
        // them only until a matching native imageView or host dynamic call
        // establishes ownership for this turn.
        this.pendingFunctionToolOutputs.set(outputId, { outputIds, images });
      }
      return;
    }
    if (type !== "image_generation_call") {
      return;
    }
    const result = readString(item, "result");
    if (!result) {
      return;
    }
    const itemId = readString(item, "id") ?? `raw-image-${this.itemIds.size}`;
    this.generatedMediaObserved = true;
    await this.recordImage({
      itemId,
      result,
      revisedPrompt: readString(item, "revised_prompt") ?? readString(item, "revisedPrompt"),
      source: "raw",
    });
  }

  private prepareRawToolOutputImages(
    item: JsonObject,
    outputIds: readonly string[],
  ): PreparedToolOutputImage[] {
    if (!Array.isArray(item.output)) {
      return [];
    }
    const outputId = outputIds[0];
    if (!outputId) {
      return [];
    }
    const images: PreparedToolOutputImage[] = [];
    const maxBytes = resolveGeneratedMediaMaxBytes(this.config, "image");
    for (const [index, content] of item.output.entries()) {
      if (!isRecord(content) || content.type !== "input_image") {
        continue;
      }
      const itemId = `${outputId}:input-image:${index}`;
      for (const identity of outputIds) {
        const itemIds = this.toolOutputImageItemIdsByOutputId.get(identity) ?? new Set<string>();
        itemIds.add(itemId);
        this.toolOutputImageItemIdsByOutputId.set(identity, itemIds);
      }
      if (
        !this.observedToolOutputImageIds.has(itemId) &&
        this.observedToolOutputImageIds.size >= MAX_TOOL_OUTPUT_IMAGES
      ) {
        embeddedAgentLog.warn("codex app-server tool output image count exceeds limit", {
          outputId,
          maxImages: MAX_TOOL_OUTPUT_IMAGES,
        });
        return images;
      }
      this.observedToolOutputImageIds.add(itemId);
      const imageUrl = readString(content, "image_url");
      if (!imageUrl?.toLowerCase().startsWith("data:")) {
        continue;
      }
      const commaIndex = imageUrl.indexOf(",");
      if (commaIndex < 0) {
        continue;
      }
      const estimatedDecodedBytes = estimateBase64DecodedBytes(imageUrl.slice(commaIndex + 1));
      if (estimatedDecodedBytes > maxBytes) {
        embeddedAgentLog.warn("codex app-server tool output image exceeds media limit", {
          itemId,
          estimatedDecodedBytes,
          maxBytes,
        });
        continue;
      }
      const sanitized = sanitizeInlineImageDataUrl(imageUrl);
      const parsed = sanitized ? parseImageDataUrl(sanitized) : undefined;
      if (!parsed) {
        continue;
      }
      const decodedBytes = estimateBase64DecodedBytes(parsed.base64);
      if (!this.byteBudgetedToolOutputImageIds.has(itemId)) {
        if (this.toolOutputImageBytes + decodedBytes > maxBytes) {
          embeddedAgentLog.warn(
            "codex app-server tool output images exceed aggregate media limit",
            {
              itemId,
              aggregateDecodedBytes: this.toolOutputImageBytes,
              decodedBytes,
              maxBytes,
            },
          );
          continue;
        }
        this.toolOutputImageBytes += decodedBytes;
        this.byteBudgetedToolOutputImageIds.add(itemId);
      }
      images.push({
        itemId,
        outputIds,
        base64: parsed.base64,
        mimeType: parsed.mimeType,
      });
    }
    return images;
  }

  private async materializePreparedToolOutputImages(
    images: readonly PreparedToolOutputImage[],
    knownSourcePath?: string,
  ): Promise<void> {
    for (const image of images) {
      const sourcePath =
        knownSourcePath ??
        image.outputIds
          .map((identity) => this.nativeImageViewPathById.get(identity))
          .find((candidate): candidate is string => Boolean(candidate));
      if (sourcePath) {
        this.mediaByItemId.set(image.itemId, {
          ...this.mediaByItemId.get(image.itemId),
          savedPath: sourcePath,
        });
      }
      await this.recordImage({
        itemId: image.itemId,
        result: image.base64,
        mimeType: image.mimeType,
        source: "tool-output",
      });
    }
  }

  private async recordImage(params: GeneratedImageResult): Promise<void> {
    this.itemIds.add(params.itemId);
    if (this.gatewayMaterializedItemIds.has(params.itemId)) {
      return;
    }
    let pending = this.pendingMaterializationsByItemId.get(params.itemId);
    while (pending) {
      await pending;
      if (this.gatewayMaterializedItemIds.has(params.itemId)) {
        return;
      }
      // A malformed, oversized, or failed sibling event must not suppress a
      // valid completion carrying the same Codex image item.
      pending = this.pendingMaterializationsByItemId.get(params.itemId);
    }

    const materialization = this.materializeImage(params);
    this.pendingMaterializationsByItemId.set(params.itemId, materialization);
    try {
      await materialization;
    } finally {
      this.pendingMaterializationsByItemId.delete(params.itemId);
    }
  }

  private async materializeImage(params: GeneratedImageResult): Promise<void> {
    const maxBytes = resolveGeneratedMediaMaxBytes(this.config, "image");
    const estimatedDecodedBytes = estimateBase64DecodedBytes(params.result);
    if (estimatedDecodedBytes > maxBytes) {
      embeddedAgentLog.warn(
        params.source === "tool-output"
          ? "codex app-server tool output image exceeds media limit"
          : `codex app-server ${params.source} image generation result exceeds media limit`,
        {
          itemId: params.itemId,
          estimatedDecodedBytes,
          maxBytes,
        },
      );
      return;
    }
    const asset = generatedImageAssetFromBase64({
      base64: params.result,
      index: this.itemIds.size,
      mimeType: params.mimeType,
      revisedPrompt: params.revisedPrompt,
      fileNamePrefix:
        params.source === "tool-output" ? "codex-tool-output-image" : "codex-image-generation",
      sniffMimeType: params.mimeType === undefined,
    });
    if (!asset) {
      return;
    }
    try {
      const saved = await saveMediaBuffer(
        asset.buffer,
        asset.mimeType,
        params.source === "tool-output"
          ? TOOL_OUTPUT_IMAGE_MEDIA_SUBDIR
          : GENERATED_IMAGE_MEDIA_SUBDIR,
        maxBytes,
        asset.fileName,
      );
      this.gatewayMaterializedItemIds.add(params.itemId);
      // Both Codex event shapes can carry a DevBox-local savedPath; channel
      // delivery must always use the copy materialized on this gateway.
      this.mediaByItemId.set(params.itemId, {
        ...this.mediaByItemId.get(params.itemId),
        mediaUrl: saved.path,
        contentKey: codexMediaContentKey(asset.buffer),
        generated: params.source !== "tool-output",
      });
    } catch (error) {
      embeddedAgentLog.warn(
        params.source === "tool-output"
          ? "codex app-server tool output image save failed"
          : `codex app-server ${params.source} image generation result save failed`,
        {
          itemId: params.itemId,
          error,
        },
      );
    }
  }

  projectDelivery(params: {
    silentReply: boolean;
    finalSourceReplyDelivered?: true;
    toolMediaUrls?: string[];
    messagingToolSentMediaUrls: string[];
    messagingToolSentTargets: MessagingToolSend[];
    confirmedMediaDeliveries?: Readonly<
      AgentHarnessToolResultTelemetry["confirmedMediaDeliveries"]
    >;
  }) {
    const pendingMedia = new Map<string, boolean>();
    const projectedUrlBySource = new Map<string, string>();
    for (const { mediaUrl, savedPath, contentKey, generated } of this.mediaByItemId.values()) {
      if (!mediaUrl) {
        continue;
      }
      pendingMedia.set(mediaUrl, generated === true);
      projectedUrlBySource.set(normalizeMediaReferenceForComparison(mediaUrl), mediaUrl);
      if (savedPath) {
        projectedUrlBySource.set(normalizeMediaReferenceForComparison(savedPath), mediaUrl);
      }
      if (generated && contentKey) {
        // A confirmed send of a same-bytes copy at another path is this generated image;
        // an inspected image with the same bytes must not take over that match.
        projectedUrlBySource.set(contentKey, mediaUrl);
      }
    }
    const sentMediaUrls = new Set(params.messagingToolSentMediaUrls);
    const projectedUrlsByTarget = new Map<MessagingToolSend, Set<string>>();
    for (const delivery of params.confirmedMediaDeliveries ?? []) {
      for (const sourceUrl of delivery.sourceUrls) {
        const projectedUrl = projectedUrlBySource.get(
          normalizeMediaReferenceForComparison(sourceUrl),
        );
        if (!projectedUrl) {
          continue;
        }
        if (delivery.kind === "sourceReply") {
          // The source reply already owns its real attachment and transcript mirror.
          pendingMedia.delete(projectedUrl);
        } else {
          const targetUrls = projectedUrlsByTarget.get(delivery.target) ?? new Set<string>();
          targetUrls.add(projectedUrl);
          projectedUrlsByTarget.set(delivery.target, targetUrls);
          sentMediaUrls.add(projectedUrl);
        }
      }
    }
    const mediaUrls = new Set(params.toolMediaUrls?.map((url) => url.trim()).filter(Boolean) ?? []);
    const generatedUrls: string[] = [];
    const inspectedUrls: string[] = [];
    for (const [mediaUrl, generated] of pendingMedia) {
      // A screenshot can accompany an ordinary reply, not one the message tool already sent
      // or a silent reply: the model only looked at it.
      if (!generated && (params.finalSourceReplyDelivered || params.silentReply)) {
        continue;
      }
      if (!generated && !mediaUrls.has(mediaUrl)) {
        inspectedUrls.push(mediaUrl);
      }
      mediaUrls.add(mediaUrl);
      if (generated) {
        generatedUrls.push(mediaUrl);
      }
    }
    return {
      toolMediaUrls: mediaUrls.size > 0 ? [...mediaUrls] : params.toolMediaUrls,
      ...(inspectedUrls.length ? { inspectedImageUrls: inspectedUrls } : {}),
      hostOwnedToolMediaUrls: generatedUrls.length > 0 ? generatedUrls : undefined,
      messagingToolSentMediaUrls: [...sentMediaUrls],
      messagingToolSentTargets: params.messagingToolSentTargets.map((target) => {
        const aliases = projectedUrlsByTarget.get(target);
        return aliases
          ? { ...target, mediaUrls: [...new Set([...(target.mediaUrls ?? []), ...aliases])] }
          : target;
      }),
    };
  }
}

function readRawToolOutputIds(item: JsonObject): string[] {
  return [readString(item, "id"), readString(item, "call_id")].filter(
    (value, index, values): value is string => Boolean(value) && values.indexOf(value) === index,
  );
}
