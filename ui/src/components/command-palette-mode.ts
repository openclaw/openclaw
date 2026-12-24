import { keepMobileReturnNative } from "../lib/browser-platform.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type { CommandPaletteMode, CommandPaletteOpenInput } from "./command-palette-contract.ts";

const MODE_STORAGE_KEY = "openclaw.command-palette.mode.v1";

const PROMPT_ENTER_CHARS = 60;

export function paletteDraftShape(message: string, attachments: boolean) {
  const text = message.trim();
  return {
    prompt: attachments || text.includes("\n") || Array.from(text).length >= PROMPT_ENTER_CHARS,
    empty: !text && !attachments,
  };
}

export function keepPaletteReturnNative(event: KeyboardEvent, mode: CommandPaletteMode): boolean {
  const modified = event.shiftKey || event.altKey || event.metaKey || event.ctrlKey;
  return (mode === "compose" || modified) && keepMobileReturnNative(event);
}

type ModeHooks = {
  draft: () => ReturnType<typeof paletteDraftShape>;
  locked: () => boolean;
  switched: () => void;
};

export class CommandPaletteModes {
  current: CommandPaletteMode = "search";
  private chosen: CommandPaletteMode = "search";
  private automatic = false;
  private keepSearch = false;

  constructor(private readonly hooks: ModeHooks) {}

  open(input: Pick<CommandPaletteOpenInput, "mode" | "submitRequested"> = {}) {
    try {
      const saved = getSafeLocalStorage()?.getItem(MODE_STORAGE_KEY);
      if (saved === "search" || saved === "compose") {
        this.chosen = saved;
      }
    } catch {}
    if (input.mode) {
      this.chosen = input.mode;
      this.keepSearch = input.mode === "search" && this.hooks.draft().prompt;
    }
    this.current = input.mode ?? (input.submitRequested ? "compose" : this.chosen);
    this.automatic = false;
    this.follow();
  }

  get handoffMode(): CommandPaletteMode | undefined {
    return this.keepSearch ? "search" : this.chosen === "compose" ? "compose" : undefined;
  }

  readonly choose = (mode: CommandPaletteMode) => this.switch(mode, true);

  follow(attached = false) {
    const draft = this.hooks.draft();
    this.keepSearch &&= draft.prompt && !attached;
    if (this.current === "search" && draft.prompt && !this.keepSearch) {
      this.switch("compose", false);
    } else if (this.current === "compose" && this.automatic && draft.empty) {
      this.switch("search", false);
    }
  }

  private switch(mode: CommandPaletteMode, choice: boolean) {
    if (this.hooks.locked()) {
      return;
    }
    if (choice) {
      this.chosen = mode;
      try {
        getSafeLocalStorage()?.setItem(MODE_STORAGE_KEY, mode);
      } catch {}
      this.keepSearch = mode === "search" && this.hooks.draft().prompt;
    }
    this.automatic = !choice && mode === "compose";
    if (this.current !== mode) {
      this.current = mode;
      this.hooks.switched();
    }
  }
}
