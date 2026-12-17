import { UI_APPEARANCE_PREFERENCE_KEYS } from "../../packages/gateway-protocol/src/schema/ui-appearance-preferences.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getCanonicalUserPreferences } from "../state/user-preferences.js";
import { projectPublicConfig } from "./config-public-projection.js";
import type { ControlUiBootstrapConfig } from "./control-ui-bootstrap-contract.js";
import type { AuthorizedControlUiReadRequest } from "./http-auth-utils.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import {
  DEFINITION_PREFIX,
  selectedThemeForPreferences,
  selectedThemeId,
} from "./theme-catalog.js";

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
  const display =
    config && authorizeOperatorScopesForMethod("config.get", viewer.operatorScopes).allowed
      ? projectPublicConfig(config)
      : undefined;
  const preferences = await preferencesRead;
  const entries = preferences?.entries ?? {};
  const themeConfig = display ? (config ?? {}) : {};
  const id = selectedThemeId(entries, themeConfig);
  const definitionKey = id.startsWith("user/") ? `${DEFINITION_PREFIX}${id.slice(5)}` : undefined;
  const definition =
    profileId && definitionKey
      ? await getCanonicalUserPreferences(profileId, [definitionKey]).catch(() => undefined)
      : undefined;
  const theme = id.includes("/")
    ? selectedThemeForPreferences({ ...entries, ...definition?.entries }, themeConfig, profileId)
    : undefined;
  return {
    ...(theme ? { theme } : {}),
    ...(profileId ? { profileId } : {}),
    ...(display ? { config: display } : {}),
    ...(preferences ? { entries: preferences.entries } : {}),
  };
}
