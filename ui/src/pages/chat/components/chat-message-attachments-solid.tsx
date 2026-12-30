import type { JSX as SolidJSX } from "@solidjs/web";
import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  lazy,
  onCleanup,
  refresh,
} from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import "./chat-audio-player.tsx";
import "./chat-svg-attachment.tsx";
import "./chat-video-player.tsx";
import { CompactAttachmentCard } from "./chat-attachment-card-solid.tsx";
import {
  isCrossOriginHttpSource,
  safeAttachmentHref,
  safePlainTextAttachmentHref,
  safeMediaAttachmentHref,
} from "./chat-attachment-href.ts";
import {
  createFilePreviewRendererForName,
  DOCUMENT_PREVIEW_MAX_BYTES,
} from "./chat-file-preview-match.ts";
import { openResolvedImage } from "./chat-image-presentation.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import {
  shouldDeferAttachmentCard,
  type AttachmentAdmission,
} from "./chat-message-attachment-admission-model.ts";
import { ChatAttachmentAdmission } from "./chat-message-attachment-admission-solid.tsx";
import { isManagedOutgoingMediaSource } from "./chat-message-attachment-availability.ts";
import {
  resolveAttachmentSource,
  resolveAttachmentSidebarSource,
  readAttachmentSource,
} from "./chat-message-attachment-source.ts";
import { AssistantAttachmentStatusCard } from "./chat-message-attachment-status-solid.tsx";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";
import {
  isCanonicalInboundMediaSource,
  isLocalAssistantAttachmentSource,
} from "./chat-message-local-media.ts";
import type { MessageMediaAction } from "./chat-message-media-actions.ts";
import { resolveAttachmentImageKind } from "./chat-message-media-projection.ts";
import {
  observeChatMediaResourceSubscriber,
  releaseChatMediaResourceOwner,
  type AttachmentItem,
  type AssistantAttachmentItem,
  type ImageRenderOptions,
} from "./chat-message-media.ts";
import { MessageVideoPreview } from "./chat-message-video-preview-solid.tsx";
import { isSentPastedTextAttachment } from "./chat-pasted-text.ts";
import { ChatPastedText } from "./chat-pasted-text.tsx";
import { isSentCommentAttachment } from "./chat-sent-comments.ts";
import { SentCommentAttachments } from "./chat-sent-comments.tsx";
import type { SidebarContent } from "./chat-sidebar-content-types.ts";
import { videoLightboxItem } from "./chat-video-lightbox-source.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatMediaEnglish);

type CustomElementProps<T extends HTMLElement> = SolidJSX.HTMLAttributes<T> & {
  [K in keyof T as `prop:${Extract<K, string>}`]?: T[K];
};
declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-chat-audio-player": CustomElementProps<
        HTMLElementTagNameMap["openclaw-chat-audio-player"]
      >;
      "openclaw-chat-video-player": CustomElementProps<
        HTMLElementTagNameMap["openclaw-chat-video-player"]
      >;
      "openclaw-chat-svg-attachment": CustomElementProps<
        HTMLElementTagNameMap["openclaw-chat-svg-attachment"]
      >;
    }
  }
}

type AttachmentProps = {
  options: ImageRenderOptions;
  onOpenSidebar?: (content: SidebarContent) => void;
  onAssistantAttachmentLoaded?: () => void;
};
type MessageAttachmentProps = AttachmentProps & {
  item: AssistantAttachmentItem;
  presentation?: "inline" | "card" | "preview";
  gallery?: boolean;
  onPlay?: () => void;
};

export function AssistantAttachments(
  props: AttachmentProps & {
    attachments: AssistantAttachmentItem[];
    inlinePlayback?: boolean;
    inlineComments?: boolean;
  },
): SolidJSX.Element {
  const comments = () =>
    props.inlinePlayback !== false ? [] : props.attachments.filter(isSentCommentAttachment);
  const files = () =>
    props.attachments.filter(
      (item) => props.inlinePlayback !== false || !isSentCommentAttachment(item),
    );
  const refreshComments = () => void refresh(commentSources);
  const resolveComment = (item: AttachmentItem) => {
    observeChatMediaResourceSubscriber(props.options.mediaOwner, refreshComments);
    const resolved = resolveAttachmentSource(item.attachment, {
      ...props.options,
      onMediaChange: refreshComments,
    });
    return {
      identity: item.attachment.url,
      ...(resolved.status === "available"
        ? {
            src:
              /^data:text\/plain;base64,[a-z0-9+/]*={0,2}$/i.test(resolved.source.src) ||
              (safeAttachmentHref(resolved.source.src) &&
                !isCrossOriginHttpSource(resolved.source.src))
                ? resolved.source.src
                : undefined,
            sizeBytes: resolved.source.sizeBytes,
          }
        : { pending: resolved.status === "checking" }),
      fallback: () => (
        <MessageAttachment
          item={item}
          options={props.options}
          onOpenSidebar={props.onOpenSidebar}
          onAssistantAttachmentLoaded={props.onAssistantAttachmentLoaded}
          presentation="card"
        />
      ),
    };
  };
  const commentSources = createMemo(
    () => new Map(comments().map((item) => [item, resolveComment(item)])),
    { lazy: true },
  );
  onCleanup(() => releaseChatMediaResourceOwner(refreshComments));
  return (
    <Show when={props.attachments.length}>
      <div
        class={[
          "chat-assistant-attachments",
          {
            "chat-assistant-attachments--preview-chips":
              props.inlinePlayback === false &&
              (comments().length > 0 || files().some(isSentPastedTextAttachment)),
          },
        ]}
      >
        <SentCommentAttachments
          comments={comments()}
          inline={props.inlineComments && files().length === 0}
          options={{ ...props.options, onMediaChange: refreshComments }}
          resolve={(item) => commentSources().get(item)!}
        />
        <For each={files()} keyed={false}>
          {(item) => {
            const presentation = (): "inline" | "card" => {
              const current = item();
              return props.inlinePlayback !== false ||
                (current.type === "attachment" && current.attachment.kind === "audio")
                ? "inline"
                : "card";
            };
            return (
              <MessageAttachment
                item={item()}
                options={props.options}
                onOpenSidebar={props.onOpenSidebar}
                onAssistantAttachmentLoaded={props.onAssistantAttachmentLoaded}
                presentation={presentation()}
              />
            );
          }}
        </For>
      </div>
    </Show>
  );
}

function attachmentFileSearch(
  item: AssistantAttachmentItem,
  options: ImageRenderOptions,
): (() => void) | undefined {
  if (
    item.type !== "attachment_error" ||
    item.attachment.code !== "file-too-large" ||
    !options.sessionKey?.trim() ||
    !options.onFindWorkspaceFile
  ) {
    return undefined;
  }
  const name = item.attachment.label.trim();
  if (!name || /^Attachment [1-9][0-9]*$/u.test(name)) {
    return undefined;
  }
  return () =>
    options.onFindWorkspaceFile?.({
      name,
      sessionKey: options.sessionKey,
      agentId: options.agentId,
    });
}

export function MessageAttachment(props: MessageAttachmentProps): SolidJSX.Element {
  return (
    <Show
      when={props.item.type === "attachment" && props.item}
      fallback={
        <AssistantAttachmentStatusCard
          label={props.item.attachment.label}
          mimeType={props.item.attachment.mimeType}
          badge={t("chat.attachments.notSent")}
          onFindWorkspaceFile={attachmentFileSearch(props.item, props.options)}
          reason={
            props.item.type === "attachment_error"
              ? attachmentFailureReason(props.item.attachment.code)
              : undefined
          }
        />
      }
    >
      {(item) => {
        const content = (admission?: AttachmentAdmission) => (
          <AttachmentContent
            item={item()}
            options={props.options}
            onOpenSidebar={props.onOpenSidebar}
            onAssistantAttachmentLoaded={props.onAssistantAttachmentLoaded}
            presentation={props.presentation}
            gallery={props.gallery}
            onPlay={props.onPlay}
            admission={admission}
          />
        );
        return (
          <Show
            when={shouldDeferAttachmentCard(item(), props.presentation ?? "inline")}
            fallback={content()}
          >
            <ChatAttachmentAdmission
              attachments={[item().attachment]}
              options={props.options}
              render={content}
            />
          </Show>
        );
      }}
    </Show>
  );
}

function prepareAttachment(
  input: AttachmentProps & {
    item: AttachmentItem;
    presentation?: "inline" | "card" | "preview";
    admission?: AttachmentAdmission;
  },
) {
  const { item, options, admission, onOpenSidebar } = input;
  const { onRequestOpenImage, onOpenImage, resolveArtifactDownload } = options;
  const { attachment } = item;
  const pastedText = input.presentation === "card" && isSentPastedTextAttachment(item);
  const imageAttachment = resolveAttachmentImageKind(attachment) === "svg";
  const resolved = admission?.observeElement
    ? undefined
    : resolveAttachmentSource(attachment, options);
  const media = resolved?.status === "available" ? resolved.source : undefined;
  const attachmentUrl = media?.src ?? "";
  const safeAttachmentUrl =
    attachment.kind === "audio" || attachment.kind === "video"
      ? safeMediaAttachmentHref(attachmentUrl, attachment.kind)
      : pastedText
        ? safePlainTextAttachmentHref(attachmentUrl)
        : safeAttachmentHref(attachmentUrl);
  const openVideoOverlay =
    attachment.kind === "video" && onOpenImage && safeAttachmentUrl
      ? (src: string) => {
          const requestVersion = onRequestOpenImage?.();
          const videoItem = (video: AttachmentItem["attachment"], messageId = options.messageId) =>
            videoLightboxItem(
              video,
              (onMediaChange) =>
                resolveAttachmentSource(video, { ...options, messageId, onMediaChange }),
              options.mediaOwner,
            );
          const membership = options.galleryVideos?.(item);
          const overlayItem = {
            ...videoItem(attachment),
            src,
            originalSrc: safeAttachmentUrl,
            ...(membership && membership.index >= 0 && membership.items.length > 1
              ? {
                  gallery: {
                    index: membership.index,
                    items: membership.items.map(
                      ({ attachment: video, messageId }) =>
                        async () =>
                          videoItem(video, messageId),
                    ),
                  },
                }
              : {}),
          };
          onOpenImage(overlayItem, requestVersion);
        }
      : undefined;
  const hasLiveSidebarSource =
    isLocalAssistantAttachmentSource(attachment.url) ||
    (isManagedOutgoingMediaSource(attachment.url) &&
      Boolean(attachment.artifactId && resolveArtifactDownload));
  const openAttachmentSidebar =
    onOpenSidebar && (hasLiveSidebarSource || safeAttachmentUrl || pastedText)
      ? () =>
          onOpenSidebar({
            kind: "attachment",
            attachmentKind: attachment.kind,
            title: attachment.label,
            ...(hasLiveSidebarSource ? {} : { src: safeAttachmentUrl }),
            mimeType: attachment.mimeType,
            ...(pastedText ? { plainText: true } : {}),
            sourceIdentity: attachment.url,
            readForAttachment: (runtime, signal, maxBytes) =>
              readAttachmentSource(
                attachment,
                { ...options, ...runtime, messageId: options.messageId },
                signal,
                maxBytes,
              ),
            playback: media?.playback,
            authToken: media?.authToken,
            sizeBytes: media?.sizeBytes,
            durationMs: media?.durationMs,
            width: media?.width,
            height: media?.height,
            voiceNote: attachment.isVoiceNote === true,
            ...(hasLiveSidebarSource
              ? {
                  resolveSource: (onMediaChange, runtime) =>
                    resolveAttachmentSidebarSource(attachment, {
                      ...runtime,
                      messageId: options.messageId,
                      onMediaChange,
                    }),
                }
              : {}),
          })
      : undefined;
  return {
    attachment,
    pastedText,
    imageAttachment,
    resolved,
    media,
    attachmentUrl,
    safeAttachmentUrl,
    openVideoOverlay,
    openAttachmentSidebar,
  };
}

function createAttachmentPresentation(
  props: Parameters<typeof prepareAttachment>[0],
  fallback?: "card",
) {
  const refreshAttachment = () => void refresh(model);
  const model = createMemo(() => {
    observeChatMediaResourceSubscriber(props.options.mediaOwner, refreshAttachment);
    return prepareAttachment({
      ...props,
      presentation: props.presentation ?? fallback,
      options: { ...props.options, onMediaChange: refreshAttachment },
    });
  });
  onCleanup(() => releaseChatMediaResourceOwner(refreshAttachment));
  return model;
}

const LazyInlinePluginAttachmentPreview = lazy(() =>
  import("./chat-file-plugin-preview.tsx").then((module) => ({
    default: module.InlinePluginAttachmentPreview,
  })),
);

function AttachmentContent(
  props: AttachmentProps & {
    item: AttachmentItem;
    presentation?: "inline" | "card" | "preview";
    gallery?: boolean;
    onPlay?: () => void;
    admission?: AttachmentAdmission;
  },
): SolidJSX.Element {
  const model = createAttachmentPresentation(props);
  const attachment = () => model().attachment;
  const unavailable = () =>
    !model().pastedText &&
    (model().resolved?.status === "unavailable" ||
      (model().resolved?.status === "checking" && !props.admission));
  const quickTimeSize = () =>
    isCanonicalInboundMediaSource(attachment().url) && attachment().mimeType === "video/quicktime"
      ? model().media?.sizeBytes
      : undefined;
  const card = () => (
    <CompactAttachmentCard
      kind={attachment().kind}
      label={attachment().label}
      mimeType={attachment().mimeType}
      sizeBytes={model().media?.sizeBytes ?? attachment().sizeBytes}
      durationMs={props.onPlay ? (model().media?.durationMs ?? attachment().durationMs) : undefined}
      onPlay={props.onPlay}
      downloadHref={model().safeAttachmentUrl}
      downloadPending={Boolean(props.admission && !model().media)}
      downloadPendingFocusable={Boolean(props.admission)}
      onExpand={props.onPlay ? undefined : model().openAttachmentSidebar}
      voiceNote={attachment().isVoiceNote === true}
      elementRef={props.admission?.observeElement}
      onFocus={props.admission?.onAdmit}
    />
  );
  const scope = (...identity: unknown[]) =>
    JSON.stringify([
      ...identity,
      props.options.sessionKey,
      props.options.agentId,
      props.options.connectionEpoch,
      props.options.resourceBasePath,
      props.options.authToken,
      props.options.policyKey,
    ]);
  const title = () => attachment().label.trim() || t("chat.imageLightbox.untitled");
  const pastedTextSource = () => {
    const sourceUrl = model().safeAttachmentUrl;
    return sourceUrl && !isCrossOriginHttpSource(sourceUrl) ? sourceUrl : undefined;
  };
  const ready = () => !props.admission || Boolean(model().media);
  const [failedPluginSource, setFailedPluginSource] = createSignal<string | undefined>(undefined);
  const pluginPreviewRenderer = createFilePreviewRendererForName(() => {
    if (
      (props.presentation ?? "inline") !== "inline" ||
      attachment().kind !== "document" ||
      model().pastedText ||
      model().imageAttachment
    ) {
      return undefined;
    }
    const sizeBytes = model().media?.sizeBytes ?? attachment().sizeBytes;
    if (sizeBytes !== undefined && sizeBytes > DOCUMENT_PREVIEW_MAX_BYTES) {
      return undefined;
    }
    return { name: attachment().label, mimeType: attachment().mimeType };
  });
  const inlinePluginPreview = createMemo(
    () => {
      if (!ready()) {
        return undefined;
      }
      const renderer = pluginPreviewRenderer();
      const src = model().safeAttachmentUrl;
      const source = src && !isCrossOriginHttpSource(src) ? src : undefined;
      if (!renderer || !source || failedPluginSource() === source) {
        return undefined;
      }
      return { renderer, source };
    },
    {
      equals: (a, b) =>
        a?.source === b?.source &&
        a?.renderer.key === b?.renderer.key &&
        a?.renderer.signal === b?.renderer.signal,
    },
  );
  let localPoster: { scope: string; key: string; savedUrl?: string } | undefined;
  const videoScope = () =>
    scope(props.options.messageSendId, attachment().label, attachment().mimeType, props.gallery);
  const preview = createMemo(() => {
    if (props.presentation !== "preview" || attachment().kind !== "video" || !ready()) {
      localPoster = undefined;
      return undefined;
    }
    const src = model().safeAttachmentUrl;
    const url = attachment().url;
    const identity = videoScope();
    if (localPoster?.scope === identity && props.options.mediaReadAllowed !== false) {
      if (
        props.options.localSubmission &&
        !localPoster.savedUrl &&
        src?.startsWith("data:video/")
      ) {
        return localPoster.key;
      }
      if (
        isCanonicalInboundMediaSource(url) &&
        (!localPoster.savedUrl || localPoster.savedUrl === url) &&
        (model().resolved?.status === "checking" || (src && quickTimeSize()))
      ) {
        localPoster.savedUrl = url;
        return localPoster.key;
      }
    }
    const key =
      src &&
      model().openAttachmentSidebar &&
      (props.gallery || model().media?.playback === "native" || quickTimeSize())
        ? JSON.stringify([identity, url, attachment().artifactId, src, quickTimeSize()])
        : undefined;
    if (localPoster?.key !== key) {
      localPoster = undefined;
    }
    return key;
  });
  const tile = createMemo<{ identity: string; key?: string } | undefined>((previous) => {
    const key = preview();
    if (
      !key &&
      (props.presentation !== "preview" ||
        attachment().kind !== "video" ||
        props.options.mediaReadAllowed === false ||
        model().resolved?.status !== "checking" ||
        !model().openAttachmentSidebar)
    ) {
      return undefined;
    }
    const identity = scope(attachment().label, attachment().mimeType, props.gallery);
    const playback = attachment().playback;
    if (
      key ||
      props.gallery ||
      playback === "native" ||
      (playback === undefined &&
        previous?.identity === identity &&
        isCanonicalInboundMediaSource(attachment().url))
    ) {
      return { identity, key };
    }
    return undefined;
  });
  return (
    <Switch fallback={card()}>
      <Match when={tile()?.key}>
        {(key) => (
          <MessageVideoPreview
            key={key()}
            src={model().safeAttachmentUrl}
            native={model().media?.playback === "native"}
            quickTimeSize={quickTimeSize()}
            gallery={props.gallery}
            label={attachment().label}
            onPoster={(loaded) => {
              if (!loaded) {
                localPoster = undefined;
              } else if (
                props.options.localSubmission &&
                props.options.messageSendId &&
                attachment().url.startsWith("blob:") &&
                attachment().mimeType === "video/quicktime"
              ) {
                localPoster = { scope: videoScope(), key: key() };
              }
            }}
            onOpen={() => (props.onPlay ?? model().openAttachmentSidebar)?.()}
          />
        )}
      </Match>
      <Match when={tile()}>
        <div
          class="chat-video-preview__content chat-video-preview__content--poster"
          role="img"
          aria-label={title()}
          aria-busy="true"
        />
      </Match>
      <Match when={unavailable()}>
        <AssistantAttachmentStatusCard
          label={attachment().label}
          mimeType={attachment().mimeType}
          caption={
            model().resolved?.status === "unavailable" && props.item.nativeAudio
              ? props.item.audioCaption
              : undefined
          }
          badge={
            model().resolved?.status === "unavailable" ? t("chat.attachments.unavailable") : ""
          }
          reason={model().resolved?.reason}
          onRetry={model().resolved?.onRetry}
          retryTarget={model().imageAttachment ? attachment().label.trim() : undefined}
          onAllow={model().imageAttachment ? model().resolved?.onAllow : undefined}
          path={isLocalAssistantAttachmentSource(attachment().url) ? attachment().url : undefined}
        />
      </Match>
      <Match when={model().pastedText}>
        <ChatPastedText
          src={pastedTextSource()}
          sizeBytes={model().media?.sizeBytes ?? attachment().sizeBytes}
          scope={scope(attachment().url)}
          onOpen={model().openAttachmentSidebar}
          admission={props.admission}
        />
      </Match>
      <Match when={ready() && model().imageAttachment}>
        <openclaw-chat-svg-attachment
          prop:src={model().attachmentUrl}
          prop:sourceIdentity={attachment().url}
          prop:label={title()}
          prop:mimeType={attachment().mimeType ?? "image/svg+xml"}
          prop:sizeBytes={model().media?.sizeBytes}
          prop:downloadHref={safeAttachmentHref(model().attachmentUrl)}
          prop:onOpen={(src: string, release: () => void) =>
            openResolvedImage(
              props.options.onOpenImage,
              src,
              title(),
              release,
              props.options.onRequestOpenImage?.(),
            )
          }
          prop:onExpand={model().openAttachmentSidebar}
          prop:onMediaLoaded={props.onAssistantAttachmentLoaded}
        />
      </Match>
      <Match
        when={
          ready() &&
          (attachment().kind === "audio" || attachment().kind === "video") &&
          !model().safeAttachmentUrl
        }
      >
        <AssistantAttachmentStatusCard
          label={attachment().label}
          mimeType={attachment().mimeType}
          badge={t("chat.attachments.unavailable")}
          reason={t("chat.attachments.previewUnavailable")}
        />
      </Match>
      <Match
        when={
          ready() && (props.presentation ?? "inline") === "inline" && attachment().kind === "audio"
        }
      >
        <openclaw-chat-audio-player
          prop:src={model().safeAttachmentUrl}
          prop:sourceIdentity={attachment().url}
          prop:label={attachment().label}
          prop:mimeType={attachment().mimeType ?? ""}
          prop:playback={model().media?.playback}
          prop:authToken={model().media?.authToken}
          prop:sizeBytes={model().media?.sizeBytes}
          prop:serverDurationMs={model().media?.durationMs}
          prop:voiceNote={attachment().isVoiceNote === true || props.item.nativeAudio === true}
          prop:recording={props.item.nativeAudio === true}
          prop:caption={props.item.audioCaption}
          prop:onExpand={attachment().isVoiceNote ? undefined : model().openAttachmentSidebar}
          prop:onMediaLoaded={props.onAssistantAttachmentLoaded}
        />
      </Match>
      <Match
        when={
          ready() && (props.presentation ?? "inline") === "inline" && attachment().kind === "video"
        }
      >
        <openclaw-chat-video-player
          prop:src={model().safeAttachmentUrl}
          prop:sourceIdentity={attachment().url}
          prop:label={attachment().label}
          prop:mimeType={attachment().mimeType ?? ""}
          prop:playback={model().media?.playback}
          prop:authToken={model().media?.authToken}
          prop:sizeBytes={model().media?.sizeBytes}
          prop:mediaWidth={model().media?.width}
          prop:mediaHeight={model().media?.height}
          prop:autoplay={Boolean(props.onPlay)}
          prop:onExpand={model().openVideoOverlay}
          prop:onFallbackExpand={model().openAttachmentSidebar}
          prop:onMediaLoaded={props.onAssistantAttachmentLoaded}
        />
      </Match>
      <Match when={inlinePluginPreview()}>
        {(inlinePreview) => (
          <ChatLazyBoundary fallback={card()}>
            <LazyInlinePluginAttachmentPreview
              renderer={inlinePreview().renderer}
              label={attachment().label}
              mimeType={attachment().mimeType}
              sizeBytes={model().media?.sizeBytes ?? attachment().sizeBytes}
              source={inlinePreview().source}
              downloadHref={model().safeAttachmentUrl}
              onExpand={model().openAttachmentSidebar}
              onFailure={() => setFailedPluginSource(inlinePreview().source)}
              onLoaded={props.onAssistantAttachmentLoaded}
            />
          </ChatLazyBoundary>
        )}
      </Match>
    </Switch>
  );
}

export function MessageAttachmentAction(
  props: AttachmentProps & {
    item: AssistantAttachmentItem;
    render: (action: () => MessageMediaAction) => SolidJSX.Element;
  },
): SolidJSX.Element {
  return (
    <Show
      when={props.item.type === "attachment" && props.item}
      fallback={props.render(() => ({
        pending: false,
        onFindWorkspaceFile: attachmentFileSearch(props.item, props.options),
        reason:
          props.item.type === "attachment_error"
            ? attachmentFailureReason(props.item.attachment.code)
            : undefined,
      }))}
    >
      {(item) => (
        <ChatAttachmentAdmission
          attachments={[item().attachment]}
          options={props.options}
          render={(admission) => (
            <AttachmentActionContent
              item={item()}
              options={props.options}
              onOpenSidebar={props.onOpenSidebar}
              admission={admission}
              render={props.render}
            />
          )}
        />
      )}
    </Show>
  );
}

function AttachmentActionContent(
  props: AttachmentProps & {
    item: AttachmentItem;
    admission: AttachmentAdmission;
    render: (action: () => MessageMediaAction) => SolidJSX.Element;
  },
): SolidJSX.Element {
  const model = createAttachmentPresentation(props, "card");
  const action = createMemo<MessageMediaAction>(() => ({
    pending: !model().resolved || model().resolved?.status === "checking",
    reason:
      model().resolved?.status === "unavailable"
        ? (model().resolved?.reason ?? t("chat.attachments.unavailable"))
        : undefined,
    onOpen: model().resolved?.status === "unavailable" ? undefined : model().openAttachmentSidebar,
    onRetry: model().resolved?.status === "unavailable" ? model().resolved?.onRetry : undefined,
    onAllow:
      model().imageAttachment && model().resolved?.status === "unavailable"
        ? model().resolved?.onAllow
        : undefined,
    observeElement: props.admission.observeElement,
    onFocus: model().resolved?.status === "unavailable" ? undefined : props.admission.onAdmit,
  }));
  return props.render(action);
}
