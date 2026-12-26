import type { JSX } from "@solidjs/web";
import { Show, createSignal, onSettled, useContext } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { requestVideoPoster } from "../../../lib/media/video-poster.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { attachmentContextCopyRef } from "./chat-attachment-context-copy.ts";
import { observeChatAttachmentViewport } from "./chat-attachment-viewport.ts";

registerEnglishCatalog(registerChatMediaEnglish);

type VideoPreviewProps = {
  key: string;
  src?: string;
  onPoster?: (loaded: boolean) => void;
  native: boolean;
  quickTimeSize?: number;
  gallery?: boolean;
  label: string;
  onOpen: () => void;
};

export function MessageVideoPreview(props: VideoPreviewProps): JSX.Element {
  return (
    <Show when={props.key} keyed>
      {(_key) => <VideoPreviewContent {...props} />}
    </Show>
  );
}

function VideoPreviewContent(props: VideoPreviewProps): JSX.Element {
  const presented = useContext(ContentPresentation);
  const [posterFailed, setPosterFailed] = createSignal(false);
  const withoutPoster = () =>
    (props.src && !props.native && !props.quickTimeSize) || posterFailed();
  const copySource = () => ({ name: props.label, href: props.src });
  const downloadLabel = () => t("chat.mediaPlayer.download", { filename: props.label });
  let button!: HTMLButtonElement;
  function VideoPoster(childProps: {
    getTarget: () => HTMLElement;
    onFailed: () => void;
  }): JSX.Element {
    const [posterUrl, setPosterUrl] = createSignal<string>();
    let active = true;
    let controller: AbortController | undefined;
    let currentPoster: string | undefined;
    const release = () => {
      controller?.abort();
      controller = undefined;
      if (currentPoster) {
        props.onPoster?.(false);
        URL.revokeObjectURL(currentPoster);
      }
      currentPoster = undefined;
    };
    const requestPoster = () => {
      if (!active || controller || !props.src) {
        return;
      }
      const request = new AbortController();
      controller = request;
      void requestVideoPoster({
        key: props.key,
        src: props.src,
        quickTimeSize: props.quickTimeSize,
        width: props.gallery ? 256 : 400,
        height: props.gallery ? 256 : 225,
        signal: request.signal,
      }).then((blob) => {
        if (request.signal.aborted) {
          return;
        }
        if (blob) {
          currentPoster = URL.createObjectURL(blob);
          setPosterUrl(currentPoster);
        } else {
          childProps.onFailed();
        }
      });
    };
    onSettled(() => {
      const stopObserving = observeChatAttachmentViewport(
        childProps.getTarget(),
        requestPoster,
        () => {
          if (active) {
            release();
            setPosterUrl(undefined);
          }
        },
      );
      return () => {
        active = false;
        stopObserving();
        release();
      };
    });
    return (
      <Show
        when={posterUrl()}
        fallback={<span class="chat-message-image chat-video-preview__placeholder" />}
      >
        {(url) => (
          <img
            class="chat-message-image"
            src={url()}
            alt={props.label}
            onLoad={() => props.onPoster?.(true)}
            onError={() => {
              release();
              childProps.onFailed();
            }}
          />
        )}
      </Show>
    );
  }

  return (
    <div
      ref={attachmentContextCopyRef(copySource)}
      class="chat-video-preview__content chat-video-preview__content--poster"
    >
      <button
        ref={(element) => {
          button = element;
        }}
        type="button"
        class="chat-message-image-button"
        aria-label={`${t("chat.mediaPlayer.play")}: ${props.label}`}
        title={props.label}
        disabled={!props.src}
        onClick={() => props.onOpen()}
      >
        <Show
          when={presented() && !withoutPoster()}
          fallback={<span class="chat-message-image chat-video-preview__placeholder" />}
        >
          <VideoPoster getTarget={() => button} onFailed={() => setPosterFailed(true)} />
        </Show>
        <span class="chat-video-preview__play" aria-hidden="true">
          <Icon name="play" />
        </span>
        <span class="chat-video-preview__filename" aria-hidden="true">
          <bdi>{props.label}</bdi>
        </span>
      </button>
      <Show when={props.src}>
        <a
          class="chat-video-preview__download chat-image-action"
          href={props.src}
          download={props.label}
          target="_blank"
          rel="noreferrer"
          aria-label={downloadLabel()}
          title={downloadLabel()}
        >
          <Icon name="download" />
        </a>
      </Show>
    </div>
  );
}
