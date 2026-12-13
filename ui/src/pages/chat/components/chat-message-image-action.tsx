import type { JSX } from "@solidjs/web";
import { Show, createMemo } from "solid-js";
import { openMessageImage } from "./chat-message-image-open.ts";
import {
  createMessageImagePresentation,
  type MessageImageProps,
} from "./chat-message-images-solid.tsx";
import type { MessageMediaAction } from "./chat-message-media-actions.ts";

/** Catalogs consume the same admitted image resource and viewer as transcript tiles. */
export function MessageImageAction(
  props: MessageImageProps & { render: (action: () => MessageMediaAction) => JSX.Element },
): JSX.Element {
  // Match the transcript slot's retirement when its scope or policy changes.
  const scope = () =>
    JSON.stringify([
      props.options.sessionKey,
      props.options.agentId,
      props.options.connectionEpoch,
      props.options.resourceBasePath,
      props.options.authToken,
      props.options.policyKey,
      props.options.canonicalMessageKey,
    ]);
  return (
    <Show when={scope()} keyed>
      {(_scope) => {
        const presentation = createMessageImagePresentation(props);
        // A selection made before the preview arrived opens the preview this row then shows.
        let pendingOpen: ((previewUrl: string) => void) | undefined;
        const open = (previewUrl?: string) => {
          const version = props.options.onRequestOpenImage?.();
          const show = (url: string) =>
            openMessageImage(props.image, url, props.options, version, presentation.previewWidth);
          if (previewUrl) {
            show(previewUrl);
          } else {
            pendingOpen = show;
            presentation.admit();
          }
        };
        const action = createMemo<MessageMediaAction>(() => {
          const { actions, state, reason, previewUrl } = presentation.model();
          const show = pendingOpen;
          if (show && (previewUrl || reason !== undefined)) {
            // The row's own preview opens the viewer; a failed preview drops the selection.
            pendingOpen = undefined;
            if (previewUrl) {
              queueMicrotask(() => show(previewUrl));
            }
          }
          return {
            ...actions,
            pending: state === "loading",
            reason,
            previewUrl,
            observeElement: presentation.observeFrame,
            onFocus: state === "unavailable" ? undefined : presentation.admit,
            onOpen:
              previewUrl || (state === "loading" && props.options.mediaReadAllowed !== false)
                ? () => open(previewUrl)
                : undefined,
          };
        });
        return props.render(action);
      }}
    </Show>
  );
}
