import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, onCleanup, refresh, useContext } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { isInlineImageSource } from "../../../lib/chat/message-extract.ts";
import { chatImageDisplayKey, isChatThumbnail } from "../../../lib/chat/row-display-facts.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { observeChatAttachmentViewport } from "./chat-attachment-viewport.ts";
import { ImageFrame, updateImagePreview, type ImagePresentation } from "./chat-image-frame.tsx";
import {
  resolveChatImagePreviewSize,
  type ChatImagePreviewSize,
} from "./chat-image-preview-size.ts";
import { chatImageRenditionWidth } from "./chat-image-rendition.ts";
import {
  isManagedOutgoingMediaSource,
  loadAssistantAttachmentAvailability,
  reportAssistantImageFailure,
  resolveAssistantAttachmentAvailability,
  retryAssistantAttachmentAvailability,
  retainAssistantImage,
  takeRetainedAssistantImage,
} from "./chat-message-attachment-availability.ts";
import {
  managedImageInlineVariant,
  readCachedManagedImageUrl,
  resolveManagedImageResource,
} from "./chat-message-image-loading.ts";
import { openMessageImage, withMessageImageGallery } from "./chat-message-image-open.ts";
import {
  buildAssistantAttachmentUrl,
  isCanonicalInboundMediaSource,
  isLocalAssistantAttachmentSource,
} from "./chat-message-local-media.ts";
import {
  observeChatMediaResourceSubscriber,
  releaseChatMediaResourceOwner,
  readManagedImageBlob,
} from "./chat-message-media.ts";
import type { ImageBlock, ImageRenderOptions } from "./chat-message-media.ts";
import { ChatRowDisplayContext } from "./chat-row-display-context.ts";
import { TranscriptMediaDisconnect } from "./chat-transcript-media-lifecycle.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatMediaEnglish);

export type MessageImageProps = {
  image: ImageBlock;
  options: ImageRenderOptions;
  previewBounds?: ChatImagePreviewSize;
};

const CANONICAL_IMAGE_HANDOFF_TIMEOUT_MS = 30_000;

type RetainedInlineImage = {
  status: "retaining";
  previewUrl: string;
  timeout?: ReturnType<typeof setTimeout>;
};

export function createMessageImagePresentation(props: MessageImageProps, kind: "frame" | "action") {
  const display = useContext(ChatRowDisplayContext);
  let active = true;
  let loadedBlob: Blob | undefined;
  let inbound: { source: string; url: string } | undefined;
  let pendingInbound: { source: string; controller: AbortController } | undefined;
  let thumbnail: { blob: Blob; url: string; scope: string } | undefined;
  const displayKey = (image: ImageBlock) => chatImageDisplayKey(image, previewWidth);
  let currentImage: ImageBlock | undefined;
  let currentOptions: ImageRenderOptions | undefined;
  let loadedElement: HTMLImageElement | undefined;
  let previewElement: HTMLImageElement | undefined;
  let previewEvents: { element: HTMLImageElement; stop: () => void } | undefined;
  let managed = false;
  const previewWidth = chatImageRenditionWidth("inline");
  let pendingPreview: Promise<unknown> | undefined;
  let imageKey = Symbol("image-presentation");
  let frameSize: ReturnType<typeof resolveChatImagePreviewSize> | undefined;
  let retainedImage: RetainedInlineImage | { status: "unavailable" } | undefined;
  let admitted = false;
  let stopObserving: (() => void) | undefined;
  const observeFrame = (element: Element | undefined) => {
    stopObserving?.();
    stopObserving = undefined;
    if (!element || !active || admitted || isInlineImageSource(currentImage?.url)) {
      return;
    }
    const presentationKey = imageKey;
    stopObserving = observeChatAttachmentViewport(element, () => {
      if (presentationKey === imageKey) {
        admit();
      }
    });
  };
  const admit = () => {
    if (active && !admitted) {
      admitted = true;
      stopObserving?.();
      stopObserving = undefined;
      refreshImage();
    }
  };
  const refreshImage = () => {
    if (active && currentImage) {
      void refresh(model);
    }
  };
  const subscribedOptions = (options: ImageRenderOptions | undefined) =>
    options?.mediaOwner !== undefined || options?.onMediaChange !== undefined
      ? { ...options, onMediaChange: refreshImage }
      : options;
  const onSettled = (event: Event) => {
    const element = previewElement;
    if (!active || event.currentTarget !== element || !element?.isConnected) {
      return;
    }
    loadedElement = event.type === "load" ? element : undefined;
    const image = currentImage;
    const key = image && displayKey(image);
    const row = display?.();
    if (event.type === "error" && thumbnail && element.getAttribute("src") === thumbnail.url) {
      const saved = key && row?.read()?.facts?.images?.[key];
      if (saved && row && key) {
        const { thumbnail: _thumbnail, ...dimensions } = saved;
        row.write({ images: { ...row.read()?.facts?.images, [key]: dimensions } });
      }
      URL.revokeObjectURL(thumbnail.url);
      thumbnail = undefined;
      previewElement = undefined;
      refreshImage();
      return;
    }
    if (
      retainedImage?.status === "retaining" &&
      loadedElement?.getAttribute("src") !== retainedImage.previewUrl
    ) {
      if (event.type === "error") {
        failImage();
      } else {
        releaseRetainedImage();
      }
    } else if (
      event.type === "error" &&
      !managed &&
      currentImage?.url &&
      !isInlineImageSource(currentImage.url)
    ) {
      failImage();
    }
    if (loadedElement && image && key && row) {
      const canRetain = managedImageInlineVariant(image) === "thumbnail";
      const { naturalWidth: width, naturalHeight: height } = element;
      const previous = row.read()?.facts?.images?.[key];
      const blob = canRetain && isChatThumbnail(loadedBlob) ? loadedBlob : previous?.thumbnail;
      if (
        width > 0 &&
        height > 0 &&
        (previous?.width !== width || previous?.height !== height || previous?.thumbnail !== blob)
      ) {
        row.write({
          images: {
            ...row.read()?.facts?.images,
            [key]: { width, height, rendition: previewWidth, thumbnail: blob },
          },
        });
      }
    }
    if (loadedElement) {
      refreshImage();
    }
  };

  function readPresentation(
    image: ImageBlock,
    options: ImageRenderOptions | undefined,
  ): Omit<ImagePresentation, "image" | "key" | "managed" | "previewSize"> {
    const key = displayKey(image);
    const row = display?.()?.read();
    const saved = key ? row?.facts?.images?.[key] : undefined;
    const previous = currentImage;
    if (previous?.url !== image.url || previous?.artifactId !== image.artifactId) {
      managed = image.url === undefined || isManagedOutgoingMediaSource(image.url);
      pendingPreview = undefined;
      releaseInbound();
      loadedBlob = undefined;
      releaseRetainedImage();
      retainedImage =
        image.factIndex !== undefined &&
        previous &&
        isInlineImageSource(previous.url) &&
        previous.artifactId === image.artifactId &&
        image.url !== undefined &&
        isCanonicalInboundMediaSource(image.url) &&
        loadedElement?.getAttribute("src") === previous.url &&
        loadedElement.naturalWidth > 0
          ? { status: "retaining", previewUrl: previous.url }
          : undefined;
      const inlineReplacement =
        options?.localSubmission &&
        previous &&
        isInlineImageSource(previous.url) &&
        isInlineImageSource(image.url);
      if (!retainedImage && !inlineReplacement) {
        loadedElement = undefined;
        previewElement = undefined;
        admitted = false;
        imageKey = Symbol("image-presentation");
        frameSize = undefined;
      }
      releaseChatMediaResourceOwner(refreshImage);
    }
    currentImage = image;
    currentOptions = options;
    if (
      active &&
      row &&
      saved?.thumbnail &&
      (thumbnail || !previewElement || options?.mediaReadAllowed === false)
    ) {
      if (thumbnail?.blob !== saved.thumbnail || thumbnail?.scope !== row.scope) {
        if (thumbnail) {
          URL.revokeObjectURL(thumbnail.url);
        }
        thumbnail = {
          blob: saved.thumbnail,
          url: URL.createObjectURL(saved.thumbnail),
          scope: row.scope,
        };
      }
      releaseInbound();
      releaseChatMediaResourceOwner(refreshImage);
      return { previewUrl: thumbnail.url };
    }
    if (!active || (options?.mediaReadAllowed === false && !isInlineImageSource(image.url))) {
      releaseInbound();
      releaseRetainedImage();
      releaseChatMediaResourceOwner(refreshImage);
      return {};
    }
    if (!admitted) {
      if (managed) {
        admitted = Boolean(
          readCachedManagedImageUrl(
            image.url,
            options,
            image.artifactId,
            managedImageInlineVariant(image),
            previewWidth,
          ),
        );
      } else if (kind === "frame" && image.url && !loadedElement) {
        const retained = takeRetainedAssistantImage(image.url, options);
        loadedElement = retained?.element;
        if (retained?.thumbnail) {
          loadedBlob = retained.thumbnail.blob;
          inbound = {
            source: retained.thumbnail.source,
            url: URL.createObjectURL(loadedBlob),
          };
        }
        previewElement = loadedElement;
        admitted = Boolean(loadedElement);
      }
    }
    if (!admitted && !isInlineImageSource(image.url) && !retainedImage) {
      return {};
    }
    admitted = true;
    const subscriptionOptions = subscribedOptions(options);
    if (subscriptionOptions !== options && !isInlineImageSource(image.url)) {
      pendingPreview = undefined;
      observeChatMediaResourceSubscriber(options?.mediaOwner, refreshImage);
    } else {
      releaseChatMediaResourceOwner(refreshImage);
    }
    const source = image.url;
    if (source === undefined) {
      return renderManagedImage(image, subscriptionOptions);
    }
    const availability = resolveAssistantAttachmentAvailability(source, subscriptionOptions);
    const decodeFailed = retainedImage?.status === "unavailable";
    const failure = availability.status === "unavailable" ? availability : undefined;
    const retryingImage = failure?.imageFailure && failure.retryAt !== undefined;
    const keepLoaded = retryingImage || (failure?.unconfirmed && !failure.imageFailure);
    const displayUrl =
      availability.status === "available"
        ? buildAssistantAttachmentUrl(
            source,
            options?.resourceBasePath,
            availability.mediaTicket,
            options,
            image.fileName,
            managed ? undefined : "thumbnail",
            previewWidth,
          )
        : availability.status === "checking" || keepLoaded
          ? loadedElement?.getAttribute("src")
          : undefined;
    if (pendingInbound && pendingInbound.source !== displayUrl) {
      cancelInbound();
    }
    if (!displayUrl || decodeFailed) {
      releaseInbound();
      loadedElement = undefined;
      previewElement = undefined;
      if (!decodeFailed) {
        releaseRetainedImage();
      }
      if (retryingImage) {
        return {};
      }
      const reason = failure
        ? failure.reason
        : decodeFailed
          ? t("chat.imageLightbox.loadFailed")
          : undefined;
      const retryAvailability = (allowImage = false) => {
        retryAssistantAttachmentAvailability(source, subscriptionOptions, allowImage);
        if (!subscriptionOptions?.onMediaChange) {
          observeStandalonePreview(
            loadAssistantAttachmentAvailability(source, subscriptionOptions),
          );
          refreshImage();
        }
      };
      return {
        reason,
        actions: {
          path: isLocalAssistantAttachmentSource(source) ? source : undefined,
          onAllow: !decodeFailed && failure?.canAllow ? () => retryAvailability(true) : undefined,
          onRetry: decodeFailed
            ? () => {
                releaseRetainedImage();
                refreshImage();
              }
            : failure?.recoverable
              ? () => retryAvailability()
              : undefined,
        },
        originalUnavailable: Boolean(failure && !failure.unconfirmed),
      };
    }

    if (!managed) {
      const retained = retainedImage;
      if (
        availability.status === "available" &&
        retained?.status === "retaining" &&
        retained.timeout === undefined
      ) {
        retained.timeout = setTimeout(() => failImage(), CANONICAL_IMAGE_HANDOFF_TIMEOUT_MS);
      }
      if (
        kind === "frame" &&
        availability.status === "available" &&
        isCanonicalInboundMediaSource(source)
      ) {
        if (!pendingInbound && inbound?.source !== displayUrl) {
          const controller = new AbortController();
          pendingInbound = { source: displayUrl, controller };
          void loadThumbnail(displayUrl, controller.signal);
        }
        return { previewUrl: inbound?.url ?? loadedElement?.getAttribute("src") ?? undefined };
      }
      return { previewUrl: displayUrl };
    }
    return renderManagedImage(image, subscriptionOptions, displayUrl);
  }

  function cancelInbound() {
    pendingInbound?.controller.abort();
    pendingInbound = undefined;
  }

  function releaseInbound() {
    cancelInbound();
    if (inbound) {
      URL.revokeObjectURL(inbound.url);
    }
    inbound = undefined;
  }

  async function loadThumbnail(url: string, signal: AbortSignal) {
    let blob: Blob;
    try {
      const response = await fetch(url, {
        mode: "same-origin",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (signal.aborted) {
        return;
      }
      if (!response.ok || response.status === 202) {
        failImage(response.status);
        return;
      }
      blob = await response.blob();
    } catch {
      if (!signal.aborted) {
        failImage(0);
      }
      return;
    }
    if (!signal.aborted) {
      pendingInbound = undefined;
      releaseInbound();
      loadedBlob = blob;
      inbound = { source: url, url: URL.createObjectURL(blob) };
      refreshImage();
    }
  }

  function renderManagedImage(
    image: ImageBlock,
    subscriptionOptions: ImageRenderOptions | undefined,
    source = image.url,
    retry = false,
  ) {
    const variant = managedImageInlineVariant(image);
    const resource = resolveManagedImageResource(
      source,
      subscriptionOptions,
      image.artifactId,
      variant,
      retry,
      previewWidth,
    );
    loadedBlob = readManagedImageBlob(resource.cacheKey);
    if (!subscriptionOptions?.onMediaChange && resource.pending) {
      observeStandalonePreview(resource.pending);
    }
    return resource.value === null
      ? { reason: t("chat.imageLightbox.loadFailed"), previewUnavailable: variant === "thumbnail" }
      : { previewUrl: resource.value };
  }

  function observeStandalonePreview(pending: Promise<unknown>) {
    if (pendingPreview === pending) {
      return;
    }
    pendingPreview = pending;
    void pending.then(() => {
      if (pendingPreview === pending && active && currentImage) {
        pendingPreview = undefined;
        refreshImage();
      }
    });
  }

  function knownImageSize(image: ImageBlock) {
    const key = image.width && image.height ? undefined : displayKey(image);
    return (key ? display?.()?.read()?.facts?.images?.[key] : undefined) ?? image;
  }

  function renderPreviewElement(image: ImageBlock, url: string, title: string) {
    if (!previewElement) {
      previewElement = document.createElement("img");
      previewElement.className = "chat-message-image";
      previewElement.referrerPolicy = "no-referrer";
      previewElement.decoding = "async";
    }
    const element = previewElement;
    if (previewEvents?.element !== element) {
      previewEvents?.stop();
      const listeners = [listen(element, "load", onSettled), listen(element, "error", onSettled)];
      previewEvents = {
        element,
        stop: () => listeners.forEach((stop) => stop()),
      };
    }
    const changed = element.getAttribute("src") !== url;
    updateImagePreview(
      element,
      url,
      title,
      knownImageSize(image),
      retainedImage?.status === "retaining",
    );
    if (changed) {
      element.style.visibility = "";
      if (thumbnail?.url === url && element.decode) {
        // Keep the reserved surface visible; only this preview waits for its pixels.
        element.style.visibility = "hidden";
        const reveal = () => {
          if (element.getAttribute("src") === url) {
            element.style.visibility = "";
          }
        };
        void element.decode().then(reveal, reveal);
      }
    }
    return element;
  }

  function releaseRetainedImage() {
    const retained = retainedImage;
    retainedImage = undefined;
    if (retained?.status === "retaining") {
      clearTimeout(retained.timeout);
    }
  }

  function failImage(status?: number) {
    if (status === undefined) {
      loadedElement = undefined;
      releaseRetainedImage();
    }
    if (currentImage?.url && isLocalAssistantAttachmentSource(currentImage.url)) {
      reportAssistantImageFailure(currentImage.url, subscribedOptions(currentOptions), status);
    } else {
      retainedImage = { status: "unavailable" };
    }
    refreshImage();
  }

  const retireHandoff = () => {
    if (retainedImage?.status !== "retaining") {
      return;
    }
    releaseInbound();
    releaseRetainedImage();
    retainedImage = { status: "unavailable" };
    previewEvents?.stop();
    previewEvents = undefined;
    previewElement?.remove();
    previewElement = undefined;
    loadedElement = undefined;
    releaseChatMediaResourceOwner(refreshImage);
    queueMicrotask(refreshImage);
  };

  const model = createMemo<ImagePresentation>(() => {
    const image = props.image;
    const view = readPresentation(image, props.options);
    const placeholder: Pick<ImagePresentation, "state" | "actions"> | undefined = view.previewUrl
      ? undefined
      : {
          state: view.reason === undefined ? "loading" : "unavailable",
          actions: {
            onRetry:
              view.reason !== undefined && managed && currentOptions?.mediaReadAllowed !== false
                ? () => {
                    renderManagedImage(image, subscribedOptions(currentOptions), image.url, true);
                    refreshImage();
                  }
                : undefined,
            ...view.actions,
          },
        };
    const previewSize = resolveChatImagePreviewSize(
      knownImageSize(image),
      view.previewUrl && loadedElement
        ? { width: loadedElement.naturalWidth, height: loadedElement.naturalHeight }
        : undefined,
    );
    return {
      image,
      managed,
      key: active ? imageKey : undefined,
      previewSize: isInlineImageSource(image.url) ? previewSize : (frameSize ??= previewSize),
      ...view,
      ...placeholder,
    };
  });
  const disconnect = useContext(TranscriptMediaDisconnect);
  disconnect?.add(retireHandoff);
  onCleanup(() => {
    disconnect?.delete(retireHandoff);
    active = false;
    if (thumbnail) {
      URL.revokeObjectURL(thumbnail.url);
      thumbnail = undefined;
    }
    previewEvents?.stop();
    previewEvents = undefined;
    previewElement?.remove();
    if (loadedElement && currentImage?.url) {
      retainAssistantImage(
        currentImage.url,
        loadedElement,
        currentOptions,
        currentImage.fileName,
        previewWidth,
        inbound && loadedBlob && loadedElement.getAttribute("src") === inbound.url
          ? { source: inbound.source, blob: loadedBlob }
          : undefined,
      );
    }
    releaseInbound();
    previewElement = undefined;
    stopObserving?.();
    stopObserving = undefined;
    admitted = false;
    releaseRetainedImage();
    loadedElement = undefined;
    pendingPreview = undefined;
    imageKey = Symbol("image-presentation");
    releaseChatMediaResourceOwner(refreshImage);
  });
  function openPreview(url: string, version?: number) {
    const blob =
      inbound?.url === url ? loadedBlob : thumbnail?.url === url ? thumbnail.blob : undefined;
    openMessageImage(props.image, url, props.options, version, previewWidth, blob);
  }
  return { model, observeFrame, admit, openPreview, renderPreviewElement };
}

export type MessageImagesProps = {
  images: ImageBlock[];
  previewBounds?: ChatImagePreviewSize;
  options?: ImageRenderOptions;
  previews?: Array<(gallery: () => boolean) => JSX.Element>;
};

export function MessageImages(props: MessageImagesProps): JSX.Element {
  const display = useContext(ChatRowDisplayContext);
  let slots: {
    image: ImageBlock;
    key: symbol;
    options: ImageRenderOptions;
    thumbnail?: Blob;
    displayScope?: string;
    displayKey?: string;
  }[] = [];
  let scope = "";
  let policyKey: string | undefined;
  let canonicalMessageKey: string | undefined;
  let localSubmission = false;
  const projection = createMemo(() => {
    const images = props.images;
    const options = props.options;
    const row = display?.()?.read();
    const nextScope = JSON.stringify([
      options?.connectionEpoch,
      options?.authToken?.trim(),
      options?.resourceBasePath,
      options?.sessionKey,
      options?.agentId,
    ]);
    const continuing =
      scope === nextScope &&
      (!localSubmission || options?.localSubmission !== false) &&
      (canonicalMessageKey === options?.canonicalMessageKey ||
        (localSubmission && !canonicalMessageKey));
    const nextLocalSubmission = continuing ? localSubmission : options?.localSubmission === true;
    const adoptingSlots =
      continuing &&
      nextLocalSubmission &&
      images.length === slots.length &&
      slots.every(({ image }) => isInlineImageSource(image.url)) &&
      images.every((image) => image.factIndex !== undefined);
    const previousImages = adoptingSlots
      ? images.toSorted((left, right) => (left.factIndex ?? 0) - (right.factIndex ?? 0))
      : slots.map(({ image }) => image);
    const previousSlots = new Map(
      previousImages.map((image, index) => [image.factIndex, slots[index]?.key]),
    );
    const imageOptions = withMessageImageGallery(options, images);
    slots = images.map((image, index) => {
      const slot = slots[index];
      const displayKey = row && chatImageDisplayKey(image, chatImageRenditionWidth("inline"));
      const thumbnail = displayKey ? row?.facts?.images?.[displayKey]?.thumbnail : undefined;
      const sameDisplay =
        thumbnail &&
        slot?.thumbnail === thumbnail &&
        slot.displayScope === row?.scope &&
        slot.displayKey === displayKey;
      const sameScope = !slot?.thumbnail || slot.displayScope === row?.scope;
      const previous =
        image.factIndex !== undefined
          ? previousSlots.get(image.factIndex)
          : slot?.image.factIndex === undefined
            ? slot?.key
            : undefined;
      const preservePresentation =
        policyKey === options?.policyKey ||
        isInlineImageSource(image.url) ||
        (image.url !== undefined && isCanonicalInboundMediaSource(image.url));
      return {
        image,
        key:
          (sameScope && ((continuing && preservePresentation) || sameDisplay) && previous) ||
          Symbol("image-slot"),
        options: imageOptions,
        thumbnail,
        displayScope: thumbnail ? row?.scope : undefined,
        displayKey: thumbnail ? displayKey : undefined,
      };
    });
    scope = nextScope;
    policyKey = options?.policyKey;
    canonicalMessageKey = options?.canonicalMessageKey;
    localSubmission =
      nextLocalSubmission &&
      !(options?.canonicalMessageKey && images.every((image) => image.factIndex !== undefined));
    return slots;
  });
  const count = () => props.images.length + (props.previews?.length ?? 0);
  const gallery = () => count() > 1;
  return (
    <Show when={count()}>
      <div
        class={[
          "chat-message-images",
          {
            "chat-message-images--single": !gallery(),
            "chat-message-images--gallery": gallery(),
            "chat-message-images--two-column": count() === 2 || count() === 4,
            "chat-message-images--five": count() === 5,
          },
        ]}
      >
        <For each={projection()} keyed={(slot) => slot.key}>
          {(slot) => (
            <MessageImage
              image={slot().image}
              options={slot().options}
              previewBounds={props.previewBounds}
            />
          )}
        </For>
        <For each={props.previews}>{(render) => render(gallery)}</For>
      </div>
    </Show>
  );
}

function MessageImage(props: MessageImageProps): JSX.Element {
  const presented = useContext(ContentPresentation);
  return (
    <Show when={presented() || isInlineImageSource(props.image.url)}>
      {(_presented) => {
        const view = createMessageImagePresentation(props, "frame");
        return (
          <Show when={view.model().key} keyed>
            {(_key) => (
              <ImageFrame
                model={view.model()}
                presentation={view}
                options={props.options}
                previewBounds={props.previewBounds}
              />
            )}
          </Show>
        );
      }}
    </Show>
  );
}
