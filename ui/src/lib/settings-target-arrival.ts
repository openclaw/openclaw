import { CONTROL_UI_SETTING_ID_ALIASES } from "../../../src/shared/control-ui-settings/index.ts";
import { configSettingId } from "./config-setting-id.ts";
import { listen } from "./reactive/listener.ts";
import { resolveScrollBehavior } from "./scroll-behavior.ts";
import { SETTINGS_ROW_SELECTOR } from "./settings-row-classes.ts";

/** Only the desktop task-progress command requests keyboard editing on arrival. */
export function isTaskProgressSettingsShortcut(location: Pick<Location, "hash" | "search">) {
  return (
    location.hash === "#local.chatShowTaskProgress" &&
    new URLSearchParams(location.search).get("from") === "task-progress"
  );
}

/** Marks the setting a link brought the reader to. */
const SETTINGS_ARRIVAL_ATTRIBUTE = "data-settings-arrival";
const ARRIVAL_WASH = "var(--accent-subtle)";
const ARRIVAL_MS = 2400;

/** Frames a row holds its place before its scroll counts as finished. */
const SETTLED_FRAMES = 4;
/** A scroll that never settles still shows its mark. */
const MAX_SCROLL_FRAMES = 120;

/**
 * The element a settings link names inside `root`. A former setting ID resolves to its
 * current one. A setting that has no row yet, such as a field of an object the config does
 * not define, resolves to the nearest enclosing setting that is rendered.
 */
function findSettingsTarget(root: HTMLElement, targetId: string): HTMLElement | null {
  for (let id = CONTROL_UI_SETTING_ID_ALIASES[targetId] ?? targetId; id;) {
    const target = root.ownerDocument.getElementById(id);
    if (target && root.contains(target)) {
      return target;
    }
    if (id.startsWith("mcp.servers.")) {
      // A former dotted bookmark can split into server name and field path in
      // several ways. Use only a unique rendered canonical ID, never scan the page.
      const parts = id.slice("mcp.servers.".length).split(".");
      let legacy: HTMLElement | null = null;
      for (let end = 2; end <= parts.length; end++) {
        const server = parts.slice(0, end).join(".");
        if (!/^[\w.-]+$/u.test(server)) {
          break;
        }
        const key = configSettingId(["mcp", "servers", server, ...parts.slice(end)]);
        const row = key && root.ownerDocument.getElementById(key);
        if (row && root.contains(row)) {
          if (legacy) {
            legacy = null;
            break;
          }
          legacy = row;
        }
      }
      if (legacy) {
        return legacy;
      }
    }
    const parent = id.slice(0, Math.max(0, id.lastIndexOf("."), id.lastIndexOf("[")));
    // A single segment is a section key, never a setting ID.
    id = /[.[]/u.test(parent) ? parent : "";
  }
  return null;
}

/**
 * Holds the target a route named until its page has rendered it. `request` replaces the
 * target, `commit` looks for it after a render, and `dispose` drops it with its mark. A
 * page that redraws the row after a late read gets the mark on the new row, until the
 * reader acts.
 */
export function createPendingSettingsTarget(host: () => HTMLElement) {
  let targetId: string | null = null;
  let frame: number | null = null;
  let leave: (() => void) | undefined;
  let arrived: HTMLElement | undefined;
  let stopInput: Array<() => void> = [];
  const cancel = () => {
    targetId = null;
    for (const stop of stopInput) {
      stop();
    }
    stopInput = [];
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    leave?.();
    leave = undefined;
    arrived = undefined;
  };
  return {
    request(id: string | null) {
      cancel();
      targetId = id;
      if (id) {
        const doc = host().ownerDocument;
        stopInput = (["pointerdown", "keydown"] as const).map((type) =>
          listen(doc, type, cancel, { capture: true, passive: true }),
        );
      }
    },
    commit() {
      if (!targetId || frame !== null || (arrived?.isConnected && arrived.id === targetId)) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        // Settings routes share one live page; keep the document's ID lookup scoped to it.
        const target = targetId ? findSettingsTarget(host(), targetId) : null;
        // A mounted enclosing row is still provisional when the exact field renders later.
        if (!target || target === arrived) {
          return;
        }
        const enclosing =
          targetId?.startsWith(target.id + ".") || targetId?.startsWith(target.id + "[");
        if (enclosing && arrived && !leave) {
          return;
        } // Do not replay an expired fallback.
        leave?.();
        arrived = target;
        leave = arriveAtSettingsTarget(target, () => {
          if (!enclosing || !targetId) {
            return cancel();
          }
          // Clear the provisional tint, but keep looking for the requested field.
          leave?.();
          leave = undefined;
        });
      });
    },
    stopWaiting() {
      targetId = null;
      if (!leave) {
        cancel();
      } // A visible row may finish its normal highlight.
    },
    dispose: cancel,
  };
}

/**
 * Brings the target of a settings link into view. One setting row is centered, marked
 * after the scroll stops, and focused; a larger block keeps its top-aligned scroll.
 * Nothing is edited. Returns the cleanup for a pending or visible mark.
 */
function arriveAtSettingsTarget(target: HTMLElement, finish: () => void): (() => void) | undefined {
  // A row inside a closed disclosure has no place on screen to scroll to.
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open) {
      parent.open = true;
    }
  }
  const behavior = resolveScrollBehavior();
  if (!target.matches(SETTINGS_ROW_SELECTOR)) {
    target.scrollIntoView?.({ behavior, block: "start" });
    // Sections have no mark to restore. A redraw must not replay the scroll.
    finish();
    return undefined;
  }
  // Centered, the row keeps its neighbors for context and clears any sticky header.
  target.scrollIntoView?.({ behavior, block: "center" });
  const view = target.ownerDocument.defaultView;
  let frame: number | undefined;
  let unpaint: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    target.removeAttribute(SETTINGS_ARRIVAL_ATTRIBUTE);
    unpaint?.();
    unpaint = undefined;
    clearTimeout(timer);
  };
  const mark = () => {
    frame = undefined;
    target.setAttribute(SETTINGS_ARRIVAL_ATTRIBUTE, "");
    if (behavior === "smooth" && target.animate) {
      const tint = { backgroundColor: ARRIVAL_WASH };
      const wash = target.animate([tint, { ...tint, offset: 0.45 }, {}], {
        duration: ARRIVAL_MS,
        easing: "ease-in-out",
      });
      unpaint = () => wash.cancel();
    } else {
      const previous = target.style.backgroundColor;
      target.style.backgroundColor = ARRIVAL_WASH;
      unpaint = () => {
        target.style.backgroundColor = previous;
      };
    }
    timer = setTimeout(finish, ARRIVAL_MS);
    // Ordinary setting links focus the row, so a key press cannot edit its value.
    // A row that is a control itself, such as a disclosure's summary, already takes focus
    // and names itself.
    if (target.tabIndex < 0) {
      const title = target.ownerDocument.getElementById(`${target.id}-title`);
      if (title && target.contains(title)) {
        target.setAttribute("role", "group");
        target.setAttribute("aria-labelledby", title.id);
      }
      target.tabIndex = -1;
    }
    // The desktop progress menu opens its switch for immediate keyboard use.
    const focusTarget =
      target.id === "local.chatShowTaskProgress" &&
      isTaskProgressSettingsShortcut(target.ownerDocument.location)
        ? target.querySelector<HTMLInputElement>('input[role="switch"]')
        : null;
    (focusTarget ?? target).focus({ preventScroll: true });
  };
  // A fading mark is wasted while the row is still moving, so it waits for the scroll to end.
  let settledFrames = 0;
  let frames = 0;
  let lastTop = Number.NaN;
  const watch = () => {
    const top = target.getBoundingClientRect().top;
    settledFrames = top === lastTop ? settledFrames + 1 : 0;
    lastTop = top;
    frames += 1;
    if (settledFrames >= SETTLED_FRAMES || frames >= MAX_SCROLL_FRAMES || !view) {
      mark();
      return;
    }
    frame = view.requestAnimationFrame(watch);
  };
  watch();
  return () => {
    if (frame !== undefined) {
      view?.cancelAnimationFrame(frame);
      frame = undefined;
    }
    clear();
  };
}
