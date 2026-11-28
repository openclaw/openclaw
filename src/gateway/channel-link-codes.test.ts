import { afterEach, expect, it } from "vitest";
import {
  ChannelLinkCodeRateLimitError,
  issueChannelLinkCode,
  resetChannelLinkCodesForTest,
  takeChannelLinkCode,
} from "./channel-link-codes.js";

afterEach(resetChannelLinkCodesForTest);

const target = { profileId: "alice", channelId: "slack", accountId: "default" };

it("redeems a code once, in any case and with or without its hyphen", () => {
  const { code, expiresAt } = issueChannelLinkCode(target, 1_000);
  expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  expect(expiresAt).toBe(1_000 + 10 * 60_000);
  expect(takeChannelLinkCode(`  link ${code.replace("-", "").toLowerCase()} `, 2_000)).toEqual(
    target,
  );
  expect(takeChannelLinkCode(`link ${code}`, 2_000)).toBeUndefined();
});

it("spends an expired code and ignores messages that only contain one", () => {
  const { code, expiresAt } = issueChannelLinkCode(target, 0);
  expect(takeChannelLinkCode(`please link ${code}`, 1)).toBeUndefined();
  expect(takeChannelLinkCode(`link ${code}`, expiresAt)).toBeUndefined();
  const fresh = issueChannelLinkCode(target, expiresAt);
  expect(takeChannelLinkCode(`link ${code}`, expiresAt)).toBeUndefined();
  expect(takeChannelLinkCode(`link ${fresh.code}`, expiresAt)).toEqual(target);
});

it("limits issuance per profile within a sliding window", () => {
  for (let issued = 0; issued < 5; issued += 1) {
    issueChannelLinkCode({ ...target, accountId: `account-${issued}` }, issued);
  }
  expect(() => issueChannelLinkCode(target, 5)).toThrow(ChannelLinkCodeRateLimitError);
  expect(() => issueChannelLinkCode({ ...target, profileId: "bob" }, 5)).not.toThrow();
  expect(() => issueChannelLinkCode(target, 15 * 60_000 + 1)).not.toThrow();
});
