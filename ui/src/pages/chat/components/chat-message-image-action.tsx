import type { JSX } from "@solidjs/web";
import { Show, createMemo } from "solid-js";
import {
  createMessageImagePresentation,
  type MessageImageProps,
} from "./chat-message-images-solid.tsx";
import type { MessageMediaAction } from "./chat-message-media-actions.ts";

export function MessageImageAction(
  props: MessageImageProps & { render: (action: () => MessageMediaAction) => JSX.Element },
): JSX.Element {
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
        const presentation = createMessageImagePresentation(props, "action");
        let pendingOpen: ((previewUrl: string) => void) | undefined;
        const open = (previewUrl?: string) => {
          const version = props.options.onRequestOpenImage?.();
          const show = (url: string) => presentation.openPreview(url, version);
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
