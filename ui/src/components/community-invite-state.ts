import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { getSafeLocalStorage, getSafeSessionStorage } from "../local-storage.ts";

export const COMMUNITY_INVITE_KEY = "openclaw:control-ui:community-invite:v3";

let unpersistedDismissal = false;

const COMMUNITY_INVITE_VISIT_KEY = "openclaw:control-ui:community-invite:visit";

export function enterCommunityInviteVisit(firstUse: boolean): boolean {
  const preferences = getSafeLocalStorage();
  const visit = getSafeSessionStorage();
  if (!preferences || !visit) {
    return false;
  }
  try {
    const returning = preferences.getItem(COMMUNITY_INVITE_VISIT_KEY) === "1";
    const protectedVisit =
      firstUse || !returning || visit.getItem(COMMUNITY_INVITE_VISIT_KEY) === "1";
    visit.setItem(COMMUNITY_INVITE_VISIT_KEY, protectedVisit ? "1" : "0");
    if (!returning) {
      preferences.setItem(COMMUNITY_INVITE_VISIT_KEY, "1");
    }
    return !protectedVisit;
  } catch {
    return false;
  }
}

export function isCommunityInviteEligible(): boolean {
  if (unpersistedDismissal) {
    return false;
  }
  try {
    return getSafeLocalStorage()?.getItem(COMMUNITY_INVITE_KEY) === null;
  } catch {
    return false;
  }
}

export function dismissCommunityInvite(): Result<void, "storage-unavailable"> {
  unpersistedDismissal = true;
  try {
    const storage = getSafeLocalStorage();
    if (!storage) {
      return err("storage-unavailable");
    }
    storage.setItem(COMMUNITY_INVITE_KEY, JSON.stringify({ dismissedAtMs: Date.now() }));
    unpersistedDismissal = false;
    return ok(undefined);
  } catch {
    return err("storage-unavailable");
  }
}
