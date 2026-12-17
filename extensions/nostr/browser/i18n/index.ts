import { createControlUiTranslator } from "openclaw/plugin-sdk/control-ui-translation";
import { messages } from "./locales.ts";

export const createTranslator = (locale: () => string) =>
  createControlUiTranslator(messages, locale);

export type Translator = ReturnType<typeof createTranslator>;
