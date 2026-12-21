import { listen } from "../lib/reactive/listener.ts";

let held = false;
let suppressed = false;
const dismissers = new Set<() => void>();

function update(event: MouseEvent | KeyboardEvent): void {
  held = event.ctrlKey || event.metaKey;
  if (!held) {
    if (event.type === "pointerover") {
      suppressed = false;
    }
    return;
  }
  if (suppressed) {
    return;
  }
  suppressed = true;
  for (const dismiss of dismissers) {
    dismiss();
  }
}

listen(document, "keydown", update, true);
listen(document, "keyup", update, true);
listen(document, "pointerover", update, true);
listen(
  document,
  "focusin",
  () => {
    if (!held) {
      suppressed = false;
    }
  },
  true,
);
listen(window, "blur", () => {
  held = false;
});

export const linkPreviewModifiers = {
  get suppressed(): boolean {
    return suppressed;
  },
  subscribe(dismiss: () => void): () => void {
    dismissers.add(dismiss);
    return () => {
      dismissers.delete(dismiss);
    };
  },
};
