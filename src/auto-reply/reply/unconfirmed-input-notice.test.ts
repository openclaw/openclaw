import { describe, expect, it } from "vitest";
import {
  replyMessageInjectionTargetOwner,
  type ReplyMessageInjectionTarget,
} from "../../sessions/session-controller.contracts.js";
import { claimUnconfirmedInputNotice } from "./unconfirmed-input-notice.js";

function targetFor(admissionIdentity: object): ReplyMessageInjectionTarget {
  return {
    [replyMessageInjectionTargetOwner]: { admissionIdentity },
  } as unknown as ReplyMessageInjectionTarget;
}

describe("claimUnconfirmedInputNotice", () => {
  it("grants one notice per run however many inputs it left unread", () => {
    const run = {};
    expect(claimUnconfirmedInputNotice(targetFor(run))).toBe(true);
    // Each steer captures its own target; the run's attachment is what they share.
    expect(claimUnconfirmedInputNotice(targetFor(run))).toBe(false);
    expect(claimUnconfirmedInputNotice(targetFor({})), "another run keeps its own notice").toBe(
      true,
    );
  });
});
