import type { ChatImageRenditionWidth } from "../../../../../src/shared/chat-image-renditions.js";
import { fetchControlUiResource, subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import { resolveUiTimeoutMs } from "../../../lib/ui-timeouts.ts";
import { chatImageRenditionWidth } from "./chat-image-rendition.ts";
import { buildChatMediaFetchHeaders } from "./chat-media-playback.ts";
import {
  isManagedOutgoingMediaSource,
  resolveManagedOutgoingMediaSessionKey,
} from "./chat-message-attachment-availability.ts";
import { buildManagedOutgoingImageVariantUrl } from "./chat-message-local-media.ts";
import {
  cacheManagedImageBlob,
  clearChatMediaResourceRefresh,
  isChatMediaResourceCurrent,
  notifyChatMediaResourceSubscribers,
  observeChatMediaResource,
  readManagedImageBlob,
  readManagedImageBlobUrl,
  scheduleChatMediaResourceRefresh,
  trimManagedImageMissResources,
  type ChatMediaResource,
  type ImageBlock,
  type ImageRenderOptions,
} from "./chat-message-media.ts";

const MANAGED_OUTGOING_IMAGE_FETCH_TIMEOUT_MS = 30_000;
const MANAGED_OUTGOING_IMAGE_RETRY_MS = 5_000;
type ManagedImageVariant = "full" | "thumbnail";

export function managedImageInlineVariant(image: ImageBlock): ManagedImageVariant {
  return image.mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "image/gif"
    ? "full"
    : "thumbnail";
}

function managedImageResourceIdentity(
  source: string | undefined,
  opts?: ImageRenderOptions,
  artifactId?: string,
  variant: ManagedImageVariant = "thumbnail",
  previewWidth: ChatImageRenditionWidth = 960,
) {
  const variantUrl = source
    ? buildManagedOutgoingImageVariantUrl(source, variant, opts?.resourceBasePath, previewWidth)
    : undefined;
  const authToken = opts?.authToken?.trim() ?? "";
  const artifactKey = artifactId?.trim() ?? "";
  const artifactSessionKey =
    artifactKey && opts?.resolveArtifactDownload && source
      ? resolveManagedOutgoingMediaSessionKey(source)
      : undefined;
  const cacheKey = JSON.stringify([
    opts?.connectionEpoch,
    opts?.resourceBasePath,
    opts?.sessionKey,
    opts?.agentId,
    opts?.policyKey,
    authToken,
    artifactSessionKey ?? variantUrl,
    artifactKey,
    variant,
    variant === "thumbnail" ? previewWidth : undefined,
  ]);
  return {
    cacheKey,
    subscriberScope: `${variantUrl}::${artifactKey}::${variant}::${variant === "thumbnail" ? previewWidth : ""}`,
  };
}

export function readCachedManagedImageUrl(
  source: string | undefined,
  opts?: ImageRenderOptions,
  artifactId?: string,
  variant: ManagedImageVariant = "thumbnail",
  previewWidth: ChatImageRenditionWidth = 960,
) {
  return readManagedImageBlobUrl(
    managedImageResourceIdentity(source, opts, artifactId, variant, previewWidth).cacheKey,
  );
}

export function resolveManagedImageResource(
  source: string | undefined,
  opts?: ImageRenderOptions,
  artifactId?: string,
  variant: ManagedImageVariant = "thumbnail",
  retryFailed = false,
  width: ChatImageRenditionWidth | "viewer" = 960,
): ChatMediaResource<string | null> {
  const previewWidth = width === "viewer" ? chatImageRenditionWidth("viewer") : width;
  const { cacheKey, subscriberScope } = managedImageResourceIdentity(
    source,
    opts,
    artifactId,
    variant,
    previewWidth,
  );
  const resource = observeChatMediaResource<string | null>(
    "managed-image",
    cacheKey,
    opts?.onMediaChange,
    subscriberScope,
  );
  if (resource.subscribers.size > 0 && !resource.releaseAuthRecovery) {
    resource.releaseAuthRecovery = subscribeBrowserAuthRestored(() => {
      if (!isChatMediaResourceCurrent(resource) || resource.value !== null) {
        return;
      }
      resource.value = undefined;
      resource.retryAttempted = false;
      resource.unavailableAt = undefined;
      clearChatMediaResourceRefresh(resource);
      notifyChatMediaResourceSubscribers(resource);
    });
  }
  const cached = readManagedImageBlobUrl(cacheKey);
  if (cached) {
    resource.value = cached;
    resource.retryAttempted = false;
    resource.unavailableAt = undefined;
    return resource;
  }
  if (resource.value === null) {
    if (
      !retryFailed &&
      (resource.retryAttempted ||
        resource.unavailableAt === undefined ||
        Date.now() - resource.unavailableAt < MANAGED_OUTGOING_IMAGE_RETRY_MS)
    ) {
      return resource;
    }
    clearChatMediaResourceRefresh(resource);
    resource.retryAttempted = true;
  }
  resource.value = undefined;
  if (!resource.pending) {
    const controller = new AbortController();
    resource.abortController = controller;
    resource.pending = (async () => {
      const blob = await fetchManagedImageBlob(
        source,
        opts,
        artifactId,
        variant,
        controller,
        previewWidth,
        width === "viewer" && variant === "thumbnail",
      );
      if (blob === "cached-original") {
        return null;
      }
      if (!blob) {
        return markManagedImageUnavailable(resource);
      }
      if (!isChatMediaResourceCurrent(resource)) {
        return null;
      }
      const blobUrl = cacheManagedImageBlob(cacheKey, blob);
      resource.value = blobUrl;
      resource.retryAttempted = false;
      resource.unavailableAt = undefined;
      return blobUrl;
    })().finally(() => {
      resource.abortController = undefined;
      resource.pending = undefined;
      if (resource.value === null && resource.subscribers.size === 0) {
        trimManagedImageMissResources();
      }
      notifyChatMediaResourceSubscribers(resource);
    });
  }
  return resource;
}

async function fetchManagedImageBlob(
  source: string | undefined,
  opts: ImageRenderOptions | undefined,
  artifactId: string | undefined,
  variant: ManagedImageVariant,
  controller: AbortController,
  previewWidth: ChatImageRenditionWidth,
  preferOriginal: boolean,
): Promise<Blob | null | "cached-original"> {
  const requesterSessionKey = source
    ? resolveManagedOutgoingMediaSessionKey(source)
    : opts?.sessionKey;
  const artifactDownload =
    requesterSessionKey && artifactId && opts?.resolveArtifactDownload
      ? await opts
          .resolveArtifactDownload(
            {
              sessionKey: requesterSessionKey,
              artifactId,
              variant,
              ...(variant === "thumbnail" ? { previewWidth } : {}),
            },
            controller.signal,
          )
          .catch(() => null)
      : null;
  if (controller.signal.aborted) {
    return null;
  }
  if (artifactDownload?.blob) {
    return artifactDownload.blob.type.startsWith("image/") ? artifactDownload.blob : null;
  }
  if (
    preferOriginal &&
    artifactDownload?.url &&
    readCachedManagedImageUrl(source, opts, artifactId, "full")
  ) {
    return "cached-original";
  }
  const imageSource = artifactDownload?.url ?? source;
  if (!imageSource || (!source && !imageSource.startsWith("data:image/"))) {
    return null;
  }
  const requestUrl = isManagedOutgoingMediaSource(imageSource)
    ? buildManagedOutgoingImageVariantUrl(
        imageSource,
        variant,
        opts?.resourceBasePath,
        previewWidth,
      )
    : imageSource;
  const headers = buildChatMediaFetchHeaders(artifactDownload ? undefined : opts?.authToken);
  headers.set("Accept", "image/*");
  if (!artifactDownload && requesterSessionKey) {
    headers.set("x-openclaw-requester-session-key", requesterSessionKey);
  }
  const timeout = globalThis.setTimeout(
    () => {
      controller.abort(new DOMException("managed outgoing image fetch timed out", "TimeoutError"));
    },
    resolveUiTimeoutMs("ui.chat.image-fetch", MANAGED_OUTGOING_IMAGE_FETCH_TIMEOUT_MS),
  );
  try {
    const response = await fetchControlUiResource(requestUrl, {
      method: "GET",
      headers,
      credentials: "same-origin",
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    const blob = await response.blob();
    return blob.type.startsWith("image/") ? blob : null;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export async function loadManagedImageBlob(
  source: string | undefined,
  opts?: ImageRenderOptions,
  artifactId?: string,
): Promise<Blob> {
  const resource = resolveManagedImageResource(source, opts, artifactId, "full", true);
  if (resource.pending) {
    await resource.pending;
  }
  const blob = readManagedImageBlob(resource.cacheKey);
  if (!blob || !isChatMediaResourceCurrent(resource)) {
    throw new Error("managed image is unavailable");
  }
  return blob;
}

function markManagedImageUnavailable(resource: ChatMediaResource<string | null>): null {
  if (!isChatMediaResourceCurrent(resource)) {
    return null;
  }
  resource.value = null;
  resource.unavailableAt = Date.now();
  if (!resource.retryAttempted) {
    scheduleChatMediaResourceRefresh(resource, Date.now() + MANAGED_OUTGOING_IMAGE_RETRY_MS, () => {
      if (resource.value !== null) {
        return;
      }
      resource.retryAttempted = true;
      resource.value = undefined;
      resource.unavailableAt = undefined;
      notifyChatMediaResourceSubscribers(resource);
    });
  }
  return null;
}
