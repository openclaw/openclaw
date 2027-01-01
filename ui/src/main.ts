import "./styles.css";
import "./styles/settings-native-controls.css";
import "./styles/checkbox.css";
import { unsupportedControlUiBrowser } from "./app/boot-capabilities.ts";
import { adoptBootComposer } from "./app/boot-composer.ts";
import { prepareApplicationStartup } from "./app/bootstrap-connection.ts";
import { initializeControlUiDocumentHead } from "./app/control-ui-document-head.ts";
import { startEarlyApplicationGateway } from "./app/early-gateway.ts";
import { openClawIdDocumentConfig } from "./app/openclaw-id-document.ts";
import { OPENCLAW_ID_CALLBACK_PATH } from "./lib/openclaw-id/callback-contract.ts";

const openclawIdDocument = openClawIdDocumentConfig();
if (
  openclawIdDocument &&
  window.location.pathname.replace(/\/+$/, "") ===
    `${openclawIdDocument.basePath.replace(/\/+$/, "")}${OPENCLAW_ID_CALLBACK_PATH}`
) {
  void import("./lib/openclaw-id/sign-in-callback.ts").then((callback) =>
    callback.finishOpenClawIdCallback(),
  );
} else if (!unsupportedControlUiBrowser) {
  const initial = prepareApplicationStartup();
  adoptBootComposer(initial);
  initializeControlUiDocumentHead();
  const early = startEarlyApplicationGateway(initial);
  const runtime = import("./main.runtime.ts");
  void Promise.all([
    runtime,
    early?.credentials && !early.credentials.hasWarmBoot
      ? early.transport.client.initialConnectSent
      : undefined,
  ]).then(
    ([{ startControlUi }]) => startControlUi(initial, early),
    (error: unknown) => {
      // The import map names this file in a build; the dev server has none.
      const file = "./main.runtime.ts";
      const detail = import.meta.env.DEV ? new URL(file, import.meta.url).href : null;
      window.dispatchEvent(new CustomEvent("openclaw-control-ui-import-failed", { detail }));
      throw error;
    },
  );
}
