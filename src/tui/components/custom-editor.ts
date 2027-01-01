import {
  type AutocompleteItem,
  CURSOR_MARKER,
  Editor,
  type EditorTheme,
  getKeybindings,
  isKeyRelease,
  Key,
  matchesKey,
  type TUI,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { isTuiEmojiCompletion } from "../tui-autocomplete.js";
import { createTuiEmojiResolver, resolveTuiClosingEmojiShortcode } from "../tui-emoji.js";

const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const KITTY_CSI_U_SUFFIX_REGEX = /^(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/u;
const MODIFY_OTHER_KEYS_COLON_SUFFIX_REGEX = /^27;(\d+);58~$/u;
const KITTY_MODIFIERS = {
  shift: 1,
  alt: 2,
  ctrl: 4,
};
const COLON_CODEPOINT = 58;
const LOCK_MODIFIER_MASK = 64 + 128;
const SHORTCUT_HANDLERS = [
  [Key.ctrl("l"), "onCtrlL"],
  [Key.ctrl("o"), "onCtrlO"],
  [Key.ctrl("p"), "onCtrlP"],
  [Key.ctrl("g"), "onCtrlG"],
  [Key.ctrl("t"), "onCtrlT"],
] as const;

type EditorRuntimeState = {
  openClawDraftIntent?: "message";
  lines: string[];
  cursorLine: number;
  cursorCol: number;
};

type EditorRuntimeInternals = {
  state: EditorRuntimeState;
  historyDraft?: EditorRuntimeState | null;
  lastAction?: unknown;
  jumpMode?: unknown;
  isInPaste?: boolean;
  pushUndoSnapshot?: () => void;
  setCursorCol?: (col: number) => void;
  cancelAutocomplete?: () => void;
  autocompleteList?: { getSelectedItem: () => AutocompleteItem | null };
  renderedAutocompleteHeight?: number;
  isOnFirstVisualLine?: () => boolean;
};

function isEditorRuntimeState(value: unknown): value is EditorRuntimeState {
  return (
    typeof value === "object" &&
    value !== null &&
    "lines" in value &&
    Array.isArray(value.lines) &&
    "cursorLine" in value &&
    typeof value.cursorLine === "number" &&
    "cursorCol" in value &&
    typeof value.cursorCol === "number"
  );
}

function isEditorRuntimeInternals(value: object): value is EditorRuntimeInternals {
  return "state" in value && isEditorRuntimeState(value.state);
}

function decodeAltGrPrintable(data: string): string | undefined {
  if (!data.startsWith("\u001b[")) {
    return undefined;
  }

  const match = data.slice(2).match(KITTY_CSI_U_SUFFIX_REGEX);
  if (!match) {
    return undefined;
  }

  const codepoint = Number.parseInt(match[1] ?? "", 10);
  const baseLayoutKey = match[3] ? Number.parseInt(match[3], 10) : undefined;
  const modifierValue = match[4] ? Number.parseInt(match[4], 10) : 1;
  const modifier = (Number.isFinite(modifierValue) ? modifierValue - 1 : 0) & ~LOCK_MODIFIER_MASK;

  if (modifier !== (KITTY_MODIFIERS.alt | KITTY_MODIFIERS.ctrl)) {
    return undefined;
  }
  if (typeof baseLayoutKey !== "number" || baseLayoutKey === codepoint) {
    return undefined;
  }
  if (!Number.isFinite(codepoint) || codepoint < 32) {
    return undefined;
  }

  try {
    return String.fromCodePoint(codepoint);
  } catch {
    return undefined;
  }
}

function isTypedColon(data: string): boolean {
  if (data === ":") {
    return true;
  }
  if (!data.startsWith("\u001b[")) {
    return false;
  }
  const kittyMatch = data.slice(2).match(KITTY_CSI_U_SUFFIX_REGEX);
  if (kittyMatch) {
    const codepoint = Number.parseInt(kittyMatch[1] ?? "", 10);
    const shiftedKey =
      kittyMatch[2] && kittyMatch[2].length > 0 ? Number.parseInt(kittyMatch[2], 10) : undefined;
    const modifierValue = kittyMatch[4] ? Number.parseInt(kittyMatch[4], 10) : 1;
    const modifier = (Number.isFinite(modifierValue) ? modifierValue - 1 : 0) & ~LOCK_MODIFIER_MASK;
    if ((modifier & ~KITTY_MODIFIERS.shift) !== 0) {
      return false;
    }
    const effectiveCodepoint =
      (modifier & KITTY_MODIFIERS.shift) !== 0 && typeof shiftedKey === "number"
        ? shiftedKey
        : codepoint;
    return effectiveCodepoint === COLON_CODEPOINT;
  }
  const modifyMatch = MODIFY_OTHER_KEYS_COLON_SUFFIX_REGEX.exec(data.slice(2));
  if (!modifyMatch) {
    return false;
  }
  const modifierValue = Number.parseInt(modifyMatch[1] ?? "", 10);
  const modifier = (Number.isFinite(modifierValue) ? modifierValue - 1 : 0) & ~LOCK_MODIFIER_MASK;
  return (modifier & ~KITTY_MODIFIERS.shift) === 0;
}

export class CustomEditor extends Editor {
  onEscape?: () => void;
  onCtrlC?: () => void;
  onCtrlD?: () => void;
  onCtrlG?: () => void;
  onCtrlL?: () => void;
  onCtrlO?: () => void;
  onCtrlP?: () => void;
  onCtrlT?: () => void;
  onPasteImage?: () => void;
  onBracketedPaste?: (content: string) => boolean;
  onBackspaceEmpty?: () => boolean;
  onRecallQueued?: () => boolean;
  onSendNow?: () => boolean;
  onOpenSideAnswer?: () => boolean;
  shouldSubmitAutocomplete?: (text: string) => boolean;
  emojiShortcodesEnabled = true;

  private submittingIntent?: "message";
  private pendingCtrlX?: "editor" | "side-answer-only";
  private readonly emojiResolver = createTuiEmojiResolver();

  private editorInternals(): EditorRuntimeInternals | undefined {
    return isEditorRuntimeInternals(this) ? this : undefined;
  }

  get draftIntent(): "message" | undefined {
    return this.submittingIntent ?? this.editorInternals()?.state.openClawDraftIntent;
  }

  set draftIntent(intent: "message" | undefined) {
    const editor = this.editorInternals();
    if (editor) {
      editor.state.openClawDraftIntent = intent;
    }
  }

  override setText(text: string) {
    super.setText(text);
    this.draftIntent = undefined;
  }

  renderedEmojiSuggestionRows(): number {
    const internals = this.editorInternals();
    const selected = internals?.autocompleteList?.getSelectedItem();
    return selected && isTuiEmojiCompletion(selected)
      ? (internals?.renderedAutocompleteHeight ?? 0)
      : 0;
  }

  private replaceShortcodeBeforeCursor(tokenLength: number, emoji: string): void {
    const internals = this.editorInternals();
    if (
      internals &&
      typeof internals.pushUndoSnapshot === "function" &&
      typeof internals.setCursorCol === "function" &&
      typeof internals.cancelAutocomplete === "function"
    ) {
      const { state } = internals;
      const cursorLine = state.cursorLine;
      const cursorCol = state.cursorCol;
      const currentLine = state.lines[cursorLine] ?? "";
      const replaceStart = Math.max(0, cursorCol - tokenLength);
      internals.pushUndoSnapshot();
      internals.lastAction = null;
      state.lines[cursorLine] =
        currentLine.slice(0, replaceStart) + emoji + currentLine.slice(cursorCol);
      internals.setCursorCol(replaceStart + emoji.length);
      internals.cancelAutocomplete();
      this.onChange?.(this.getText());
      return;
    }
    if (this.isShowingAutocomplete()) {
      super.handleInput("\u001b");
    }
    const previousOnChange = this.onChange;
    this.onChange = undefined;
    try {
      for (let index = 0; index < tokenLength; index += 1) {
        super.handleInput("\u007f");
      }
    } finally {
      this.onChange = previousOnChange;
    }
    this.insertTextAtCursor(emoji);
  }

  private tryCompleteClosingEmojiShortcode(data: string): boolean {
    const internals = this.editorInternals();
    if (
      !this.emojiShortcodesEnabled ||
      internals?.isInPaste === true ||
      internals?.jumpMode != null ||
      data.includes(BRACKETED_PASTE_START) ||
      !isTypedColon(data)
    ) {
      return false;
    }
    const cursor = this.getCursor();
    const replacement = resolveTuiClosingEmojiShortcode(
      this.emojiResolver,
      this.getLines(),
      cursor.line,
      cursor.col,
    );
    if (!replacement) {
      return false;
    }
    this.replaceShortcodeBeforeCursor(replacement.tokenLength, replacement.emoji);
    return true;
  }

  constructor(
    tui: TUI,
    theme: EditorTheme,
    private readonly screenReader = false,
  ) {
    super(tui, theme, screenReader ? { paddingX: 2 } : undefined);
    this.draftIntent = undefined;
  }

  override render(width: number): string[] {
    const lines = super.render(width);
    if (!this.screenReader) {
      return lines;
    }
    const suggestionCount = this.editorInternals()?.renderedAutocompleteHeight ?? 0;
    const bottomBorder = lines.length - suggestionCount - 1;
    const rows = lines.flatMap((line, index) => {
      if (index !== 0 && index !== bottomBorder) {
        return [index === 1 && width >= 5 ? `$ ${line.slice(2)}` : line];
      }
      const hidden = /([↑↓])(?: (\d+) more)?/u.exec(line);
      if (!hidden && !line.endsWith("...")) {
        return [];
      }
      const count = hidden?.[2];
      const where = index === 0 ? "above" : "below";
      return wrapTextWithAnsi(
        count ? `${count} more line${count === "1" ? "" : "s"} ${where}` : `more lines ${where}`,
        Math.max(1, width),
      );
    });
    if (this.focused && suggestionCount > 0) {
      const padding = Math.max(0, Math.min(2, Math.floor((width - 1) / 2)));
      const prefix = " ".repeat(padding) + "→ ";
      const index = rows.findIndex(
        (line, rowIndex) => rowIndex >= rows.length - suggestionCount && line.startsWith(prefix),
      );
      if (index >= 0) {
        const plain = rows.map((line) => line.split(CURSOR_MARKER).join(""));
        plain[index] =
          `${" ".repeat(prefix.length)}${CURSOR_MARKER}${plain[index]?.slice(prefix.length)}`;
        return plain;
      }
    }
    return rows;
  }

  override handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return;
    }

    if (this.pendingCtrlX) {
      const allowSendNow = this.pendingCtrlX === "editor";
      this.pendingCtrlX = undefined;
      if (matchesKey(data, Key.ctrl("o")) && this.onOpenSideAnswer?.()) {
        return;
      }
      if (allowSendNow && matchesKey(data, Key.ctrl("s")) && this.onSendNow) {
        this.onSendNow();
        return;
      }
    }

    const internals = this.editorInternals();
    if (
      this.onBracketedPaste &&
      data.startsWith(BRACKETED_PASTE_START) &&
      data.endsWith(BRACKETED_PASTE_END)
    ) {
      const content = data.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
      if (this.onBracketedPaste(content)) {
        if (internals && internals.jumpMode != null) {
          internals.jumpMode = null;
        }
        return;
      }
    }

    if (this.onPasteImage && (matchesKey(data, Key.ctrl("v")) || matchesKey(data, Key.alt("v")))) {
      if (internals && internals.jumpMode != null) {
        internals.jumpMode = null;
      }
      this.onPasteImage();
      return;
    }

    if (
      this.onBackspaceEmpty &&
      matchesKey(data, Key.backspace) &&
      this.getText().length === 0 &&
      !this.isShowingAutocomplete() &&
      this.onBackspaceEmpty()
    ) {
      if (internals && internals.jumpMode != null) {
        internals.jumpMode = null;
      }
      return;
    }
    for (const [key, property] of SHORTCUT_HANDLERS) {
      const handler = this[property];
      if (matchesKey(data, key) && handler) {
        if (internals && internals.jumpMode != null) {
          internals.jumpMode = null;
        }
        handler.call(this);
        return;
      }
    }
    if (matchesKey(data, Key.escape) && this.onEscape && !this.isShowingAutocomplete()) {
      if (internals && internals.jumpMode != null) {
        internals.jumpMode = null;
      }
      this.onEscape();
      return;
    }
    if (matchesKey(data, Key.ctrl("c")) && this.onCtrlC) {
      if (internals && internals.jumpMode != null) {
        internals.jumpMode = null;
      }
      this.onCtrlC();
      return;
    }
    if (matchesKey(data, Key.ctrl("d")) && this.getText().length === 0 && this.onCtrlD) {
      if (internals && internals.jumpMode != null) {
        internals.jumpMode = null;
      }
      this.onCtrlD();
      return;
    }

    if (matchesKey(data, Key.ctrl("x")) && (this.onOpenSideAnswer || this.onSendNow)) {
      const completing = this.isShowingAutocomplete();
      if (this.onOpenSideAnswer || !completing) {
        this.pendingCtrlX = completing ? "side-answer-only" : "editor";
        return;
      }
    }
    if (
      matchesKey(data, Key.ctrl("enter")) &&
      !this.isShowingAutocomplete() &&
      this.onSendNow?.()
    ) {
      return;
    }

    const altGrPrintable = decodeAltGrPrintable(data);
    if (altGrPrintable !== undefined) {
      if (this.tryCompleteClosingEmojiShortcode(altGrPrintable)) {
        return;
      }
      super.handleInput(altGrPrintable);
      return;
    }

    if (this.tryCompleteClosingEmojiShortcode(data)) {
      return;
    }

    const keybindings = getKeybindings();
    if (
      this.onRecallQueued &&
      !this.isShowingAutocomplete() &&
      keybindings.matches(data, "tui.editor.cursorUp") &&
      this.getCursor().line === 0 &&
      internals?.isOnFirstVisualLine?.() !== false &&
      this.onRecallQueued()
    ) {
      return;
    }

    if (
      this.isShowingAutocomplete() &&
      keybindings.matches(data, "tui.select.confirm") &&
      keybindings.matches(data, "tui.input.submit")
    ) {
      const cursor = this.getCursor();
      const lines = this.getLines();
      const cursorAtEnd =
        cursor.line === lines.length - 1 && cursor.col === (lines[cursor.line]?.length ?? 0);
      if (cursorAtEnd && this.shouldSubmitAutocomplete?.(this.getText())) {
        super.setText(this.getText());
      }
    }

    const onSubmit = keybindings.matches(data, "tui.input.submit") ? this.onSubmit : undefined;
    if (onSubmit) {
      const expandedText = this.getExpandedText();
      this.onSubmit = (text) => onSubmit(expandedText.replace(expandedText.trim(), () => text));
      this.submittingIntent = this.draftIntent;
    }
    try {
      super.handleInput(data);
    } finally {
      if (onSubmit) {
        this.submittingIntent = undefined;
        this.onSubmit = onSubmit;
      }
    }
    const lines = internals?.state.lines;
    if (internals?.historyDraft || (lines?.length === 1 && lines[0] === "")) {
      this.draftIntent = undefined;
    }
  }
}
