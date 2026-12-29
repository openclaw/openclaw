import { translateControlUiMessage } from "openclaw/plugin-sdk/control-ui";
import { messages } from "./locales.js";

let locale = (): string => "en";

export function bindLocale(host: { readonly locale: string }): void {
  locale = () => host.locale;
}

export function t(key: string, params?: Record<string, string>): string {
  return translateControlUiMessage(messages, locale(), key, params);
}
