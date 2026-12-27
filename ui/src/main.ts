import "./styles.css";
import { projectControlUiTimeouts } from "../../src/gateway/control-ui-bootstrap-contract.js";
import { unsupportedControlUiBrowser } from "./app/boot-capabilities.ts";
import { prepareApplicationStartup } from "./app/bootstrap-connection.ts";
import "./styles/settings-native-controls.css";
import "./styles/checkbox.css";
import { initializeControlUiDocumentHead } from "./app/control-ui-document-head.ts";
import {
  documentGatewayMatcher,
  readDocumentBootstrapConfig,
} from "./app/document-bootstrap-config.ts";
import { startEarlyApplicationGateway } from "./app/early-gateway.ts";
import { openClawIdDocumentConfig } from "./app/openclaw-id-document.ts";
import { readLocalUiTimeouts } from "./app/settings.ts";
import { OPENCLAW_ID_CALLBACK_PATH } from "./lib/openclaw-id/callback-contract.ts";
import { bindUiTimeouts, readUiTimeout } from "./lib/ui-timeouts.ts";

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
  const bootstrap = documentGatewayMatcher(initial.resourceBasePath)(initial.settings.gatewayUrl)
    ? readDocumentBootstrapConfig(initial.resourceBasePath)
    : undefined;
  const timeouts = projectControlUiTimeouts(bootstrap?.timeouts);
  const local =
    bootstrap?.preferences?.profileId &&
    !initial.settings.token &&
    !initial.startup.password &&
    !initial.startup.pendingBootstrapToken
      ? readLocalUiTimeouts(initial.settings.gatewayUrl, bootstrap.preferences.profileId)
      : initial.settings.timeouts;
  const releaseEarlyTimeouts = bindUiTimeouts((key) => readUiTimeout(key, local, timeouts));
  initializeControlUiDocumentHead();
  const early = startEarlyApplicationGateway(initial);
  initial.prewarmChatSnapshot();
  void (
    early?.credentials && !early.credentials.hasWarmBoot
      ? early.transport.client.initialConnectSent
      : Promise.resolve()
  )
    .then(() => import("./main.runtime.ts"))
    .then(({ startControlUi }) => startControlUi(initial, early))
    .finally(releaseEarlyTimeouts);
}
