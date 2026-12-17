import type { Locale } from "../../../../src/shared/control-ui-locale.ts";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import { i18n } from "../../i18n/lib/translate.ts";
import { projectSource } from "./projection.ts";

const englishListeners = createChangeListeners({ snapshot: true });
const registeredEnglish = new WeakSet<() => unknown>();

export function registerEnglishCatalog(register: () => void): void {
  if (registeredEnglish.has(register)) {
    return;
  }
  register();
  registeredEnglish.add(register);
  englishListeners.publish();
}

export function projectI18n(source: {
  getLocale(): Locale;
  t(key: string, params?: Record<string, string>): string;
  subscribe(listener: () => void): () => void;
}) {
  const projection = projectSource(source, {
    read: (current) => current,
    subscribe: (current, notify) => {
      const stopLocale = current.subscribe(notify);
      const stopEnglish = englishListeners.subscribe(notify);
      return () => {
        stopLocale();
        stopEnglish();
      };
    },
    equality: "revision",
  });
  return {
    ...projection,
    locale: () => projection.read().getLocale(),
    t: (key: string, params?: Record<string, string>) => projection.read().t(key, params),
  };
}

const translation = projectI18n(i18n);
export const t = translation.t;
export const getLocale = translation.locale;
export const i18nRevision = translation.revision;
export const subscribeI18n = translation.subscribe;
