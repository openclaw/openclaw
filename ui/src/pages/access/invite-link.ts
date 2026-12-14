import { createMemo, createSignal } from "solid-js";
import { createTimeout } from "../../lib/reactive/timers.ts";
import type { CreatedInvite } from "./invites.ts";
import { INVITE_EXPIRED, INVITE_USED, type PeopleError } from "./people-error.ts";
import type { Invite } from "./types.ts";

export function createInviteLinkState(
  invite: () => CreatedInvite | null | undefined,
  error: () => PeopleError | null | undefined,
  fallbackFocus: () => HTMLButtonElement | undefined,
  invites: () => Invite[] | undefined,
) {
  const [checkedAt, setCheckedAt] = createSignal(0);
  const checkTime = () => setCheckedAt(Date.now());
  const remaining = (made: CreatedInvite) =>
    made.expiresAt * 1000 - Math.max(checkedAt(), Date.now());
  const ended = createMemo<PeopleError | undefined>((previous) => {
    const made = invite();
    if (!made) {
      return undefined;
    }
    if (previous) {
      return previous;
    }
    const failure = error();
    if (failure?.inviteEnded) {
      return failure;
    }
    const status = invites()?.find((row) => row.inviteId === made.registration.inviteId)?.status;
    if (status && status !== "open" && status !== "expired") {
      return { message: INVITE_USED, diagnostic: "" };
    }
    return status === "expired" || remaining(made) <= 0
      ? { message: INVITE_EXPIRED, diagnostic: "" }
      : undefined;
  });
  createTimeout(checkTime, () => {
    const made = invite();
    return made && !ended() ? Math.max(0, remaining(made)) : undefined;
  });
  const restoreOnRemoval = (element: HTMLElement) => () => {
    if (element.contains(document.activeElement) && ended()) {
      fallbackFocus()?.focus();
    }
  };
  const canUse = () => {
    const made = invite();
    if (!made || ended()) {
      return false;
    }
    if (remaining(made) <= 0) {
      checkTime();
      return false;
    }
    return true;
  };
  return { ended, canUse, restoreOnRemoval };
}
