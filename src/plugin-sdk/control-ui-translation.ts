export type TranslationMap = { readonly [key: string]: string | TranslationMap };

type ControlUiTranslator = (key: string, params?: Record<string, string>) => string;

type ControlUiLocaleCatalog = {
  messages: (locale: string) => TranslationMap | undefined;
  loadMessages: (locale: string) => void | Promise<void>;
};

type ControlUiLocaleState = readonly [
  () => Readonly<Record<string, TranslationMap>>,
  (value: Readonly<Record<string, TranslationMap>>) => unknown,
];

function lookup(messages: TranslationMap | undefined, key: string): unknown {
  let value: string | TranslationMap | undefined = messages;
  for (const part of key.split(".")) {
    value = value && typeof value === "object" ? value[part] : undefined;
  }
  return value;
}

export function translateControlUiMessage(
  messages: (locale: string) => TranslationMap | undefined,
  locale: string,
  key: string,
  params?: Record<string, string>,
): string {
  const value = lookup(messages(locale), key) ?? lookup(messages("en"), key);
  return typeof value === "string"
    ? value.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? `{${name}}`)
    : key;
}

/** Bind a reactive or getter-backed locale source to a plugin-owned message catalog. */
export function createControlUiTranslator(
  messages: (locale: string) => TranslationMap | undefined,
  locale: () => string,
): ControlUiTranslator {
  return (key: string, params?: Record<string, string>): string =>
    translateControlUiMessage(messages, locale(), key, params);
}

/** Build a lazy plugin-owned locale catalog with optional reactive state (for example Solid createSignal). */
export function createControlUiLocaleCatalog(params: {
  en: TranslationMap;
  loadTranslated: () => Promise<{ default: Readonly<Record<string, TranslationMap>> }>;
  createState?: (initial: Readonly<Record<string, TranslationMap>>) => ControlUiLocaleState;
}): ControlUiLocaleCatalog {
  let fallbackTranslated: Readonly<Record<string, TranslationMap>> = {};
  const [readTranslated, writeTranslated]: ControlUiLocaleState = params.createState
    ? params.createState({})
    : [
        () => fallbackTranslated,
        (next) => {
          fallbackTranslated = next;
        },
      ];

  const messages = (locale: string): TranslationMap | undefined =>
    locale === "en" ? params.en : readTranslated()[locale];

  const loadTranslated = async (): Promise<void> => {
    try {
      const { default: catalog } = await params.loadTranslated();
      writeTranslated(catalog);
    } catch {
      // Translation assets are optional; keep the English fallback if a fetch fails.
    }
  };

  const loadMessages = (locale: string): void | Promise<void> => {
    if (locale === "en" || readTranslated()[locale]) {
      return;
    }
    return loadTranslated();
  };

  return { messages, loadMessages };
}
