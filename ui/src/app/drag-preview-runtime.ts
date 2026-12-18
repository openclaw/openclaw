import type { DragPreview } from "./drag-preview.ts";
import { isNativeMacWebChromeHost } from "./native-web-chrome.ts";

type Styles = Readonly<Record<string, string>> | undefined;
type Dock = NonNullable<DragPreview["dock"]>;
type Rule<T> = readonly [selector: string, style: (value: T) => Styles];

type Channel<T> = {
  rules: readonly Rule<T>[];
  scope: (value: T) => ParentNode;
  accepts?: (element: Element, value: T) => boolean;
  targets?: Array<readonly [HTMLElement, Rule<T>[1]]>;
  scoped?: ParentNode;
  applied: Map<HTMLElement, Styles>;
};

const SHELL_RESERVE_PREFIXES = ["terminal", "browser", "link-reader", "assistant"];
const THREAD_ROOTS = ".chat, .new-session-page";

function shellReserve({ prefix, side, px }: Dock) {
  if (!SHELL_RESERVE_PREFIXES.includes(prefix)) {
    return undefined;
  }
  const terms = SHELL_RESERVE_PREFIXES.map((name) =>
    name === prefix ? `${px}px` : `var(--oc-${name}-reserve-${side}, 0px)`,
  );
  return `calc(${terms.join(" + ")})`;
}

function rightShellReserve(property: string) {
  return (dock: Dock): Styles => {
    const total = shellReserve(dock);
    return total && dock.side === "right" ? { [property]: total } : undefined;
  };
}

function panelReserve(reads: readonly string[]) {
  return ({ prefix, side, px }: Dock): Styles =>
    reads.includes(prefix) ? { [`--oc-${prefix}-reserve-${side}`]: `${px}px` } : undefined;
}

const nav: Channel<number> = {
  scope: () => document,
  rules: [
    [".shell", (px) => ({ "grid-template-columns": `${px}px minmax(0, 1fr)` })],
    [".shell > .shell-nav", (px) => ({ width: `${px}px` })],
    [".shell > .content", (px) => ({ "border-inline-start-width": `${px}px` })],
    [
      "openclaw-toast-host, .refresh-notice, .assistant-panel, openclaw-browser-panel, openclaw-desktop-panel, openclaw-terminal-panel",
      (px) => ({ "--shell-nav-width": `${px}px` }),
    ],
    [
      "openclaw-macos-titlebar-controls",
      (px) =>
        isNativeMacWebChromeHost()
          ? undefined
          : {
              "--shell-native-titlebar-controls-left": `calc(${px}px + var(--shell-content-leading-inset))`,
            },
    ],
  ],
  applied: new Map(),
};

const dock: Channel<Dock> = {
  scope: () => document,
  rules: [
    [
      ".shell > .content",
      (value) => {
        const total = shellReserve(value);
        return total === undefined
          ? undefined
          : {
              transition: "none",
              [value.side === "bottom" ? "margin-bottom" : "margin-right"]: total,
            };
      },
    ],
    [".shell-config-read-only", rightShellReserve("margin-right")],
    ["openclaw-toast-host, .refresh-notice", rightShellReserve("--shell-dock-reserve-right")],
    [".assistant-panel", panelReserve(["terminal", "browser", "link-reader"])],
    ["openclaw-browser-panel", panelReserve(["terminal"])],
    ["openclaw-desktop-panel", panelReserve(["terminal", "browser"])],
    ["openclaw-link-reader-panel", panelReserve(["terminal", "browser", "desktop"])],
  ],
  applied: new Map(),
};

const thread: Channel<NonNullable<DragPreview["thread"]>> = {
  scope: ({ root }) => root,
  accepts: (element, { root }) => element.closest(THREAD_ROOTS) === root,
  rules: [
    [
      ".chat-footer__context, .agent-chat__composer-shell, .chat-composer-neighbor-card, .chat-error, .creation-composer__loading, .new-session-page__draft",
      ({ width }) => ({ "--chat-thread-max-width": `${width}px` }),
    ],
    [".chat-thread-inner", ({ width }) => ({ "max-width": `${width}px` })],
  ],
  applied: new Map(),
};

function sync<T>(channel: Channel<T>, value: T | undefined) {
  const next = new Map<HTMLElement, Styles>();
  if (value === undefined) {
    channel.targets = undefined;
    channel.scoped = undefined;
  } else {
    const scope = channel.scope(value);
    if (!channel.targets || channel.scoped !== scope) {
      channel.scoped = scope;
      channel.targets = channel.rules.flatMap(([selector, style]) =>
        [...scope.querySelectorAll<HTMLElement>(selector)]
          .filter((element) => channel.accepts?.(element, value) ?? true)
          .map((element) => [element, style] as const),
      );
    }
    for (const [element, style] of channel.targets) {
      const styles = style(value);
      if (styles) {
        next.set(element, { ...next.get(element), ...styles });
      }
    }
  }
  for (const [element, previous] of channel.applied) {
    for (const property of Object.keys(previous ?? {})) {
      if (next.get(element)?.[property] === undefined) {
        element.style.removeProperty(property);
      }
    }
  }
  for (const [element, styles] of next) {
    for (const [property, entry] of Object.entries(styles ?? {})) {
      element.style.setProperty(property, entry);
    }
  }
  channel.applied = next;
}

let frame = 0;

export function renderDragPreview(state: DragPreview): void {
  sync(nav, state.nav);
  sync(dock, state.dock);
  if (!state.thread) {
    cancelAnimationFrame(frame);
    frame = 0;
    sync(thread, undefined);
  } else {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      sync(thread, state.thread);
    });
  }
}
