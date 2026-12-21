import { Editor, getKeybindings, isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";

const KITTY_CSI_U_SUFFIX_REGEX = /^(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/u;
const MODIFY_OTHER_KEYS_CTRL_ENTER_SUFFIX_REGEX = /^27;(\d+);13~$/u;
const KITTY_MODIFIERS = {
  shift: 1,
  alt: 2,
  ctrl: 4,
};
const ENTER_CODEPOINT = 13;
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

function isCtrlEnter(data: string): boolean {
  if (!data.startsWith("\u001b[")) {
    return false;
  }
  const suffix = data.slice(2);
  const kittyMatch = suffix.match(KITTY_CSI_U_SUFFIX_REGEX);
  if (kittyMatch) {
    const codepoint = Number.parseInt(kittyMatch[1] ?? "", 10);
    const modifierValue = kittyMatch[4] ? Number.parseInt(kittyMatch[4], 10) : 1;
    const modifier = (Number.isFinite(modifierValue) ? modifierValue - 1 : 0) & ~LOCK_MODIFIER_MASK;
    return codepoint === ENTER_CODEPOINT && modifier === KITTY_MODIFIERS.ctrl;
  }
  const modifyMatch = MODIFY_OTHER_KEYS_CTRL_ENTER_SUFFIX_REGEX.exec(suffix);
  if (!modifyMatch) {
    return false;
  }
  const modifierValue = Number.parseInt(modifyMatch[1] ?? "", 10);
  const modifier = (Number.isFinite(modifierValue) ? modifierValue - 1 : 0) & ~LOCK_MODIFIER_MASK;
  return modifier === KITTY_MODIFIERS.ctrl;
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
  onRecallQueued?: () => boolean;
  onSendNow?: (text: string) => boolean;
  shouldSubmitAutocomplete?: (text: string) => boolean;

  private pendingCtrlX = false;

  override handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return;
    }

    if (this.pendingCtrlX) {
      this.pendingCtrlX = false;
      if (matchesKey(data, Key.ctrl("s")) && this.onSendNow) {
        this.onSendNow(this.getExpandedText());
        return;
      }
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

    if (!this.isShowingAutocomplete() && this.onSendNow) {
      if (matchesKey(data, Key.ctrl("x"))) {
        this.pendingCtrlX = true;
        return;
      }
      if (isCtrlEnter(data)) {
        if (this.onSendNow(this.getExpandedText())) {
          return;
        }
      }
    }

    const altGrPrintable = decodeAltGrPrintable(data);
    if (altGrPrintable !== undefined) {
      super.handleInput(altGrPrintable);
      return;
    }

    const keybindings = getKeybindings();
    if (
      !this.isShowingAutocomplete() &&
      this.onRecallQueued &&
      keybindings.matches(data, "tui.editor.cursorUp") &&
      this.getCursor().line === 0 &&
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
