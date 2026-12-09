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
  } catch {
    // Storage restrictions must not prevent reordering the current picker.
  }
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

/** Whether the last tab the user chose in the model picker was Favorites. */
export function loadModelPickerFavoritesTab(): boolean {
  return getSafeLocalStorage()?.getItem(FAVORITES_TAB_KEY) === "1";
}

export function saveModelPickerFavoritesTab(favorites: boolean): void {
  try {
    getSafeLocalStorage()?.setItem(FAVORITES_TAB_KEY, favorites ? "1" : "0");
  } catch {
    // Storage restrictions only lose the remembered tab.
  }
}

export function saveModelProviderOrder(order: string[]): void {
  try {
    getSafeLocalStorage()?.setItem(KEY, JSON.stringify(order));
  } catch {
    // Storage restrictions must not prevent reordering the current picker.
  }
}
