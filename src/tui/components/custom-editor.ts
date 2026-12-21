import { Editor, getKeybindings, isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";

const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const KITTY_CSI_U_SUFFIX_REGEX = /^(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/u;
const KITTY_MODIFIERS = {
  alt: 2,
  ctrl: 4,
};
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
  shouldSubmitAutocomplete?: (text: string) => boolean;

  override handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return;
    }

    if (
      this.onBracketedPaste &&
      data.startsWith(BRACKETED_PASTE_START) &&
      data.endsWith(BRACKETED_PASTE_END)
    ) {
      const content = data.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
      if (this.onBracketedPaste(content)) {
        return;
      }
    }

    if (this.onPasteImage && (matchesKey(data, Key.ctrl("v")) || matchesKey(data, Key.alt("v")))) {
      this.onPasteImage();
      return;
    }

    if (
      this.onBackspaceEmpty &&
      this.getText().length === 0 &&
      !this.isShowingAutocomplete() &&
      matchesKey(data, Key.backspace) &&
      this.onBackspaceEmpty()
    ) {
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
      super.handleInput(altGrPrintable);
      return;
    }

    const keybindings = getKeybindings();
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
