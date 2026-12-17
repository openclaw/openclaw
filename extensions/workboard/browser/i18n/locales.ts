import { createControlUiLocaleCatalog } from "openclaw/plugin-sdk/control-ui-translation";
import { createSignal } from "solid-js";
import en from "./locales/en.ts";

export const { messages, loadMessages } = createControlUiLocaleCatalog({
  en,
  createState: createSignal,
  loadTranslated: () => import("./locales/translated.json", { with: { type: "json" } }),
});
