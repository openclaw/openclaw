import { UI_APPEARANCE_PREFERENCE_KEYS } from "../../packages/gateway-protocol/src/schema/ui-appearance-preferences.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getCanonicalUserPreferences } from "../state/user-preferences.js";
import { projectPublicConfig } from "./config-public-projection.js";
import type { ControlUiBootstrapConfig } from "./control-ui-bootstrap-contract.js";
import type { AuthorizedControlUiReadRequest } from "./http-auth-utils.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";

export async function prepareControlUiBootstrapPreferences(
  config: OpenClawConfig | undefined,
  viewer: Pick<AuthorizedControlUiReadRequest, "operatorScopes" | "authenticatedUserProfile">,
): Promise<ControlUiBootstrapConfig["preferences"]> {
  const profileId = viewer.authenticatedUserProfile?.profileId;
  const preferencesRead = profileId
    ? getCanonicalUserPreferences(profileId, [
        ...Object.values(UI_APPEARANCE_PREFERENCE_KEYS),
        "ui.railShortcuts",
      ]).catch(() => undefined)
    : undefined;
  // The display seed is the public projection config.get serves read-scope clients.
  const display =
    config && authorizeOperatorScopesForMethod("config.get", viewer.operatorScopes).allowed
      ? projectPublicConfig(config)
      : undefined;
  // A failed optional seed leaves the connected preference reader responsible for recovery.
  const preferences = await preferencesRead;
  return {
    ...(profileId ? { profileId } : {}),
    ...(display ? { config: display } : {}),
    ...(preferences ? { entries: preferences.entries } : {}),
  };
}
