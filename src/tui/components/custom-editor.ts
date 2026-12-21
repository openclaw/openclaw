import { Editor, getKeybindings, isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";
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
  shouldSubmitAutocomplete?: (text: string) => boolean;
  emojiShortcodesEnabled = true;

  private readonly emojiResolver = createTuiEmojiResolver();
  private inBracketedPaste = false;
  private pendingJumpMode = false;

  private replaceShortcodeBeforeCursor(tokenLength: number, emoji: string): void {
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
    if (!this.emojiShortcodesEnabled || this.inBracketedPaste || !isTypedColon(data)) {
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

  override handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return;
    }

    if (this.pendingJumpMode) {
      this.pendingJumpMode = false;
      super.handleInput(data);
      return;
    }

    const pasteStartIndex = data.lastIndexOf(BRACKETED_PASTE_START);
    const pasteEndIndex = data.lastIndexOf(BRACKETED_PASTE_END);
    if (this.inBracketedPaste || pasteStartIndex !== -1) {
      if (pasteStartIndex > pasteEndIndex) {
        this.inBracketedPaste = true;
      } else if (pasteEndIndex !== -1) {
        this.inBracketedPaste = false;
      }
      super.handleInput(data);
      return;
    }

    for (const [key, property] of SHORTCUT_HANDLERS) {
      const handler = this[property];
      if (matchesKey(data, key) && handler) {
        handler.call(this);
        return;
      }
    }
    if (matchesKey(data, Key.escape) && this.onEscape && !this.isShowingAutocomplete()) {
      this.onEscape();
      return;
    }
    if (matchesKey(data, Key.ctrl("c")) && this.onCtrlC) {
      this.onCtrlC();
      return;
    }
    if (matchesKey(data, Key.ctrl("d")) && this.getText().length === 0 && this.onCtrlD) {
      this.onCtrlD();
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

    const keybindings = getKeybindings();
    if (
      !this.isShowingAutocomplete() &&
      (keybindings.matches(data, "tui.editor.jumpForward") ||
        keybindings.matches(data, "tui.editor.jumpBackward"))
    ) {
      this.pendingJumpMode = true;
      super.handleInput(data);
      return;
    }

    if (this.tryCompleteClosingEmojiShortcode(data)) {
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
        this.setText(this.getText());
      }
    }

    if (keybindings.matches(data, "tui.input.submit") && this.onSubmit) {
      const expandedText = this.getExpandedText();
      const onSubmit = this.onSubmit;
      this.onSubmit = (text) => onSubmit(expandedText.replace(expandedText.trim(), () => text));
      try {
        super.handleInput(data);
      } finally {
        this.onSubmit = onSubmit;
      }
      return;
    }
    super.handleInput(data);
  }
}
