import en from "./locales/en.js";

export type TranslationMap = { readonly [key: string]: string | TranslationMap };

export function messages(locale: string): TranslationMap | undefined {
  return locale === "en" ? en : undefined;
}
