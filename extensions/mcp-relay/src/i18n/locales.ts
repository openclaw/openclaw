import { createControlUiLocaleCatalog } from "openclaw/plugin-sdk/control-ui-translation";
import en from "./locales/en.ts";

export const { messages, loadMessages } = createControlUiLocaleCatalog({
  en,
  loadTranslated: () => import("./locales/translated.json", { with: { type: "json" } }),
});
