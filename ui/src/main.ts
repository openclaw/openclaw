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
  const { resourceBasePath, settings, startup } = initial;
  const bootstrap = readDocumentBootstrapConfig(resourceBasePath);
  const timeouts = projectControlUiTimeouts(bootstrap?.timeouts);
  const isLocal = documentGatewayMatcher(resourceBasePath)(settings.gatewayUrl);
  const profileId = isLocal ? bootstrap?.preferences?.profileId : undefined;
  const local =
    profileId && !settings.token && !startup.password && !startup.pendingBootstrapToken
      ? readLocalUiTimeouts(settings.gatewayUrl, profileId)
      : settings.timeouts;
  const releaseEarlyTimeouts = bindUiTimeouts((key) =>
    readUiTimeout(key, local, isLocal ? timeouts : undefined),
  );
  initializeControlUiDocumentHead();
  const early = startEarlyApplicationGateway(initial);
  initial.prewarmChatSnapshot();
  void (
    early?.credentials && !early.credentials.hasWarmBoot
      ? early.transport.client.initialConnectSent
      : Promise.resolve()
  )
    .then(() => import("./main.runtime.ts"))
    .then(
      ({ startControlUi }) => startControlUi(initial, early, timeouts),
      (error: unknown) => {
        // The import map names this file in a build; the dev server has none.
        const file = "./main.runtime.ts";
        const detail = import.meta.env.DEV ? new URL(file, import.meta.url).href : null;
        window.dispatchEvent(new CustomEvent("openclaw-control-ui-import-failed", { detail }));
        throw error;
      },
    )
    .finally(releaseEarlyTimeouts);
}
