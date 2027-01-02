type ComposerEditorBridge = {
  element: HTMLElement;
  focusElement: HTMLElement;
  scrollElement: HTMLElement;
  coordsAtPos: (
    position: number,
  ) => { left: number; right: number; top: number; bottom: number } | null;
  isAtomicRange: (from: number, to: number) => boolean;
  sync: () => void;
  requestSync: () => void;
  focus: () => void;
  select: (start: number, end: number, direction?: "forward" | "backward" | "none") => void;
  replace: (text: string, start: number, end: number) => void;
  replaceAll: (text: string) => void;
  undo: () => void;
};
type ComposerActivation = {
  request: () => void;
  capturePick?: (next: string) => void;
  prepare: () => Promise<() => boolean>;
};
const activations = new WeakMap<HTMLTextAreaElement, ComposerActivation>();
export function registerComposerActivation(
  input: HTMLTextAreaElement,
  activate: ComposerActivation,
) {
  activations.set(input, activate);
  return () => activations.delete(input);
}
const editors = new WeakMap<HTMLTextAreaElement, ComposerEditorBridge>();
export function registerComposerEditor(input: HTMLTextAreaElement, editor: ComposerEditorBridge) {
  editors.set(input, editor);
  return () => editors.delete(input);
}
export function readComposerEditor(input: HTMLTextAreaElement) {
  return editors.get(input);
}
export function prepareComposerInput(input: HTMLTextAreaElement) {
  return activations.get(input)?.prepare();
}
export function captureComposerPick(input: HTMLTextAreaElement | null | undefined, next: string) {
  if (input && !editors.has(input)) {
    activations.get(input)?.capturePick?.(next);
  }
}
export function composerInputElement(input: HTMLElement): HTMLElement {
  return input instanceof HTMLTextAreaElement ? (editors.get(input)?.element ?? input) : input;
}
export function composerInputFocusElement(input: HTMLTextAreaElement): HTMLElement {
  return editors.get(input)?.focusElement ?? input;
}
export function syncComposerInput(input: HTMLTextAreaElement) {
  const editor = editors.get(input);
  if (editor) {
    editor.requestSync();
  } else {
    activations.get(input)?.request();
  }
}
export function focusComposerInput(
  input: HTMLTextAreaElement | null | undefined,
  options?: FocusOptions,
) {
  if (!input || input.disabled) {
    return;
  }
  const editor = editors.get(input);
  if (editor) {
    editor.sync();
    editor.focus();
  } else {
    input.focus(options);
  }
}
export function composerInputHasFocus(input: HTMLTextAreaElement | null | undefined) {
  return Boolean(input && composerInputElement(input).contains(input.ownerDocument.activeElement));
}
export function preserveComposerActionTarget(event: MouseEvent) {
  if (
    event.button === 0 &&
    event.target instanceof Element &&
    event.target.closest(
      ":is(.agent-chat__input--chat, [data-ipad-browser]) :is(.agent-chat__composer-input-row, .cmd-palette__entry):focus-within ~ .agent-chat__composer-footer .chat-send-btn",
    )
  ) {
    event.preventDefault();
  }
}
export function selectComposerInput(
  input: HTMLTextAreaElement | null | undefined,
  start: number,
  end: number,
  direction?: "forward" | "backward" | "none",
) {
  if (!input) {
    return;
  }
  input.setSelectionRange(start, end, direction);
  const editor = editors.get(input);
  if (editor) {
    editor.sync();
    editor.select(start, end, direction);
  }
}
