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
    element.classList.remove("markdown-session-link");
    element.removeAttribute("href");
    element.removeAttribute("data-session-href");
    element.replaceWith(anchor);
    anchor.append(element);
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

export function ownsSessionTitleLabel(
  target: HTMLElement,
  label: HTMLElement,
  title: string | undefined,
): boolean {
  return (
    title !== undefined &&
    target.classList.contains("markdown-session-link--titled") &&
    label.classList.contains("session-label") &&
    label.parentElement === target &&
    target.firstChild === label &&
    target.childNodes.length === 1 &&
    label.textContent === title
  );
}

export const MARKDOWN_LINK_DISPLAY_TARGET_SELECTOR = `${SESSION_TITLE_TARGET_SELECTOR}, a.markdown-github-item`;

const linkReaderDisplays = new WeakMap<
  HTMLElement,
  { read: () => ChatLinkDisplay | undefined; write: (value: ChatLinkDisplay) => void }
>();

export function sessionLinkDisplayIdentity(
  sessionKey: string,
  href: string,
): { key: string; replaces?: string } | undefined {
  if (sessionKey && !href) {
    return { key: `session:${sessionKey}` };
  }
  const url = href ? URL.parse(href, globalThis.location.href) : null;
  if (!url || url.username || url.password || !/^https?:$/u.test(url.protocol)) {
    return undefined;
  }
  const key = `session:${url.origin}${url.pathname}`;
  const session =
    url.search &&
    releasedSessionQuery(url, resolveControlUiPaths(location.pathname)[0])?.sessionKey;
  return session
    ? { key: `${key}?session=${encodeURIComponent(session)}`, replaces: key }
    : { key };
}

function linkDisplayIdentity(target: HTMLElement): { key: string; replaces?: string } | undefined {
  if (!target.classList.contains("markdown-github-item")) {
    return sessionLinkDisplayIdentity(
      target.dataset.sessionKey ?? "",
      target.dataset.sessionHref ??
        (target.dataset.sessionKey ? "" : (target.getAttribute("href") ?? "")),
    );
  }
  const raw = target.getAttribute("href");
  const url = raw ? URL.parse(raw, globalThis.location.href) : null;
  return url && !url.username && !url.password && !url.search && /^https?:$/u.test(url.protocol)
    ? { key: `pr:${url.origin}${url.pathname}` }
    : undefined;
}

export type SessionLinkTitleConfirmation = (
  title: string | null,
  sessionKey?: string,
  lookupReference?: string,
) => void;

type SessionLabelTitle = string | null | undefined;
type SessionLabelProducer = { read: () => SessionLabelTitle };
type SessionLabelDisplay = {
  value: ChatLinkDisplay;
  producers: Set<SessionLabelProducer>;
  observed: boolean;
  confirmedTitle?: SessionLabelTitle;
  retainedTitle?: SessionLabelTitle;
  releasedTitle?: SessionLabelTitle;
};
const sessionLabelDisplays = new WeakMap<ChatLinkDisplay, SessionLabelDisplay>();

function confirmSessionLabel(value: ChatLinkDisplay, title: SessionLabelTitle): void {
  const display = sessionLabelDisplays.get(value);
  if (!display) {
    return;
  }
  const active = readActiveSessionLabel(display);
  const retained = display.producers.size ? display.releasedTitle : display.retainedTitle;
  if (
    active === undefined &&
    retained === undefined &&
    (display.observed || display.producers.size)
  ) {
    if (!display.observed) {
      display.confirmedTitle = title;
    }
    return;
  }
  display.observed = true;
  display.confirmedTitle = title;
  if (!display.producers.size) {
    display.retainedTitle = title;
  }
  if (display.releasedTitle !== undefined) {
    display.releasedTitle = title;
  }
}

function readActiveSessionLabel(display: SessionLabelDisplay): SessionLabelTitle {
  let empty = false;
  for (const producer of display.producers) {
    const title = producer.read();
    if (typeof title === "string") {
      return title;
    }
    empty ||= title === null;
  }
  return empty ? null : undefined;
}

function readSessionLabel(display: SessionLabelDisplay): SessionLabelTitle {
  const active = readActiveSessionLabel(display);
  if (active !== undefined) {
    return active;
  }
  if (display.producers.size) {
    display.retainedTitle = display.releasedTitle;
    return display.releasedTitle;
  }
  return display.retainedTitle;
}

export function readSessionLinkDisplayTitle(
  value: ChatLinkDisplay,
  readCurrent: () => SessionLabelTitle,
): string | undefined {
  const display = sessionLabelDisplays.get(value);
  if (!display) {
    return readCurrent() ?? undefined;
  }
  const active = readActiveSessionLabel(display);
  if (active !== undefined) {
    return active ?? undefined;
  }
  const retained = display.producers.size ? "releasedTitle" : "retainedTitle";
  if (display[retained] === undefined && display.observed) {
    display.retainedTitle = undefined;
    return undefined;
  }
  const current = readCurrent();
  return (display.observed ? display[retained] : current) ?? undefined;
}

export function confirmSessionLinkDisplayTitle(
  display: ChatRowDisplay | undefined,
  reference: string,
  title: string | null,
  sessionKey?: string,
  lookupReference?: string,
): void {
  display?.confirmSessionLinks?.({ reference, title, sessionKey, lookupReference }, (value) =>
    confirmSessionLabel(value, title),
  );
}

function createSessionLabelDisplay(label: HTMLElement, previous: ChatLinkDisplay | undefined) {
  let currentLabel: HTMLElement | undefined = label;
  let currentTarget: HTMLElement | undefined = label.parentElement ?? undefined;
  let display = previous && sessionLabelDisplays.get(previous);
  let currentTitle: SessionLabelTitle =
    display?.producers.size === 0 ? display.retainedTitle : previous?.title;
  if (!display) {
    const producers = new Set<SessionLabelProducer>();
    const value: ChatLinkDisplay = {
      get title() {
        return display ? (readSessionLabel(display) ?? undefined) : undefined;
      },
    };
    display = {
      value,
      producers,
      observed: currentTitle !== undefined,
      retainedTitle: currentTitle,
    };
    sessionLabelDisplays.set(value, display);
  }
  const producer: SessionLabelProducer = {
    read: () => {
      if (currentTitle === null) {
        return null;
      }
      if (
        !currentLabel ||
        !currentTarget ||
        !ownsSessionTitleLabel(currentTarget, currentLabel, currentTitle)
      ) {
        currentTitle = undefined;
      }
      return currentTitle;
    },
  };
  display.releasedTitle = undefined;
  display.producers.add(producer);
  const owner = display;
  return {
    value: owner.value,
    update(nextTitle: string | undefined) {
      const producerChanged = currentTitle !== (nextTitle ?? null);
      owner.confirmedTitle = nextTitle ?? null;
      currentTarget = currentLabel?.parentElement ?? undefined;
      owner.observed = true;
      currentTitle = nextTitle ?? null;
      if (nextTitle === undefined) {
        owner.releasedTitle = null;
      }
      const title = readSessionLabel(owner);
      const changed = owner.retainedTitle !== title;
      owner.retainedTitle = title;
      return changed || producerChanged;
    },
    release() {
      const title = producer.read();
      if (title !== undefined) {
        owner.releasedTitle = owner.confirmedTitle === undefined ? title : owner.confirmedTitle;
      }
      owner.producers.delete(producer);
      if (owner.producers.size === 0) {
        owner.retainedTitle = owner.releasedTitle;
        owner.releasedTitle = undefined;
      }
      currentLabel = undefined;
      currentTarget = undefined;
      currentTitle = undefined;
    },
  };
}

export function registerSessionTitleTarget(
  target: HTMLElement,
  label: HTMLElement,
  display?: ChatRowDisplay,
): () => void {
  const { key, replaces } = (display && linkDisplayIdentity(target)) ?? {};
  const reader = target.classList.contains("markdown-github-item");
  const readLinks = () => display?.read()?.facts?.links;
  const read = () => (key ? readLinks()?.[key] : undefined);
  const write = (value: ChatLinkDisplay) => {
    const saved = readLinks();
    const previous = key ? saved?.[key] : undefined;
    if (
      reader &&
      !(replaces && saved?.[replaces]) &&
      previous?.title === value.title &&
      previous?.badge?.label === value.badge?.label &&
      previous?.badge?.tone === value.badge?.tone
    ) {
      return;
    }
    if (key && (!reader || linkDisplayIdentity(target)?.key === key)) {
      const links = { ...saved };
      if (replaces) {
        delete links[replaces];
      }
      if (!reader || value.title || value.badge) {
        links[key] = value;
      } else {
        delete links[key];
      }
      display?.write({ links });
    }
  };
  if (reader) {
    if (display && key) {
      linkReaderDisplays.set(target, { read, write });
      updateLinkReaderDisplay(target);
    }
    return () => linkReaderDisplays.delete(target);
  }
  const title = read()?.title;
  const registeredTarget = title ? stampSessionTitleLabel(target, label, title) : target;
  const tracked = display && key ? createSessionLabelDisplay(label, read()) : undefined;
  if (tracked) {
    write(tracked.value);
  }
  const onTitle = (nextTitle: string | undefined) => {
    const changed = tracked?.update(nextTitle);
    if (tracked && (changed || read() !== tracked.value)) {
      write(tracked.value);
    }
  };
  const onConfirmed: SessionLinkTitleConfirmation = (nextTitle, sessionKey, lookupReference) => {
    if (tracked && read() !== tracked.value) {
      write(tracked.value);
    }
    if (key) {
      confirmSessionLinkDisplayTitle(display, key, nextTitle, sessionKey, lookupReference);
    }
  };
  let active = true;
  let release: (() => void) | undefined;
  void sessionTitleRegistrar.then((register) => {
    if (active) {
      release = display
        ? register(registeredTarget, label, {
            title,
            onTitle,
            onConfirmed,
          })
        : register(registeredTarget, label);
    }
  });
  return () => {
    active = false;
    release?.();
    tracked?.release();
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
