import "./sign-in-callback.css";
import { loadUiPreferences } from "../../app/settings.ts";
import {
  applyTypefaceOverrides,
  loadTypefaceStylesheet,
  resolveTypefaces,
} from "../../app/typography.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import {
  OPENCLAW_ID_CALLBACK_KEY_PREFIX,
  type OpenClawIdCallbackMessage,
} from "./callback-contract.ts";

export function finishOpenClawIdCallback(): void {
  const params = new URLSearchParams(window.location.search);
  const message: OpenClawIdCallbackMessage = {
    state: params.get("state"),
    code: params.get("code"),
    error: params.get("error"),
  };
  if (message.state) {
    getSafeLocalStorage()?.setItem(
      `${OPENCLAW_ID_CALLBACK_KEY_PREFIX}${message.state}`,
      JSON.stringify(message),
    );
  }
  window.history.replaceState(null, "", window.location.pathname);
  const { theme, fontUi, fontChat } = loadUiPreferences();
  loadTypefaceStylesheet(resolveTypefaces(theme, fontUi, fontChat).ui);
  applyTypefaceOverrides(fontUi, fontChat);
  const status = document.createElement("main");
  status.setAttribute("role", "status");
  status.textContent = message.error
    ? "Sign-in was not completed. You can close this window."
    : "Signed in. You can close this window.";
  document.body.classList.add("openclaw-id-callback");
  document.body.replaceChildren(status);
  window.close();
}
