import { isControlUiBrowserSupported } from "./browser-capabilities.ts";

export const unsupportedControlUiBrowser = !isControlUiBrowserSupported();

if (unsupportedControlUiBrowser) {
  window.dispatchEvent(new Event("openclaw-control-ui-unsupported-browser"));
  void import("./unsupported-browser.ts")
    .then(({ showUnsupportedBrowser }) => {
      showUnsupportedBrowser();
    })
    .catch(() => {
      window.dispatchEvent(new Event("openclaw-control-ui-unsupported-browser-failed"));
    });
}
