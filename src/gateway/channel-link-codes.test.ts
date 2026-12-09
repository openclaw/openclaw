import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { issueChannelLinkCode, takeChannelLinkCode } from "./channel-link-codes.js";

// Codes are process state; each test uses its own profile.
const person = () => ({ profileId: randomUUID(), channelId: "slack", accountId: "default" });

it("redeems a code once, in any case and with or without its hyphen", () => {
  const target = person();
  const { code, expiresAt } = issueChannelLinkCode(target, 1_000);
  expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  expect(expiresAt).toBe(1_000 + 10 * 60_000);
  expect(
    takeChannelLinkCode(`  link ${code.replace("-", "").toLowerCase()} `, target, 2_000),
  ).toEqual(target);
  expect(takeChannelLinkCode(`link ${code}`, target, 2_000)).toBeUndefined();
});

it("spends an expired code and ignores messages that only contain one", () => {
  const target = person();
  const { code, expiresAt } = issueChannelLinkCode(target, 0);
  expect(takeChannelLinkCode(`please link ${code}`, target, 1)).toBeUndefined();
  expect(takeChannelLinkCode(`link ${code}`, target, expiresAt)).toBeUndefined();
  const fresh = issueChannelLinkCode(target, expiresAt);
  expect(takeChannelLinkCode(`link ${code}`, target, expiresAt)).toBeUndefined();
  expect(takeChannelLinkCode(`link ${fresh.code}`, target, expiresAt)).toEqual(target);
});

it("limits issuance per profile within a sliding window", () => {
  const target = person();
  for (let issued = 0; issued < 5; issued += 1) {
    issueChannelLinkCode({ ...target, accountId: `account-${issued}` }, issued);
  }
  expect(() => issueChannelLinkCode(target, 5)).toThrow(/Too many link codes/);
  expect(() => issueChannelLinkCode(person(), 5)).not.toThrow();
  expect(() => issueChannelLinkCode(target, 15 * 60_000 + 1)).not.toThrow();
});
