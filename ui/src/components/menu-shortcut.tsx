import { Show } from "solid-js";
import type { KeyboardShortcutCombo } from "../lib/keyboard-shortcut-contract.ts";
import { Kbd, KeyboardShortcut } from "./solid/kbd.tsx";

export function MenuShortcut(props: { shortcut: string; alias?: KeyboardShortcutCombo }) {
  return (
    <span class="session-menu__shortcut" aria-hidden="true">
      <Kbd keys={props.shortcut.toUpperCase()} inline />
      <Show when={props.alias} keyed>
        {(alias) => (
          <>
            {" "}
            / <KeyboardShortcut combo={alias} inline />
          </>
        )}
      </Show>
    </span>
  );
}
