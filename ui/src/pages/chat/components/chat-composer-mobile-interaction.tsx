import { createMemo, createSignal, onSettled, Show } from "solid-js";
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

const PHONE_COMPOSER_QUERY =
  "(max-width: 640px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)";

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
  // Pane props refresh when the host consumes editing. Only changed scope/mode
  // values may reset this local interaction state, not that props invalidation.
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
  // Drawer navigation also serves wider windows; only phones rest on one line.
  // A typed draft keeps the open surface and its controls after leaving the editor.
  const mobileResting = createMemo(
    () => mobileComposer() && phoneLayout() && !editing() && !context().visibleDraft.trim(),
  );
  const editingTransition = createMemo(
    () => ({
      editing: mobileEditing(),
      mobile: mobileComposer(),
      keyboardVisible: props.mobileKeyboardVisible,
      keyboardNavigation: keyboardNavigation(),
      onChange: props.onComposerEditingChange,
    }),
    // Prepare current facts without republishing editing on unrelated prop updates.
    { equals: (previous, next) => previous.editing === next.editing },
  );
  const keyboardTransition = createMemo(
    () => ({ visible: props.mobileKeyboardVisible, editing: editing() }),
    { equals: (previous, next) => previous.visible === next.visible },
  );
  let previousEditing: ReturnType<typeof editingTransition> | undefined;
  let previousKeyboard: ReturnType<typeof keyboardTransition> | undefined;
  // Only these nonvisual lifetimes change; the composer DOM and animation owner stay mounted.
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
                // The compact hint and editor have different text origins. Reveal the
                // hint after the surface settles instead of carrying it through that jump.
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
    // Floating cards share the gesture surface without starting editor interaction.
    const insideComposer = (target: Node | null) =>
      containsComposed(shell(), target) ||
      // Collapsing on pointerdown would move Latest before its click can activate.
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
    const retargetedEditorTouchRelease = (event: TouchEvent) => {
      if (
        !props.mobileComposer ||
        !event.cancelable ||
        !isEditorTarget(pointerOrigin) ||
        event.touches.length > 0 ||
        event.changedTouches.length !== 1
      ) {
        return false;
      }
      const release = event.changedTouches[0];
      const releaseTarget = release ? doc.elementFromPoint(release.clientX, release.clientY) : null;
      return !isEditorTarget(releaseTarget ?? undefined);
    };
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
          // The editor forwards pointer events through its hidden raw-value port.
          // Those controller events must not replace the visible gesture target.
          if (origin === state.composerTextarea && state.composerTextarea?.hidden) {
            return;
          }
          pointerOrigin = origin;
          setKeyboardNavigation(false);
          // Focus during the tap, before expansion moves the native hit target.
          // iOS needs this user gesture to open the software keyboard.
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
              // Android can dismiss the keyboard before the compatibility mousedown.
              preserveComposerActionTarget(event);
            }
          }
        },
        true,
      ),
      listen(
        doc,
        "touchend",
        (event) => {
          // Android Chrome PWA (interactive-widget=resizes-content) shrinks the
          // layout viewport as the keyboard opens. If the original tap point
          // falls outside the shrunk viewport on release, Chromium blurs the
          // textarea directly without dispatching mousedown or click.
          if (retargetedEditorTouchRelease(event)) {
            event.preventDefault();
            pointerOrigin = undefined;
          }
        },
        true,
      ),
      listen(
        doc,
        "mousedown",
        (event) => {
          // Chrome hit-tests the compatibility mouse events after touchend. The
          // keyboard can move the entire composer before then; click is too
          // late to prevent mousedown's default action from blurring the editor.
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
          // Expansion can move the toolbar under the first textarea tap. That tap
          // belongs to the editor, never to the action now occupying its position.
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
          // Picker focus can pass through the document before reaching its
          // control. Only an actual outside target ends editing; outside taps
          // are handled by pointerdown even when they have no focus target.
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
      // A composer that mounts focused (a handed-off boot draft) never showed
      // its compact form; opening it must not animate from that height.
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
