import {
  history,
  historyKeymap,
  insertNewline,
  isolateHistory,
  redo,
  standardKeymap,
  undo,
} from "@codemirror/commands";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Transaction,
  type Extension,
  type SelectionRange,
  type StateEffect,
} from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  keymap,
  placeholder,
  runScopeHandlers,
  type ViewUpdate,
} from "@codemirror/view";
import { registerComposerEditor } from "../../../lib/composer-input.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { composerEditorTheme } from "./composer-editor-theme.ts";

const INPUT_TYPES: Partial<Record<string, string>> = {
  "input.paste": "insertFromPaste",
  "input.drop": "insertFromDrop",
  "move.drop": "insertFromDrop",
  "delete.cut": "deleteByCut",
  "delete.backward": "deleteContentBackward",
  "delete.forward": "deleteContentForward",
  undo: "historyUndo",
  redo: "historyRedo",
};

type ComposerInputEdit = { value: string; start: number; end: number; inputType: string };
type PublishComposerInput = (
  wrap?: (edit: ComposerInputEdit, emit: () => void, next: string) => void,
) => void;

export type ComposerEditorOptions<Step extends ComposerEditorSnapshot> = {
  extensions: Extension;
  replayEffects?: (step: Step) => readonly StateEffect<unknown>[];
  sync?: (view: EditorView, previous: string) => readonly StateEffect<unknown>[];
  restoresAtomicRanges?: (effect: StateEffect<unknown>) => boolean;
  onEdit?: (update: ViewUpdate, publish: PublishComposerInput) => void;
};

export type ComposerEditorSnapshot = {
  value: string;
  userEvent?: "input.type";
  selection: { start: number; end: number; direction: "forward" | "backward" | "none" };
};

export type ComposerEditorHistory<Step extends ComposerEditorSnapshot> = Step & {
  steps?: readonly Step[];
  redo?: readonly { before: Step; after: Step }[];
};

function changedText(
  previous: string,
  next: string,
  selection?: ComposerEditorSnapshot["selection"],
) {
  let from = 0;
  const limit = Math.min(next.length, selection?.start ?? previous.length);
  while (from < limit && next[from] === previous[from]) {
    from++;
  }
  let oldEnd = previous.length,
    newEnd = next.length;
  while (
    oldEnd > (selection?.end ?? from) &&
    newEnd > from &&
    previous[oldEnd - 1] === next[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }
  return { from, to: oldEnd, insert: next.slice(from, newEnd) };
}

function snapshotSelection({ start, end, direction }: ComposerEditorSnapshot["selection"]) {
  return direction === "backward"
    ? EditorSelection.single(end, start)
    : EditorSelection.single(start, end);
}

export function mountComposerEditor<Step extends ComposerEditorSnapshot>(
  input: HTMLTextAreaElement,
  options: ComposerEditorOptions<Step>,
  initialHistory?: ComposerEditorHistory<Step>,
) {
  const configuration = new Compartment();
  const undoHistory = new Compartment();
  let syncing = false;
  let publishing = false;
  let syncScheduled = false;
  let destroyed = false;
  let currentAttributes = "";
  const focused = input.ownerDocument.activeElement === input;
  const initialSelection = {
    start: input.selectionStart,
    end: input.selectionEnd,
    direction: input.selectionDirection,
  };

  const startingSelection = initialHistory?.selection ?? initialSelection;
  function attributes() {
    const attrs: Record<string, string> = {
      role: "textbox",
      "aria-multiline": "true",
      "data-composer-editor": "true",
    };
    for (const name of [
      "aria-label",
      "aria-keyshortcuts",
      "aria-describedby",
      "aria-autocomplete",
      "aria-controls",
      "aria-haspopup",
      "aria-activedescendant",
      "enterkeyhint",
      "dir",
    ]) {
      const value = input.getAttribute(name);
      if (value !== null) {
        attrs[name] = value;
      }
    }
    attrs.spellcheck = String(input.spellcheck);
    attrs.autocorrect = input.getAttribute("autocorrect") ?? "on";
    attrs.autocapitalize = input.getAttribute("autocapitalize") ?? "sentences";
    attrs.writingsuggestions = input.getAttribute("writingsuggestions") ?? "true";
    attrs["aria-disabled"] = String(input.disabled);
    attrs["aria-readonly"] = String(input.readOnly);
    attrs.tabindex = input.disabled ? "-1" : "0";
    return attrs;
  }
  const canEdit = () => !input.disabled && !input.readOnly;
  function extensions() {
    return [
      EditorView.editable.of(canEdit()),
      EditorState.readOnly.of(!canEdit()),
      EditorView.contentAttributes.of(attributes()),
      EditorView.editorAttributes.of({
        class: [
          "chat-composer-editor",
          input.classList.contains("new-session-page__message") ? "new-session-page__message" : "",
          input.disabled ? "chat-composer-editor--disabled" : "",
        ]
          .filter(Boolean)
          .join(" "),
      }),
      placeholder(input.placeholder),
    ];
  }
  function publishSelection() {
    const selection = view.state.selection.main;
    input.setSelectionRange(
      selection.from,
      selection.to,
      selection.anchor > selection.head ? "backward" : "forward",
    );
  }
  function forward(event: Event) {
    publishSelection();
    let forwarded: Event;
    if (event instanceof PointerEvent) {
      forwarded = new PointerEvent(event.type, event);
    } else if (event instanceof MouseEvent) {
      forwarded = new MouseEvent(event.type, event);
    } else if (event instanceof KeyboardEvent) {
      forwarded = new KeyboardEvent(event.type, {
        bubbles: true,
        cancelable: event.cancelable,
        composed: event.composed,
        key: event.key,
        code: event.code,
        location: event.location,
        repeat: event.repeat,
        isComposing: event.isComposing,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        keyCode: event.keyCode,
        charCode: event.charCode,
        which: event.which,
      });
    } else if (event instanceof InputEvent) {
      forwarded = new InputEvent(event.type, event);
    } else if (event instanceof CompositionEvent) {
      forwarded = new CompositionEvent(event.type, event);
    } else if (event instanceof FocusEvent) {
      forwarded = new FocusEvent(event.type, event);
    } else {
      forwarded = new Event(event.type, { bubbles: true, cancelable: event.cancelable });
    }
    if (!input.dispatchEvent(forwarded)) {
      event.preventDefault();
    }
    event.stopPropagation();
    return forwarded.defaultPrevented;
  }

  let grabbed: SelectionRange | undefined;
  const stopGrab = listen(
    input.ownerDocument,
    "mouseup",
    () => {
      grabbed = undefined;
    },
    true,
  );
  const view = new EditorView({
    parent: input.parentElement!,
    state: EditorState.create({
      doc: initialHistory?.value ?? input.value,
      selection: snapshotSelection(startingSelection),
      extensions: [
        options.extensions,
        configuration.of(extensions()),
        EditorView.lineWrapping,
        drawSelection({ drawRangeCursor: false }),
        undoHistory.of(history()),
        keymap.of([
          { key: "Mod-z", run: redo, shift: redo, scope: "redo", preventDefault: true },
          { key: "Enter", run: insertNewline, shift: insertNewline },
          ...standardKeymap,
          ...historyKeymap,
        ]),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event) {
              return forward(event) || (event.shiftKey && runScopeHandlers(view, event, "redo"));
            },
            keyup: forward,
            pointerdown: forward,
            pointerup: forward,
            click: forward,
            beforeinput: forward,
            compositionstart(event) {
              if (!canEdit()) {
                return true;
              }
              forward(event);
              return false;
            },
            compositionend(event) {
              forward(event);
              return false;
            },
            focus(event) {
              forward(event);
              return false;
            },
            blur(event) {
              if (!destroyed) {
                forward(event);
              }
              return false;
            },
            mousedown(event) {
              const { main } = view.state.selection;
              const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
              grabbed =
                event.button === 0 &&
                event.detail <= 1 &&
                !main.empty &&
                position >= main.from &&
                position <= main.to
                  ? main
                  : undefined;
              return false;
            },
            dragstart() {
              if (grabbed && !view.state.selection.main.eq(grabbed)) {
                view.dispatch({ selection: grabbed });
              }
              grabbed = undefined;
              return false;
            },
            drop(event) {
              return Boolean(event.dataTransfer?.files.length);
            },
            paste(event) {
              if (!canEdit()) {
                event.preventDefault();
                return true;
              }
              return forwardPaste(event);
            },
          }),
        ),
        EditorView.updateListener.of((update) => {
          if (syncing || destroyed) {
            return;
          }
          let published = false;
          const publish: PublishComposerInput = (wrap) => {
            published = true;
            const next = update.state.doc.toString();
            input.value = next;
            publishSelection();
            const source =
              update.transactions
                .find(
                  (transaction) =>
                    transaction.docChanged ||
                    transaction.annotation(Transaction.userEvent) !== undefined,
                )
                ?.annotation(Transaction.userEvent) ?? "";
            const knownInputType = INPUT_TYPES[source.split(".").slice(0, 2).join(".")];
            let inserted = "";
            let editStart = update.startState.doc.length;
            let editEnd = update.docChanged ? 0 : editStart;
            update.changes.iterChanges((from, to, _newFrom, _newTo, text) => {
              editStart = Math.min(editStart, from);
              editEnd = Math.max(editEnd, to);
              if (knownInputType === undefined) {
                inserted += text.toString();
              }
            });
            const inputType =
              knownInputType ??
              (view.composing
                ? "insertCompositionText"
                : inserted === "\n"
                  ? "insertLineBreak"
                  : "insertText");

            const emit = () =>
              input.dispatchEvent(
                new InputEvent("input", {
                  bubbles: true,
                  inputType,
                  data:
                    inputType === "insertText" || inputType === "insertCompositionText"
                      ? inserted || null
                      : null,
                  isComposing: view.composing,
                }),
              );
            publishing = true;
            try {
              if (wrap) {
                wrap(
                  {
                    value: update.startState.doc.toString(),
                    start: editStart,
                    end: editEnd,
                    inputType,
                  },
                  emit,
                  next,
                );
              } else {
                emit();
              }
            } finally {
              publishing = false;
            }
          };
          options.onEdit?.(update, publish);
          if (!published && update.docChanged) {
            publish();
          }
          if (!published && update.selectionSet) {
            publishSelection();
            publishing = true;
            try {
              input.dispatchEvent(new Event("select", { bubbles: true }));
            } finally {
              publishing = false;
            }
          }
        }),
        composerEditorTheme,
      ],
    }),
  });

  function forwardPaste(event: ClipboardEvent) {
    publishSelection();
    const forwarded = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: event.clipboardData,
    });
    if (!input.dispatchEvent(forwarded)) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  input.after(view.dom);
  input.hidden = true;
  const inputStyle = input.getAttribute("style");
  Object.assign(input.style, {
    contentVisibility: "hidden",
    display: "block",
    position: "absolute",
    visibility: "hidden",
    width: "0",
    height: "0",
    minHeight: "0",
    padding: "0",
  });
  input.setAttribute("aria-hidden", "true");
  input.tabIndex = -1;

  function requestSync() {
    if (!syncScheduled) {
      syncScheduled = true;
      queueMicrotask(() => {
        syncScheduled = false;
        sync();
      });
    }
  }
  function sync() {
    if (destroyed || syncing) {
      return;
    }
    if (publishing) {
      requestSync();
      return;
    }
    syncing = true;
    try {
      const next = input.value;
      const previous = view.state.doc.toString();
      let effects = options.sync?.(view, previous) ?? [];
      const selection =
        options.restoresAtomicRanges && effects.some(options.restoresAtomicRanges)
          ? view.state.selection
          : undefined;
      const nextAttributes = JSON.stringify([
        attributes(),
        input.disabled,
        input.readOnly,
        input.placeholder,
        input.classList.contains("new-session-page__message"),
      ]);
      if (nextAttributes !== currentAttributes) {
        currentAttributes = nextAttributes;
        effects = [...effects, configuration.reconfigure(extensions())];
      }
      if (input.disabled && view.hasFocus) {
        view.contentDOM.blur();
      }
      view.dom.style.setProperty(
        "--chat-composer-editor-height-limit",
        input.style.getPropertyValue("--chat-composer-editor-height-limit"),
      );
      if (next !== previous) {
        const changes = view.state.changes(changedText(previous, next));
        view.dispatch({
          changes,
          selection: selection?.map(changes),
          effects,
          userEvent: "input.complete",
        });
      } else if (effects.length) {
        view.dispatch({ effects, selection, userEvent: "input.complete" });
      }
      if (!next && previous) {
        view.dispatch({ effects: undoHistory.reconfigure([]) });
        view.dispatch({ effects: undoHistory.reconfigure(history()) });
      }
    } finally {
      syncing = false;
    }
  }
  function select(start: number, end: number, direction?: string) {
    const anchor = Math.min(view.state.doc.length, direction === "backward" ? end : start);
    const head = Math.min(view.state.doc.length, direction === "backward" ? start : end);
    view.dispatch({ selection: EditorSelection.single(anchor, head), scrollIntoView: true });
  }
  const unregister = registerComposerEditor(input, {
    element: view.dom,
    focusElement: view.contentDOM,
    scrollElement: view.scrollDOM,
    isAtomicRange(from, to) {
      return view.state.facet(EditorView.atomicRanges).some((ranges) => {
        let found = false;
        ranges(view).between(from, to, (start, end) => {
          found ||= start === from && end === to;
        });
        return found;
      });
    },
    coordsAtPos(position) {
      return view.coordsAtPos(Math.min(position, view.state.doc.length));
    },
    sync,
    requestSync,
    focus: () => view.focus(),
    select,
    replace(text, from, to) {
      sync();
      view.dispatch({
        changes: { from, to, insert: text },
        userEvent: "input.complete",
        selection: { anchor: from + text.length },
        scrollIntoView: true,
      });
    },
    replaceAll(text) {
      sync();
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        userEvent: "input.replace",
        annotations: isolateHistory.of("full"),
        selection: { anchor: text.length },
        scrollIntoView: true,
      });
    },
    undo() {
      sync();
      undo(view);
    },
  });
  let resizeFrame: number | undefined;
  const requestViewportScroll = () => {
    if (destroyed) {
      return;
    }
    view.requestMeasure();
    if (resizeFrame !== undefined) {
      cancelAnimationFrame(resizeFrame);
    }
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = undefined;
      if (!destroyed && view.hasFocus && !view.composing) {
        view.dispatch({
          effects: EditorView.scrollIntoView(view.state.selection.main.head, {
            x: "nearest",
            y: "nearest",
            xMargin: 0,
            yMargin: 0,
          }),
        });
      }
    });
  };
  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(requestViewportScroll) : undefined;
  resizeObserver?.observe(view.scrollDOM);
  const stopResize = resizeObserver ? undefined : listen(window, "resize", requestViewportScroll);
  if (initialHistory) {
    syncing = true;
    try {
      const replay = (step: Step, before?: Step) => {
        if (before) {
          view.dispatch({ selection: snapshotSelection(before.selection) });
        }
        view.dispatch({
          changes: before
            ? changedText(before.value, step.value, before.selection)
            : { from: 0, to: view.state.doc.length, insert: step.value },
          selection: snapshotSelection(step.selection),
          effects: options.replayEffects?.(step),
          userEvent: step.userEvent ?? "input.paste",
          annotations: isolateHistory.of("full"),
        });
      };
      const steps = initialHistory.steps ?? [];
      for (const step of steps) {
        if (step === steps.at(-1) && step.value === input.value) {
          break;
        }
        replay(step);
      }
      const future = initialHistory.redo ?? [];
      if (steps.length || !future.length || initialHistory.value !== input.value) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: input.value },
          selection: snapshotSelection(initialSelection),
          userEvent: "input.paste",
          annotations: isolateHistory.of("full"),
          effects: options.sync?.(view, view.state.doc.toString()),
        });
      }
      let current = input.value;
      for (const { before, after } of future) {
        replay(after, before.value === current ? before : undefined);
        current = after.value;
      }
      future.forEach(() => undo(view));
      if (future.length) {
        view.dispatch({
          selection: snapshotSelection(initialSelection),
          annotations: Transaction.addToHistory.of(false),
        });
      }
    } finally {
      syncing = false;
    }
  }
  sync();
  if (
    !input.disabled &&
    (focused || (input.autofocus && input.ownerDocument.activeElement === input.ownerDocument.body))
  ) {
    view.focus();
  }
  return {
    view,
    sync,
    destroy(this: void) {
      destroyed = true;
      resizeObserver?.disconnect();
      stopResize?.();
      stopGrab();
      if (resizeFrame !== undefined) {
        cancelAnimationFrame(resizeFrame);
      }
      unregister();
      view.destroy();
      input.hidden = false;
      if (inputStyle === null) {
        input.removeAttribute("style");
      } else {
        input.setAttribute("style", inputStyle);
      }
      input.removeAttribute("aria-hidden");
      input.removeAttribute("tabindex");
    },
  };
}
