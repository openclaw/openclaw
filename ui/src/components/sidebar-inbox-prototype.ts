import { createSignal, onSettled } from "solid-js";
import { listen } from "../lib/reactive/listener.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

export const INBOX_NEW_VARIANTS = ["today", "dots", "fold", "row"] as const;
export type InboxNewVariant = (typeof INBOX_NEW_VARIANTS)[number];
const STORAGE_KEY = "openclaw.prototype.inboxNew";
const CHANGE_EVENT = "openclaw-inbox-new-variant";

function readInboxNewVariant(): InboxNewVariant {
  const stored = getSafeLocalStorage()?.getItem(STORAGE_KEY);
  return INBOX_NEW_VARIANTS.find((variant) => variant === stored) ?? "today";
}

export function writeInboxNewVariant(variant: InboxNewVariant): void {
  try {
    getSafeLocalStorage()?.setItem(STORAGE_KEY, variant);
  } catch {}
  globalThis.dispatchEvent(new Event(CHANGE_EVENT));
}

export function createInboxNewVariant() {
  const [variant, setVariant] = createSignal<InboxNewVariant>(readInboxNewVariant());
  onSettled(() => listen(globalThis, CHANGE_EVENT, () => setVariant(readInboxNewVariant())));
  return variant;
}
