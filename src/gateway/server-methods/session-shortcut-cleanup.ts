import {
  parseSidebarSessionReference,
  UI_RAIL_SHORTCUTS_PREFERENCE_KEY,
} from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getUserPreferenceValues,
  setCanonicalUserPreferences,
} from "../../state/user-preferences.js";
import {
  isUserProfileCatalogReady,
  listResidentUserProfileDisplayFacts,
} from "../../state/user-profile-list.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";
import { publishUserPreferencesChanged } from "./user-preference-events.js";

const preferenceKey = UI_RAIL_SHORTCUTS_PREFERENCE_KEY;

/** Drop a deleted session from every profile's pins and rail shortcuts, which share a size limit. */
export async function removeDeletedSessionShortcuts(
  context: GatewayRequestContext,
  sessionKey: string,
): Promise<void> {
  try {
    if (!isUserProfileCatalogReady()) {
      return;
    }
    const profileIds = listResidentUserProfileDisplayFacts().map(({ id }) => id);
    // A person can reorder pins between the read and the guarded write; reread once.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { values } = await getUserPreferenceValues(profileIds, preferenceKey);
      let conflicted = false;
      for (const [profileId, entries] of values) {
        if (!Array.isArray(entries)) {
          continue;
        }
        const next = entries.filter((entry) => parseSidebarSessionReference(entry) !== sessionKey);
        if (next.length === entries.length) {
          continue;
        }
        const result = await setCanonicalUserPreferences(
          profileId,
          { [preferenceKey]: next },
          { expectedEntries: { [preferenceKey]: entries } },
        );
        if (result?.ok) {
          publishUserPreferencesChanged(context, result.value.profileId, [preferenceKey]);
        } else if (result?.error.code === "conflict") {
          conflicted = true;
        }
      }
      if (!conflicted) {
        return;
      }
    }
  } catch (error) {
    sessionLog.warn(`failed to remove deleted session shortcuts: ${formatErrorMessage(error)}`);
  }
}
