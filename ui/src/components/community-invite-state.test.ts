/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as invite from "./community-invite-state.ts";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  invite.dismissCommunityInvite();
  localStorage.clear();
});

it("allows a new browser origin without writing a marker", () => {
  expect(invite.isCommunityInviteEligible()).toBe(true);
  expect(localStorage.getItem(invite.COMMUNITY_INVITE_KEY)).toBeNull();
});

it.each(["", "{", '{"dismissedAtMs":1760000001000}'])(
  "suppresses the invitation for stored state %j",
  (value) => {
    localStorage.setItem(invite.COMMUNITY_INVITE_KEY, value);
    expect(invite.isCommunityInviteEligible()).toBe(false);
  },
);

it("hides the invitation when browser storage cannot be read", () => {
  vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => {
    throw new Error("storage unavailable");
  });
  expect(invite.isCommunityInviteEligible()).toBe(false);
});

it("offers the Discord invitation after an earlier dismissal and remembers the new choice", () => {
  const previousKey = "openclaw:control-ui:community-invite:v2";
  const previousDismissal = JSON.stringify({ dismissedAtMs: 1_750_000_000_000 });
  localStorage.setItem(previousKey, previousDismissal);
  expect(invite.isCommunityInviteEligible()).toBe(true);

  vi.spyOn(Date, "now").mockReturnValue(1_760_000_001_000);
  expect(invite.dismissCommunityInvite()).toEqual({ ok: true, value: undefined });
  expect(localStorage.getItem(previousKey)).toBe(previousDismissal);
  expect(JSON.parse(localStorage.getItem(invite.COMMUNITY_INVITE_KEY) ?? "null")).toEqual({
    dismissedAtMs: 1_760_000_001_000,
  });
  expect(invite.isCommunityInviteEligible()).toBe(false);
});

it("retains an in-memory dismissal after a failed save", () => {
  vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(invite.dismissCommunityInvite()).toEqual({ ok: false, error: "storage-unavailable" });
  expect(localStorage.getItem(invite.COMMUNITY_INVITE_KEY)).toBeNull();
  expect(invite.isCommunityInviteEligible()).toBe(false);
});
