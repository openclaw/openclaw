import { createMemo, createSignal, onSettled, Show } from "solid-js";
import {
  COMPACT_HEIGHT,
  COMPACT_WIDTH,
  KEYBOARD_MIN_SHRINK,
  MOBILE_NAV_MAX_WIDTH,
  shellViewport,
} from "../../../app/shell-viewport.ts";
import { containsComposed, registryFor } from "../../../components/overlay-registry.ts";
import { isAndroidBrowserPlatform } from "../../../lib/browser-platform.ts";
import {
  composerInputElement,
  focusComposerInput,
  preserveComposerActionTarget,
} from "../../../lib/composer-input.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createMediaQuery } from "../../../lib/reactive/platform.ts";
import { adjustTextareaHeight } from "./chat-composer-dom.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

const PHONE_COMPOSER_QUERY = shellViewport.compactHeaderQuery;

const KEYBOARD_DISMISS_MS = 500;

shellViewport.registerChatDrawerKeyboard((viewport, isChatRoute, visibleHeight, schedule) => {
  let portrait: { width: number; height: number } | undefined;
  let chatWidth = 0;
  let chatHeight = 0;
  let dismissal: number | undefined;
  let drawerHold = false;
  const drawerLayout = (layoutWidth: number, height: number) =>
    (layoutWidth <= MOBILE_NAV_MAX_WIDTH && height >= layoutWidth) ||
    (layoutWidth <= COMPACT_WIDTH && height <= COMPACT_HEIGHT);
  const holdingDrawer = () => drawerHold || dismissal !== undefined;
  const drawerRecovered = (layoutHeight: number) => {
    const { height, scale } = viewport;
    const unscaledHeight = height * scale;
    return (
      height > 0 &&
      scale > 0 &&
      Number.isFinite(unscaledHeight) &&
      Math.round(unscaledHeight) >= Math.max(chatHeight, layoutHeight)
    );
  };
  const matches = () => {
    const height = visibleHeight();
    return (
      chatWidth === window.innerWidth &&
      drawerLayout(chatWidth, chatHeight) &&
      (holdingDrawer() ||
        chatHeight - window.innerHeight >= KEYBOARD_MIN_SHRINK ||
        (viewport.scale === 1 &&
          (chatHeight - height >= KEYBOARD_MIN_SHRINK ||
            (Math.round(height) <= chatHeight && window.innerHeight > chatHeight)))) &&
      isChatRoute()
    );
  };
  const inChatComposer = (target: EventTarget | null) =>
    target instanceof Element &&
    target.closest("openclaw-chat-pane .agent-chat__composer-combobox");
  const trackChatInput = (focused: boolean, keyboard: boolean) => {
    const { innerWidth, innerHeight } = window;
    if ((!focused || drawerHold) && holdingDrawer() && !drawerRecovered(innerHeight) && matches()) {
      return;
    }
    window.clearTimeout(dismissal);
    dismissal = undefined;
    drawerHold = false;
    if (!focused || !inChatComposer(document.activeElement) || !isChatRoute()) {
      chatWidth = 0;
      portrait = undefined;
      return;
    }
    if (
      innerHeight >= innerWidth &&
      (portrait?.width !== innerWidth || innerHeight > portrait.height)
    ) {
      portrait = { width: innerWidth, height: innerHeight };
    }
    if (portrait?.width === innerWidth) {
      chatHeight = portrait.height;
    } else if (
      innerWidth !== chatWidth ||
      (!keyboard && Math.round(viewport.height) === innerHeight)
    ) {
      chatHeight = innerHeight;
    }
    chatWidth = innerWidth;
  };
  const releaseDrawer = () => {
    if (!holdingDrawer()) {
      chatWidth = 0;
      schedule();
    }
  };
  return {
    matches,
    track: trackChatInput,
    setOpen(open) {
      if (open) {
        drawerHold = matches();
      } else if (drawerHold) {
        drawerHold = false;
        releaseDrawer();
      }
    },
    blur(target) {
      if (dismissal === undefined && matches() && inChatComposer(target)) {
        dismissal = window.setTimeout(() => {
          dismissal = undefined;
          releaseDrawer();
        }, KEYBOARD_DISMISS_MS);
      }
      schedule();
    },
    rotate() {
      if (holdingDrawer()) {
        chatWidth = 0;
      }
    },
    dispose() {
      window.clearTimeout(dismissal);
    },
  };
});

export function createComposerMobileInteraction(
  context: () => ReturnType<typeof createChatComposerContext>,
  props: ChatComposerProps,
  state: ChatComposerState,
  shell: () => HTMLDivElement | undefined,
  placeholder: () => HTMLSpanElement | undefined,
) {
  const [keyboardNavigation, setKeyboardNavigation] = createSignal(false);
  const editingScope = createMemo(() => context().draftKey);
  const mobileComposer = createMemo(() => props.mobileComposer === true);
  const phoneLayout = createMediaQuery(
    PHONE_COMPOSER_QUERY,
    globalThis.matchMedia(PHONE_COMPOSER_QUERY).matches,
  );
  const [editing, setEditing] = createSignal(() => {
    editingScope();
    mobileComposer();
    return false;
  });
  const composerInput = () => state.composerInput;
  const ownedOverlay = (target: Node | null, ownerRoot = composerInput() ?? undefined) => {
    const doc = shell()?.ownerDocument;
    return doc
      ? registryFor(doc).stack.some((overlay) => {
          if (target && !overlay.contains(target)) {
            return false;
          }
          for (let owner: typeof overlay | undefined = overlay; owner; owner = owner.parent) {
            if (containsComposed(ownerRoot, owner.trigger ?? null)) {
              return true;
            }
          }
          return false;
        })
      : false;
  };

  let previousInputHeight: number | undefined;
  let inputReveals: Animation[] = [];
  const changeEditing = (next: boolean, previous = editing()) => {
    if (next !== previous) {
      previousInputHeight = state.composerInput?.getBoundingClientRect().height;
      inputReveals.forEach((animation) => animation.cancel());
      inputReveals = [];
    }
    setEditing(next);
  };
  const mobileEditing = createMemo(() => mobileComposer() && editing());
  const mobileResting = createMemo(
    () =>
      mobileComposer() &&
      phoneLayout() &&
      !editing() &&
      !props.composerControls?.model.modelPickerOpen &&
      !context().visibleDraft.trim(),
  );
  const editingTransition = createMemo(
    () => ({
      editing: mobileEditing(),
      mobile: mobileComposer(),
      keyboardVisible: props.mobileKeyboardVisible,
      keyboardNavigation: keyboardNavigation(),
      onChange: props.onComposerEditingChange,
    }),
    { equals: (previous, next) => previous.editing === next.editing },
  );
  const keyboardTransition = createMemo(
    () => ({ visible: props.mobileKeyboardVisible, editing: editing() }),
    { equals: (previous, next) => previous.visible === next.visible },
  );
  let previousEditing: ReturnType<typeof editingTransition> | undefined;
  let previousKeyboard: ReturnType<typeof keyboardTransition> | undefined;
  const lifecycle = (
    <>
      <Show when={editingTransition()} keyed>
        {(next) => {
          onSettled(() => {
            const previous = previousEditing;
            previousEditing = next;
            next.onChange?.(next.editing);
            const textarea = state.composerTextarea;
            if (textarea && (next.mobile || previous?.editing === true)) {
              adjustTextareaHeight(textarea);
            }
            const from = previousInputHeight;
            previousInputHeight = undefined;
            if (
              from !== undefined &&
              next.mobile &&
              !next.keyboardVisible &&
              !next.keyboardNavigation
            ) {
              queueMicrotask(() => {
                const input = state.composerInput;
                if (
                  !input?.isConnected ||
                  input.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)")
                    .matches
                ) {
                  return;
                }
                const to = input.getBoundingClientRect().height;
                inputReveals = [
                  input.animate(
                    [
                      { height: `${from}px`, minHeight: "0px", overflow: "clip" },
                      { height: `${to}px`, minHeight: "0px", overflow: "clip" },
                    ],
                    { duration: 180, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
                  ),
                ];
                const hint = placeholder();
                if (hint) {
                  inputReveals.push(
                    hint.animate([{ opacity: 0 }, { opacity: 1 }], {
                      delay: 180,
                      duration: 80,
                      fill: "backwards",
                      easing: "ease-out",
                    }),
                  );
                }
              });
            }
          });
          return undefined;
        }}
      </Show>
      <Show when={keyboardTransition()} keyed>
        {(next) => {
          onSettled(() => {
            const previous = previousKeyboard;
            previousKeyboard = next;
            if (previous?.visible === true && next.visible === false && !ownedOverlay(null)) {
              changeEditing(false, next.editing);
            }
          });
          return undefined;
        }}
      </Show>
    </>
  );
  onSettled(() => {
    const doc = shell()?.ownerDocument;
    if (!doc) {
      return undefined;
    }
    const insideEditor = (target: Node | null) =>
      containsComposed(composerInput() ?? undefined, target) || ownedOverlay(target);
    const insideComposer = (target: Node | null) =>
      containsComposed(shell(), target) ||
      containsComposed(props.getScrollToLatestElement?.() ?? undefined, target) ||
      ownedOverlay(target, shell());
    const editable = (target: Node | null) =>
      target instanceof Element &&
      target.matches(
        'textarea:not(:disabled):not([readonly]), input:not(:disabled):not([readonly]):is(:not([type]), [type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="password"], [type="number"]), [contenteditable="true"]',
      );
    const isEditorTarget = (target: EventTarget | undefined) => {
      const textarea = state.composerTextarea;
      return Boolean(
        textarea && target instanceof Node && composerInputElement(textarea).contains(target),
      );
    };
    let pointerOrigin: EventTarget | undefined;
    const retargetedEditorTap = (event: MouseEvent) =>
      props.mobileComposer &&
      isEditorTarget(pointerOrigin) &&
      !isEditorTarget(event.composedPath()[0]) &&
      event.detail > 0;
    let disposed = false;
    const stops = [
      listen(
        doc,
        "pointerdown",
        (event) => {
          if (!props.mobileComposer) {
            return;
          }
          const origin = event.composedPath()[0];
          if (origin === state.composerTextarea && state.composerTextarea?.hidden) {
            return;
          }
          pointerOrigin = origin;
          setKeyboardNavigation(false);
          if (
            event.button === 0 &&
            isEditorTarget(pointerOrigin) &&
            state.composerTextarea &&
            !state.composerTextarea.disabled &&
            !state.composerTextarea.readOnly
          ) {
            focusComposerInput(state.composerTextarea, { preventScroll: true });
            changeEditing(true);
          }
          if (origin instanceof Node) {
            if (!insideComposer(origin)) {
              changeEditing(false);
            } else if (event.pointerType === "touch" && isAndroidBrowserPlatform()) {
              preserveComposerActionTarget(event);
            }
          }
        },
        true,
      ),
      listen(
        doc,
        "mousedown",
        (event) => {
          if (retargetedEditorTap(event)) {
            event.preventDefault();
          }
        },
        true,
      ),
      listen(
        doc,
        "click",
        (event) => {
          if (retargetedEditorTap(event)) {
            event.preventDefault();
            event.stopPropagation();
          }
          pointerOrigin = undefined;
        },
        true,
      ),
      listen(
        doc,
        "pointercancel",
        () => {
          pointerOrigin = undefined;
        },
        true,
      ),
      listen(
        doc,
        "focusin",
        (event) => {
          if (!props.mobileComposer) {
            return;
          }
          const target = event.composedPath()[0];
          if (!(target instanceof Node)) {
            return;
          }
          setKeyboardNavigation(pointerOrigin === undefined);
          if (insideEditor(target)) {
            if (editable(target)) {
              changeEditing(true);
            }
          } else if (
            !insideComposer(target) &&
            !(pointerOrigin instanceof Node && insideComposer(pointerOrigin))
          ) {
            changeEditing(false);
          }
        },
        true,
      ),
      listen(
        doc,
        "focusout",
        (event) => {
          const next = event.relatedTarget;
          if (!next || next === doc.body || next === doc.documentElement) {
            return;
          }
          if (next instanceof Node && insideComposer(next)) {
            return;
          }
          queueMicrotask(() => {
            if (
              !disposed &&
              props.mobileComposer &&
              !insideComposer(doc.activeElement) &&
              !ownedOverlay(null) &&
              !(pointerOrigin instanceof Node && insideComposer(pointerOrigin))
            ) {
              changeEditing(false);
            }
          });
        },
        true,
      ),
    ];
    if (props.mobileComposer && insideEditor(doc.activeElement) && editable(doc.activeElement)) {
      changeEditing(true);
      previousInputHeight = undefined;
    }
    return () => {
      disposed = true;
      inputReveals.forEach((animation) => animation.cancel());
      stops.forEach((stop) => stop());
      props.onComposerEditingChange?.(false);
    };
  });
  return { mobileEditing, mobileResting, keyboardNavigation, lifecycle };
}
