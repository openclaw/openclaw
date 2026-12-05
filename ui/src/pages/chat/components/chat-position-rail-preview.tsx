import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Show, createMemo, onSettled } from "solid-js";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
} from "../../../components/markdown-render-options.ts";
import {
  normalizeMarkdownInput,
  parseMarkdownTokens,
  renderSanitizedMarkdown,
  toSanitizedMarkdownHtml,
} from "../../../components/markdown.ts";
import { AgentIdentityAvatar } from "../../../components/solid/identity-avatar.tsx";
import { resolveMessageDisplayMarkdown } from "../../../lib/chat/message-display.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { markdownContentHtml } from "../../../lib/markdown-content.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { MarkdownContent } from "./chat-message-text-view.tsx";
import type { PositionRailViewParams } from "./chat-position-rail-view.tsx";

/** Keep the source cap, but don't let the excerpt decide whether this message has a palette. */
function toSanitizedMarkdownPreview(markdown: string, limit: number): string {
  const prefix = truncateUtf16Safe(markdown.trim(), limit);
  const options = { codeBlockChrome: "none" } as const;
  if (prefix === markdown || (!prefix.includes("#") && !prefix.includes("&"))) {
    return toSanitizedMarkdownHtml(prefix, options);
  }
  const source = normalizeMarkdownInput(markdown);
  const env = normalizeMarkdownRenderOptions(options);
  const full = { ...env };
  if (source.length <= MARKDOWN_PARSE_LIMIT) {
    try {
      const blocks = parseMarkdownTokens(source, full);
      if (full.hexPalette) {
        env.hexPalette = (color) =>
          blocks.some((block) =>
            block.children?.some((token) => token.type === "hex_color" && token.content === color),
          );
      }
    } catch {
      // The full message falls back to literal text if parsing fails.
      env.hexPalette = false;
    }
  }
  env.hexPalette ??= false;
  return markdownContentHtml(renderSanitizedMarkdown(normalizeMarkdownInput(prefix), env));
}

export default function ChatPositionRailPreview(props: {
  marker: PositionRailViewParams["markers"][number];
  assistant: PositionRailViewParams["assistant"];
  markerLabel: string;
  bindPreview: PositionRailViewParams["bindPreview"];
  dismissPreview: PositionRailViewParams["dismissPreview"];
  resolveLiveMessage: PositionRailViewParams["resolveLiveMessage"];
}) {
  const source = createMemo(
    () => props.resolveLiveMessage?.(props.marker.message) ?? props.marker.message,
  );
  const message = createMemo(() => normalizeMessage(source()));
  const sender = () => (message().role === "user" ? message().sender : undefined);
  const html = createMemo(() =>
    toSanitizedMarkdownPreview(resolveMessageDisplayMarkdown(source(), message()), 140),
  );
  let preview!: HTMLElement;
  let label!: HTMLElement;
  let copy!: HTMLElement;
  onSettled(() => {
    const bind = props.bindPreview;
    bind((marker, center, height) => {
      if (!marker) {
        return;
      }
      const description = `${label.textContent.trim()} ${copy.textContent.trim()}. ${t("chat.thread.positionMarkerHint")}`;
      if (marker.getAttribute("aria-description") !== description) {
        marker.setAttribute("aria-description", description);
      }
      preview.style.setProperty("--chat-position-preview", `${center}px`);
      preview.style.visibility = center < 0 || center > height ? "hidden" : "";
    });
    const stop = listen(preview.ownerDocument.defaultView!, "keydown", props.dismissPreview);
    return () => {
      stop();
      bind();
    };
  });
  return (
    <div
      ref={(element) => (preview = element)}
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
