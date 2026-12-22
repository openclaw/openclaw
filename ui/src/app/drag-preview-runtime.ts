import type { DragPreview } from "./drag-preview.ts";
import { isNativeMacWebChromeHost } from "./native-web-chrome.ts";

type Declarations = Readonly<Record<string, string>> | undefined;
type Dock = NonNullable<DragPreview["dock"]>;
type Thread = NonNullable<DragPreview["thread"]>;

const SHELL_RESERVE_PREFIXES = ["terminal", "browser", "link-reader", "assistant"];
const PANEL_RESERVES: ReadonlyArray<readonly [string, readonly string[]]> = [
  [".assistant-panel", ["terminal", "browser", "link-reader"]],
  ["openclaw-browser-panel", ["terminal"]],
  ["openclaw-desktop-panel", ["terminal", "browser"]],
  ["openclaw-link-reader-panel", ["terminal", "browser", "desktop"]],
];
const THREAD_ROOT = "data-drag-preview-root";
const THREAD_WIDTH_READERS =
  ".chat-footer__context, .agent-chat__composer-shell, .chat-composer-neighbor-card, .chat-error, .creation-composer__loading, .new-session-page__draft";

function rule(selector: string, declarations: Declarations) {
  if (!declarations) {
    return "";
  }
  const body = Object.entries(declarations)
    .map(([property, value]) => `${property}: ${value} !important;`)
    .join(" ");
  return `${selector} { ${body} }`;
}

function shellReserve({ prefix, side, px }: Dock) {
  if (!SHELL_RESERVE_PREFIXES.includes(prefix)) {
    return undefined;
  }
  const terms = SHELL_RESERVE_PREFIXES.map((name) =>
    name === prefix ? `${px}px` : `var(--oc-${name}-reserve-${side}, 0px)`,
  );
  return `calc(${terms.join(" + ")})`;
}

function navRules(nav: number) {
  const px = `${nav}px`;
  return [
    rule(".shell", { "grid-template-columns": `${px} minmax(0, 1fr)` }),
    rule(".shell > .shell-nav", { width: px }),
    rule(".shell > .content", { "border-inline-start-width": px }),
    rule(
      "openclaw-toast-host, .refresh-notice, .assistant-panel, openclaw-browser-panel, openclaw-desktop-panel, openclaw-terminal-panel",
      { "--shell-nav-width": px },
    ),
    rule(
      "openclaw-macos-titlebar-controls",
      isNativeMacWebChromeHost()
        ? undefined
        : {
            "--shell-native-titlebar-controls-left": `calc(${px} + var(--shell-content-leading-inset))`,
          },
    ),
  ];
}

function dockRules(dock: Dock) {
  const total = shellReserve(dock);
  const right = dock.side === "right" ? total : undefined;
  return [
    rule(
      ".shell > .content",
      total === undefined
        ? undefined
        : {
            transition: "none",
            [dock.side === "bottom" ? "margin-bottom" : "margin-right"]: total,
          },
    ),
    rule(".shell-config-read-only", right === undefined ? undefined : { "margin-right": right }),
    rule(
      "openclaw-toast-host, .refresh-notice",
      right === undefined ? undefined : { "--shell-dock-reserve-right": right },
    ),
    ...PANEL_RESERVES.map(([selector, reads]) =>
      rule(
        selector,
        reads.includes(dock.prefix)
          ? { [`--oc-${dock.prefix}-reserve-${dock.side}`]: `${dock.px}px` }
          : undefined,
      ),
    ),
  ];
}

function threadRules({ width }: Thread) {
  const px = `${width}px`;
  return [
    rule(`[${THREAD_ROOT}] :is(${THREAD_WIDTH_READERS})`, { "--chat-thread-max-width": px }),
    rule(`[${THREAD_ROOT}] .chat-thread-inner`, { "max-width": px }),
  ];
}

const sheets = new Map<string, HTMLStyleElement>();

function write(channel: string, rules: readonly string[]) {
  const text = rules.filter(Boolean).join("\n");
  const sheet = sheets.get(channel);
  if (!text) {
    sheet?.remove();
    sheets.delete(channel);
  } else if (!sheet) {
    const created = document.createElement("style");
    created.dataset.dragPreview = channel;
    created.textContent = text;
    document.head.append(created);
    sheets.set(channel, created);
  } else if (sheet.textContent !== text) {
    sheet.textContent = text;
  }
}

let threadRoot: Element | undefined;
let frame = 0;

function writeThread(thread: Thread | undefined) {
  if (threadRoot !== thread?.root) {
    threadRoot?.removeAttribute(THREAD_ROOT);
    threadRoot = thread?.root;
    threadRoot?.setAttribute(THREAD_ROOT, "");
  }
  write("thread", thread ? threadRules(thread) : []);
}

export function renderDragPreview(state: DragPreview): void {
  write("nav", state.nav === undefined ? [] : navRules(state.nav));
  write("dock", state.dock ? dockRules(state.dock) : []);
  if (!state.thread) {
    cancelAnimationFrame(frame);
    frame = 0;
    writeThread(undefined);
  } else {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      writeThread(state.thread);
    });
  }
}
