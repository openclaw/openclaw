import { CONTROL_UI_SETTING_ID_ALIASES } from "../../../src/shared/control-ui-settings/index.ts";
import { configSettingId } from "./config-setting-id.ts";
import { listen } from "./reactive/listener.ts";
import { resolveScrollBehavior } from "./scroll-behavior.ts";
import { SETTINGS_ROW_SELECTOR } from "./settings-row-classes.ts";

const SETTINGS_ARRIVAL_ATTRIBUTE = "data-settings-arrival";
const ARRIVAL_WASH = "var(--accent-subtle)";
const ARRIVAL_MS = 2400;

const SETTLED_FRAMES = 4;
const MAX_SCROLL_FRAMES = 120;

function findSettingsTarget(root: HTMLElement, targetId: string): HTMLElement | null {
  for (let id = CONTROL_UI_SETTING_ID_ALIASES[targetId] ?? targetId; id;) {
    const target = root.ownerDocument.getElementById(id);
    if (target && root.contains(target)) {
      return target;
    }
    if (id.startsWith("mcp.servers.")) {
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
    id = /[.[]/u.test(parent) ? parent : "";
  }
  return null;
}

export function createPendingSettingsTarget(host: () => HTMLElement) {
  let targetId: string | null = null;
  let returning = false;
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
  const watchInput = () => {
    const doc = host().ownerDocument;
    stopInput = (["pointerdown", "keydown", "wheel"] as const).map((type) =>
      listen(doc, type, cancel, { capture: true, passive: true }),
    );
  };
  return {
    restore(pane: HTMLElement, top: number) {
      cancel();
      watchInput();
      frame = requestAnimationFrame(() => {
        cancel();
        pane.scrollTop = top;
      });
    },
    request(id: string | null, restoreFocus = false) {
      cancel();
      returning = restoreFocus;
      targetId = id;
      if (id) {
        watchInput();
      }
    },
    commit() {
      if (!targetId || frame !== null || (arrived?.isConnected && arrived.id === targetId)) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        const target = targetId ? findSettingsTarget(host(), targetId) : null;
        if (!target || target === arrived) {
          return;
        }
        const enclosing =
          targetId?.startsWith(target.id + ".") || targetId?.startsWith(target.id + "[");
        if (enclosing && arrived && !leave) {
          return;
        }
        leave?.();
        arrived = target;
        leave = arriveAtSettingsTarget(target, returning, () => {
          if (!enclosing || !targetId) {
            return cancel();
          }
          leave?.();
          leave = undefined;
        });
      });
    },
    stopWaiting() {
      targetId = null;
      if (!leave) {
        cancel();
      }
    },
    dispose: cancel,
  };
}

function arriveAtSettingsTarget(
  target: HTMLElement,
  returning: boolean,
  finish: () => void,
): (() => void) | undefined {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open) {
      parent.open = true;
    }
  }
  const behavior = resolveScrollBehavior();
  if (!target.matches(SETTINGS_ROW_SELECTOR)) {
    target.scrollIntoView?.({ behavior, block: "start" });
    finish();
    return undefined;
  }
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
    if (target.tabIndex < 0) {
      const title = target.ownerDocument.getElementById(`${target.id}-title`);
      if (title && target.contains(title)) {
        target.setAttribute("role", "group");
        target.setAttribute("aria-labelledby", title.id);
      }
      target.tabIndex = -1;
    }
    if (returning) {
      target.scrollIntoView({ block: "center", behavior: "instant" });
    }
    target.focus({ preventScroll: true });
  };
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
