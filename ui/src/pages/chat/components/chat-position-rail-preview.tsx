import { Show, createMemo } from "solid-js";
import { toSanitizedMarkdownPreview } from "../../../components/markdown.ts";
import { AgentIdentityAvatar } from "../../../components/solid/identity-avatar.tsx";
import { resolveMessageDisplayMarkdown } from "../../../lib/chat/message-display.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { MarkdownContent } from "./chat-message-text-view.tsx";
import type { PositionRailViewParams } from "./chat-position-rail-view.tsx";

export default function ChatPositionRailPreview(props: {
  marker: PositionRailViewParams["markers"][number];
  assistant: PositionRailViewParams["assistant"];
  markerLabel: string;
  bindPreview: PositionRailViewParams["bindPreview"];
}) {
  const message = createMemo(() => normalizeMessage(props.marker.message));
  const sender = () => (message().role === "user" ? message().sender : undefined);
  const html = createMemo(() =>
    toSanitizedMarkdownPreview(resolveMessageDisplayMarkdown(props.marker.message, message()), 140),
  );
  let label: HTMLElement | undefined;
  let copy: HTMLElement | undefined;
  const description = () =>
    `${label?.textContent?.trim() ?? ""} ${copy?.textContent?.trim() ?? ""}. ${t("chat.thread.positionMarkerHint")}`;
  return (
    <div
      ref={[
        elementRef((element) => {
          const bindPreview = props.bindPreview;
          bindPreview(element, description);
          return () => bindPreview();
        }),
      ]}
      class="chat-position-rail__preview"
      aria-hidden="true"
    >
      <div class="chat-position-rail__preview-header">
        <Show
          when={props.marker.role === "assistant" && props.assistant}
          fallback={<ChatAuthorAvatar sender={sender()} />}
        >
          <span class="chat-author-avatar" role="img" aria-label={props.markerLabel}>
            <AgentIdentityAvatar agent={props.assistant!} />
          </span>
        </Show>
        <span ref={(element) => (label = element)} class="chat-position-rail__preview-label">
          {(sender() ? message().senderLabel : null) ?? props.markerLabel}
        </span>
      </div>
      {/* Preview links stay inert; the marker owns keyboard navigation. */}
      <div ref={(element) => (copy = element)} class="chat-position-rail__preview-copy" inert>
        <Show when={Boolean(html())} fallback={t("chat.attachments.previewUnavailable")}>
          <MarkdownContent content={html()} />
        </Show>
      </div>
    </div>
  );
}
