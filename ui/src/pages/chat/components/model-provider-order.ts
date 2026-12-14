import { getSafeLocalStorage } from "../../../local-storage.ts";

const KEY = "openclaw.control.modelProviderOrder.v1";
const MODEL_ORDER_KEY = "openclaw.control.modelPickerModelOrder.v1";
const FAVORITES_TAB_KEY = "openclaw.control.modelPickerFavoritesTab.v1";

export function loadProviderModelOrder(): Map<string, string[]> {
  try {
    const value: unknown = JSON.parse(getSafeLocalStorage()?.getItem(MODEL_ORDER_KEY) ?? "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return new Map();
    }
    return new Map(
      Object.entries(value).flatMap(([provider, models]) =>
        Array.isArray(models)
          ? [[provider, models.filter((model): model is string => typeof model === "string")]]
          : [],
      ),
    );
  } catch {
    return new Map();
  }
}

export function saveProviderModelOrder(order: ReadonlyMap<string, string[]>): void {
  try {
    getSafeLocalStorage()?.setItem(MODEL_ORDER_KEY, JSON.stringify(Object.fromEntries(order)));
  } catch {}
}

export function mergeProviderOrder(saved: readonly string[], live: readonly string[]): string[] {
  if (saved.length === 0) {
    return [...live];
  }
  const liveIds = new Set(live);
  const savedIds = new Set(saved);
  return [...saved.filter((id) => liveIds.has(id)), ...live.filter((id) => !savedIds.has(id))];
}

export function loadModelProviderOrder(): string[] {
  try {
    const value: unknown = JSON.parse(getSafeLocalStorage()?.getItem(KEY) ?? "null");
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

export function loadModelPickerFavoritesTab(): boolean {
  return getSafeLocalStorage()?.getItem(FAVORITES_TAB_KEY) === "1";
}

export function saveModelPickerFavoritesTab(favorites: boolean): void {
  try {
    getSafeLocalStorage()?.setItem(FAVORITES_TAB_KEY, favorites ? "1" : "0");
  } catch {}
}

export function saveModelProviderOrder(order: string[]): void {
  try {
    getSafeLocalStorage()?.setItem(KEY, JSON.stringify(order));
  } catch {}
}
