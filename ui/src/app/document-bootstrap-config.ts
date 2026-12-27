import {
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  type ControlUiBootstrapConfig,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { normalizeBasePath } from "../app-route-paths.ts";

export function readDocumentBootstrapConfig(
  resourceBasePath: string,
): ControlUiBootstrapConfig | undefined {
  const raw = document.documentElement.getAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
  if (raw) {
    const parsed: ControlUiBootstrapConfig = JSON.parse(raw);
    if (
      typeof parsed.basePath === "string" &&
      normalizeBasePath(parsed.basePath) === normalizeBasePath(resourceBasePath)
    ) {
      return parsed;
    }
  }
  return undefined;
}
