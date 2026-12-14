import type { ControlUiLinkReaderPreview } from "../../../src/shared/control-ui-link-reader.js";
import { resolveControlUiPaths } from "../app/browser.ts";
import { releasedSessionQuery } from "../app/released-session-query.ts";
import type { ChatLinkDisplay, ChatRowDisplay } from "../lib/chat/row-display-facts.ts";
import {
  SESSION_TITLE_TARGET_SELECTOR,
  sessionTitleRegistrar,
} from "./session-progress-hovercard-target.ts";

/** An absent title prepares the link while leaving its producer-owned label intact. */
export function stampSessionTitleLabel(
  element: HTMLElement,
  label: HTMLElement,
  title?: string,
): HTMLElement {
  let anchor = element;
  const storedLabel = element.classList.contains("markdown-session-link--stored");
  if (
    !(element instanceof HTMLAnchorElement) &&
    !element.hasAttribute("data-session-title-only") &&
    (element.classList.contains("markdown-session-link") ||
      (title && element.hasAttribute("data-session-href")))
  ) {
    anchor = document.createElement("a");
    for (const name of ["data-session-href", "data-session-key"]) {
      const value = element.getAttribute(name);
      if (value) {
        anchor.setAttribute(name, value);
      }
    }
    anchor.setAttribute("href", element.getAttribute("href") ?? element.dataset.sessionHref ?? "");
    anchor.className = "markdown-session-link";
    if (storedLabel) {
      anchor.classList.add("markdown-session-link--stored");
    }
    element.classList.remove("markdown-session-link");
    element.removeAttribute("href");
    element.removeAttribute("data-session-href");
    element.replaceWith(anchor);
    anchor.append(element);
  }
  if (storedLabel && anchor.classList.contains("markdown-session-link")) {
    if (!anchor.firstElementChild?.classList.contains("session-label")) {
      label.className = "session-label";
      label.replaceChildren(...anchor.childNodes);
      anchor.replaceChildren(label);
    }
    if (!anchor.classList.contains("markdown-session-link--titled")) {
      anchor.classList.add("markdown-session-link--titled");
    }
    return anchor;
  }
  if (title) {
    if (!anchor.classList.contains("markdown-session-link--titled")) {
      anchor.classList.add("markdown-session-link--titled");
    }
    if (label.className !== "session-label") {
      label.className = "session-label";
    }
    if (label.textContent !== title) {
      label.textContent = title;
    }
    if (anchor.firstChild !== label || anchor.childNodes.length !== 1) {
      anchor.replaceChildren(label);
    }
  }
  return anchor;
}

export const MARKDOWN_LINK_DISPLAY_TARGET_SELECTOR = `${SESSION_TITLE_TARGET_SELECTOR}, a.markdown-github-item`;

const linkReaderDisplays = new WeakMap<
  HTMLElement,
  { read: () => ChatLinkDisplay | undefined; write: (value: ChatLinkDisplay) => void }
>();

function linkDisplayIdentity(target: HTMLElement): { key: string; replaces?: string } | undefined {
  if (target.dataset.sessionKey && !target.dataset.sessionHref) {
    return { key: `session:${target.dataset.sessionKey}` };
  }
  const raw = target.dataset.sessionHref ?? target.getAttribute("href");
  const url = raw ? URL.parse(raw, globalThis.location.href) : null;
  const reader = target.classList.contains("markdown-github-item");
  if (
    !url ||
    url.username ||
    url.password ||
    (reader && url.search) ||
    !/^https?:$/u.test(url.protocol)
  ) {
    return undefined;
  }
  const key = `${reader ? "pr" : "session"}:${url.origin}${url.pathname}`;
  // Only the session selector identifies a title. Never persist the rest of the query.
  const session =
    url.search &&
    releasedSessionQuery(url, resolveControlUiPaths(location.pathname)[0])?.sessionKey;
  return session
    ? { key: `${key}?session=${encodeURIComponent(session)}`, replaces: key }
    : { key };
}

export function registerSessionTitleTarget(
  target: HTMLElement,
  label: HTMLElement,
  display?: ChatRowDisplay,
): () => void {
  const { key, replaces } = (display && linkDisplayIdentity(target)) ?? {};
  const read = () => (key ? display?.read()?.facts?.links?.[key] : undefined);
  const write = (value: ChatLinkDisplay) => {
    const saved = display?.read()?.facts?.links;
    const previous = key ? saved?.[key] : undefined;
    if (
      !(replaces && saved?.[replaces]) &&
      previous?.title === value.title &&
      previous?.badge?.label === value.badge?.label &&
      previous?.badge?.tone === value.badge?.tone
    ) {
      return;
    }
    if (
      key &&
      (!target.classList.contains("markdown-github-item") ||
        linkDisplayIdentity(target)?.key === key)
    ) {
      const links = { ...saved };
      if (replaces) {
        delete links[replaces];
      }
      if (value.title || value.badge) {
        links[key] = value;
      } else {
        delete links[key];
      }
      display?.write({ links });
    }
  };
  if (target.classList.contains("markdown-github-item")) {
    if (display && key) {
      linkReaderDisplays.set(target, { read, write });
      updateLinkReaderDisplay(target);
    }
    return () => linkReaderDisplays.delete(target);
  }
  const storedLabel = target.classList.contains("markdown-session-link--stored");
  const title = storedLabel ? undefined : read()?.title;
  const registeredTarget =
    storedLabel || title ? stampSessionTitleLabel(target, label, title) : target;
  let active = true;
  let release: (() => void) | undefined;
  void sessionTitleRegistrar.then((register) => {
    if (active) {
      release =
        display && !storedLabel
          ? register(registeredTarget, label, {
              title,
              onTitle: (nextTitle) => write({ ...read(), title: nextTitle }),
            })
          : register(registeredTarget, label);
    }
  });
  return () => {
    active = false;
    release?.();
  };
}

/** The existing reader owns fresh metadata; this binding records only its inline display. */
export function updateLinkReaderDisplay(
  anchor: HTMLElement,
  preview?: ControlUiLinkReaderPreview,
): void {
  const display = linkReaderDisplays.get(anchor);
  const badge = preview ? preview.badge : display?.read()?.badge;
  if (badge) {
    if (anchor.getAttribute("aria-description") !== badge.label) {
      anchor.setAttribute("aria-description", badge.label);
    }
    if (anchor.dataset.linkReaderTone !== badge.tone) {
      anchor.dataset.linkReaderTone = badge.tone;
    }
  } else {
    delete anchor.dataset.linkReaderTone;
    anchor.removeAttribute("aria-description");
  }
  if (preview) {
    display?.write({
      title: preview.title,
      ...(badge ? { badge: { label: badge.label, tone: badge.tone } } : {}),
    });
  }
}
