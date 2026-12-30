import type { MarkdownIt } from "markdown-it";
import {
  ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE,
  markdownItAssistantTranscriptRoles,
  type AssistantTranscriptRoleImageMeta,
} from "../../../packages/markdown-core/src/assistant-transcript.js";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import { t } from "../i18n/index.ts";
import { registerChatMediaEnglish } from "../i18n/locales/en-chat-media.ts";

registerChatMediaEnglish();

function renderAssistantTranscriptRoleMarker(text: string): string {
  return `<code class="assistant-transcript-role">${escapeHtml(text)}</code>`;
}

const linkedImageIndicesByTokens = new WeakMap<readonly { type: string }[], ReadonlySet<number>>();

function linkedImageIndices(tokens: readonly { type: string }[]): ReadonlySet<number> {
  const cached = linkedImageIndicesByTokens.get(tokens);
  if (cached) {
    return cached;
  }
  const linked = new Set<number>();
  let linkDepth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const tokenType = tokens[index]?.type;
    if (tokenType === "link_open") {
      linkDepth += 1;
    } else if (tokenType === "link_close") {
      linkDepth = Math.max(0, linkDepth - 1);
    } else if (tokenType === "image" && linkDepth > 0) {
      linked.add(index);
    }
  }
  linkedImageIndicesByTokens.set(tokens, linked);
  return linked;
}

function remoteImageUrl(src: string, relativeLinks: unknown): URL | null {
  if (relativeLinks === false && !src.startsWith("//") && !URL.canParse(src)) {
    return null;
  }
  if (!src || /^data:image\/[a-z0-9.+-]+;base64,/i.test(src)) {
    return null;
  }
  try {
    const url = typeof document === "undefined" ? new URL(src) : new URL(src, document.baseURI);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function renderAssistantTranscriptRoleImageLabel(
  text: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
): string {
  let rendered = "";
  let cursor = 0;
  for (const { start, end } of spans) {
    rendered += escapeHtml(text.slice(cursor, start));
    if (end > start) {
      rendered += renderAssistantTranscriptRoleMarker(text.slice(start, end));
    }
    cursor = end;
  }
  return rendered + escapeHtml(text.slice(cursor));
}

export function installAssistantTranscriptRoleMarkdown(md: MarkdownIt): void {
  md.use(markdownItAssistantTranscriptRoles, {
    isStructuralHtmlInline: (token) => token.meta?.taskListPlugin === true,
  });
  md.renderer.rules[ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE] = (tokens, index) => {
    const token = tokens[index];
    return token ? renderAssistantTranscriptRoleMarker(token.content) : "";
  };
  md.renderer.rules.image = (tokens, index, _rendererOptions, env) => {
    const token = tokens[index];
    if (!token) {
      return "";
    }
    const src = String(token.attrGet("src") ?? "").trim();
    const alt = token.content.trim() || "image";
    const roleMeta = (token.meta as AssistantTranscriptRoleImageMeta | undefined)
      ?.assistantTranscriptRoleImage;
    const linkedImage = linkedImageIndices(tokens).has(index);
    if (env?.remoteImages !== true && !/^data:image\/[a-z0-9.+-]+;base64,/i.test(src)) {
      const renderedLabel = roleMeta
        ? renderAssistantTranscriptRoleImageLabel(roleMeta.text, roleMeta.spans)
        : escapeHtml(alt);
      if (!remoteImageUrl(src, env?.relativeLinks)) {
        return renderedLabel;
      }
      const labelText = `${escapeHtml(t("chat.externalImage.notLoaded"))}: ${renderedLabel}`;
      if (env?.interactiveImages === true && env?.mode === "document" && !linkedImage) {
        const title = token.content.trim() ? alt : t("chat.imageLightbox.untitled");
        const label = `<span class="markdown-external-image"><span>${labelText}</span></span>`;
        const button = `<button class="markdown-inline-image-button markdown-inline-image-button--deferred" type="button" aria-label="${escapeHtml(t("chat.imageLightbox.open", { title }))}" data-image-src="${escapeHtml(src)}" data-image-alt="${escapeHtml(alt)}">${label}</button>`;
        return roleMeta
          ? `${renderAssistantTranscriptRoleMarker(`${t("sessionsView.assistant")}:`)} ${button}`
          : button;
      }
      const action = linkedImage
        ? ""
        : ` <a href="${escapeHtml(src)}">${escapeHtml(t("chat.externalImage.open"))}</a>`;
      return `<span class="markdown-external-image"><span>${labelText}</span>${action}</span>`;
    }
    const image = `<img class="markdown-inline-image" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
    const interactiveImage =
      linkedImage || env?.interactiveImages !== true
        ? image
        : `<button class="markdown-inline-image-button" type="button" aria-label="${escapeHtml(t("chat.imageLightbox.open", { title: token.content.trim() ? alt : t("chat.imageLightbox.untitled") }))}">${image}</button>`;
    return roleMeta
      ? `${renderAssistantTranscriptRoleMarker(`${t("sessionsView.assistant")}:`)} ${interactiveImage}`
      : interactiveImage;
  };
  md.renderer.rules.link_close = (tokens, index, options, env, renderer) => {
    const rendered = renderer.renderToken(tokens, index, options);
    if (env?.remoteImages === true) {
      return rendered;
    }
    let openIndex = index - 1;
    while (openIndex >= 0 && tokens[openIndex]?.type !== "link_open") {
      openIndex -= 1;
    }
    const open = tokens[openIndex];
    if (!open) {
      return rendered;
    }
    const href = String(open.attrGet("href") ?? "").trim();
    const actions: string[] = [];
    const seen = new Set<string>();
    for (let cursor = openIndex + 1; cursor < index; cursor += 1) {
      const token = tokens[cursor];
      if (token?.type !== "image") {
        continue;
      }
      const src = String(token.attrGet("src") ?? "").trim();
      if (!src || src === href || seen.has(src) || !remoteImageUrl(src, env?.relativeLinks)) {
        continue;
      }
      seen.add(src);
      actions.push(` <a href="${escapeHtml(src)}">${escapeHtml(t("chat.externalImage.open"))}</a>`);
    }
    return actions.length ? `${rendered}${actions.join("")}` : rendered;
  };
}

function normalizeHtmlTextContent(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\0/g, "");
}

export function createAssistantTranscriptPlainTextFallback(
  text: string,
  enabled: boolean,
): HTMLDivElement {
  const container = document.createElement("div");
  container.className = "markdown-plain-text-fallback";
  if (!enabled) {
    container.textContent = normalizeHtmlTextContent(text);
    return container;
  }
  const marker = document.createElement("code");
  marker.className = "assistant-transcript-role";
  marker.textContent = normalizeHtmlTextContent(`${t("sessionsView.assistant")}:`);
  const source = document.createElement("span");
  source.className = "markdown-plain-text-source";
  source.textContent = normalizeHtmlTextContent(text);
  container.append(marker, "\n", source);
  return container;
}
