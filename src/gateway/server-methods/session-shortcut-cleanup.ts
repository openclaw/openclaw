import { isDeepStrictEqual } from "node:util";
import {
  parseSidebarSessionReference,
  UI_RAIL_SHORTCUTS_PREFERENCE_KEY,
} from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  getUserPreferenceValues,
  setCanonicalUserPreferences,
} from "../../state/user-preferences.js";
import {
  isUserProfileCatalogReady,
  listResidentUserProfileDisplayFacts,
} from "../../state/user-profile-list.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { isAgentMainSessionKey, sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";
import { publishUserPreferencesChanged } from "./user-preference-events.js";

const preferenceKey = UI_RAIL_SHORTCUTS_PREFERENCE_KEY;

async function removeSessionShortcuts(
  context: GatewayRequestContext,
  profileId: string,
  entries: readonly unknown[],
  deleted: ReadonlySet<string>,
  assertCurrent?: () => void,
): Promise<unknown[] | "conflict" | undefined> {
  const next = entries.filter((entry) => !deleted.has(parseSidebarSessionReference(entry) ?? ""));
  if (next.length === entries.length) {
    return undefined;
  }
  const result = await setCanonicalUserPreferences(
    profileId,
    { [preferenceKey]: next },
    { expectedEntries: { [preferenceKey]: entries }, assertCurrent },
  );
  if (result?.ok) {
    publishUserPreferencesChanged(context, result.value.profileId, [preferenceKey]);
    return next;
  }
  return result?.error.code === "conflict" ? "conflict" : undefined;
}

export async function removeDeletedSessionShortcuts(
  context: GatewayRequestContext,
  sessionKey: string,
): Promise<void> {
  try {
    if (!isUserProfileCatalogReady()) {
      return;
    }
    const profileIds = listResidentUserProfileDisplayFacts().map(({ id }) => id);
    const deleted = new Set([sessionKey]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { values } = await getUserPreferenceValues(profileIds, preferenceKey);
      let conflicted = false;
      for (const [profileId, entries] of values) {
        if (
          Array.isArray(entries) &&
          (await removeSessionShortcuts(context, profileId, entries, deleted)) === "conflict"
        ) {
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

async function readDeletedSessionKeys(
  context: GatewayRequestContext,
  entries: readonly unknown[],
): Promise<Set<string>> {
  const deleted = new Set<string>();
  const projection = getSessionRowProjection(context);
  if (!projection) {
    return deleted;
  }
  await projection.prepareMembership();
  const cfg = context.getRuntimeConfig();
  for (const entry of entries) {
    const key = parseSidebarSessionReference(entry);
    if (!key || !parseAgentSessionKey(key) || isIncognitoSessionKey(key)) {
      continue;
    }
    const { agentId, canonicalKey } = resolveSessionStoreIdentity({ cfg, sessionKey: key });
    if (
      parseAgentSessionKey(canonicalKey) &&
      !isAgentMainSessionKey(cfg, canonicalKey) &&
      projection.isConfirmedAbsent({ agentId, key: canonicalKey })
    ) {
      deleted.add(key);
    }
  }
  return deleted;
}

export async function pruneDeletedSessionShortcuts(
  context: GatewayRequestContext,
  profileId: string,
  expected: unknown,
  assertCurrent: () => void,
): Promise<unknown[] | "conflict" | undefined> {
  const { values } = await getUserPreferenceValues([profileId], preferenceKey);
  const entries = values.get(profileId);
  // Size validation precedes the preference write. If deletion already freed
  // the slot, let the caller rebase instead of reporting a full sidebar.
  if (!isDeepStrictEqual(entries ?? null, expected)) {
    return "conflict";
  }
  if (!Array.isArray(entries)) {
    return undefined;
  }
  let deleted: Set<string>;
  try {
    deleted = await readDeletedSessionKeys(context, entries);
  } catch (error) {
    sessionLog.warn(`kept saved session shortcuts: ${formatErrorMessage(error)}`);
    return undefined;
  }
  return removeSessionShortcuts(context, profileId, entries, deleted, assertCurrent);
}
