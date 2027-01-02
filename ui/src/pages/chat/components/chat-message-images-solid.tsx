import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, createSignal, onCleanup, refresh, useContext } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { isInlineImageSource } from "../../../lib/chat/message-extract.ts";
import { chatImageDisplayKey, isChatThumbnail } from "../../../lib/chat/row-display-facts.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { payloads } from "../attachment-payload-lifecycle.ts";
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
import { withMessageImageGallery } from "./chat-message-image-open.ts";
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

const IMAGE_HANDOFF_IDLE_MS = 30_000;

type RetainedInlineImage = {
  status: "retaining";
  previewUrl: string;
  previewBlob?: Blob;
  controller?: AbortController;
  timeout?: ReturnType<typeof setTimeout>;
};

export function createMessageImagePresentation(props: MessageImageProps) {
  const display = useContext(ChatRowDisplayContext);
  let active = true;
  let loadedBlob: Blob | undefined;
  let inlineBlob: Blob | undefined;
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
  const [measuredInline, setMeasuredInline] = createSignal<symbol>();
  let frameSize: ReturnType<typeof resolveChatImagePreviewSize> | undefined;
  let retainedImage:
    | RetainedInlineImage
    | { status: "downloaded"; previewUrl: string }
    | { status: "unavailable" }
    | undefined;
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
      event.type === "error" &&
      !managed &&
      currentImage?.url &&
      !isInlineImageSource(currentImage.url)
    ) {
      failImage();
    }
    if (loadedElement && image && key && row) {
      const canRetain = managedImageInlineVariant(image) === "thumbnail";
      const record = (bytes = loadedBlob) => {
        const { naturalWidth: width, naturalHeight: height } = element;
        if (width <= 0 || height <= 0) {
          return;
        }
        const previous = row.read()?.facts?.images?.[key];
        const blob = canRetain && isChatThumbnail(bytes) ? bytes : previous?.thumbnail;
        if (
          previous?.width !== width ||
          previous?.height !== height ||
          previous?.thumbnail !== blob
        ) {
          row.write({
            images: {
              ...row.read()?.facts?.images,
              [key]: { width, height, rendition: previewWidth, thumbnail: blob },
            },
          });
        }
      };
      record();
      const source =
        !loadedBlob && image.url && isCanonicalInboundMediaSource(image.url) && canRetain
          ? new URL(element.currentSrc || element.src, location.origin)
          : undefined;
      if (
        source?.origin === location.origin &&
        source.searchParams.get("variant") === "thumbnail"
      ) {
        void fetch(source.href, {
          cache: "only-if-cached",
          mode: "same-origin",
          credentials: "same-origin",
        })
          .then((response) => (response.ok ? response.blob() : undefined))
          .then((bytes) => {
            if (
              bytes &&
              active &&
              previewElement === element &&
              currentImage &&
              displayKey(currentImage) === key
            ) {
              record(bytes);
            }
          })
          .catch(() => {});
      }
    }
    if (isInlineImageSource(image?.url)) {
      setMeasuredInline(imageKey);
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
          ? { status: "retaining", previewUrl: previous.url, previewBlob: inlineBlob }
          : undefined;
      inlineBlob = image.url?.startsWith("blob:")
        ? Array.from(payloads.values()).find((item) => item.previewUrl === image.url)?.blob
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
      releaseRetainedImage();
      releaseChatMediaResourceOwner(refreshImage);
      return { previewUrl: thumbnail.url };
    }
    if (!active || (options?.mediaReadAllowed === false && !isInlineImageSource(image.url))) {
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
      } else if (image.url && !loadedElement) {
        loadedElement = takeRetainedAssistantImage(image.url, options);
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
    const retained = retainedImage;
    const decodeFailed = retained?.status === "unavailable";
    const failure = availability.status === "unavailable" ? availability : undefined;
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
        : availability.status === "checking" || failure?.unconfirmed
          ? retained?.status === "downloaded"
            ? retained.previewUrl
            : loadedElement?.getAttribute("src")
          : undefined;
    if (!displayUrl || decodeFailed) {
      loadedElement = undefined;
      previewElement = undefined;
      if (!decodeFailed) {
        releaseRetainedImage();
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
      if (
        retained?.status === "retaining" &&
        availability.status === "available" &&
        !retained.controller
      ) {
        void downloadThumbnail(retained, displayUrl);
      }
      return {
        previewUrl: retained?.previewUrl ?? displayUrl,
        previewBlob: retained?.status === "retaining" ? retained.previewBlob : loadedBlob,
      };
    }
    return renderManagedImage(image, subscriptionOptions, displayUrl);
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
      previewElement.decoding = isInlineImageSource(url) ? "sync" : "async";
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
    const previousUrl = element.getAttribute("src");
    const changed = previousUrl !== url;
    updateImagePreview(
      element,
      url,
      title,
      knownImageSize(image),
      retainedImage?.status === "retaining",
    );
    if (changed) {
      element.style.visibility = "";
      if (
        (thumbnail?.url === url || (!previousUrl && isInlineImageSource(url))) &&
        element.decode
      ) {
        // Keep the reserved surface visible; only this preview waits for its pixels.
        element.style.visibility = "hidden";
        const reveal = () => {
          if (element === previewElement && element.getAttribute("src") === url) {
            element.style.visibility = "";
            if (element.naturalWidth > 0 && isInlineImageSource(currentImage?.url)) {
              setMeasuredInline(imageKey);
            }
          }
        };
        queueMicrotask(() => {
          if (element !== previewElement || element.getAttribute("src") !== url) {
            return;
          }
          if (element.complete && element.naturalWidth > 0 && isInlineImageSource(image.url)) {
            reveal();
          } else {
            void element.decode().then(reveal, reveal);
          }
        });
      }
    }
    return element;
  }

  async function downloadThumbnail(retained: RetainedInlineImage, source: string) {
    const controller = new AbortController();
    retained.controller = controller;
    const resetTimeout = () => {
      clearTimeout(retained.timeout);
      retained.timeout = setTimeout(failImage, IMAGE_HANDOFF_IDLE_MS);
    };
    resetTimeout();
    try {
      const response = await fetch(source, {
        mode: "same-origin",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (retainedImage !== retained) {
        return;
      }
      if (!response.ok || !response.body) {
        failImage();
        return;
      }
      const reader = response.body.getReader();
      const chunks: BlobPart[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (retainedImage !== retained) {
          return;
        }
        if (done) {
          clearTimeout(retained.timeout);
          loadedElement = undefined;
          loadedBlob = new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
          retainedImage = { status: "downloaded", previewUrl: URL.createObjectURL(loadedBlob) };
          refreshImage();
          return;
        }
        if (value.byteLength) {
          chunks.push(value);
          resetTimeout();
        }
      }
    } catch {
      if (retainedImage === retained) {
        failImage();
      }
    }
  }

  function releaseRetainedImage() {
    const retained = retainedImage;
    retainedImage = undefined;
    if (retained?.status === "retaining") {
      clearTimeout(retained.timeout);
      retained.controller?.abort();
    } else if (retained?.status === "downloaded") {
      URL.revokeObjectURL(retained.previewUrl);
      loadedBlob = undefined;
    }
  }

  function failImage() {
    releaseRetainedImage();
    loadedElement = undefined;
    if (currentImage?.url && isLocalAssistantAttachmentSource(currentImage.url)) {
      reportAssistantImageFailure(currentImage.url, subscribedOptions(currentOptions));
    } else {
      retainedImage = { status: "unavailable" };
    }
    refreshImage();
  }

  const retireHandoff = () => {
    if (
      retainedImage?.status !== "retaining" &&
      (retainedImage?.status !== "downloaded" || loadedElement)
    ) {
      return;
    }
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
    const size = knownImageSize(image);
    const inline = isInlineImageSource(image.url);
    const decoded =
      loadedElement ?? (inline && measuredInline() === imageKey ? previewElement : undefined);
    const previewSize = resolveChatImagePreviewSize(
      size,
      view.previewUrl && decoded
        ? { width: decoded.naturalWidth, height: decoded.naturalHeight }
        : undefined,
    );
    return {
      image,
      managed,
      key: active ? imageKey : undefined,
      previewSize: inline ? previewSize : (frameSize ??= previewSize),
      awaitingSize: inline && Boolean(view.previewUrl) && !decoded && !(size.width && size.height),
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
      );
    }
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
  return { model, observeFrame, admit, previewWidth, renderPreviewElement };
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
        const view = createMessageImagePresentation(props);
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
