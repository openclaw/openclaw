import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { issueChannelLinkCode, takeChannelLinkCode } from "../../gateway/channel-link-codes.js";
import {
  changeCanonicalUserChannelIdentity,
  listCanonicalUserChannelIdentities,
} from "../../state/user-channel-identity-operations.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { bindRequesterProfile, bindUnlinkedChannelRequester } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
import { tryRedeemChannelLinkCode } from "./channel-link-code.js";
import { createRoutedTestCtx } from "./test-ctx.js";

let state: OpenClawTestState;
let alice: string;
let bob: string;
beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal", applyEnv: true });
  // Codes are process state, so each test issues them for its own people.
  alice = ensureProfileForEmail(`alice-${randomUUID()}@example.test`).id;
  bob = ensureProfileForEmail(`bob-${randomUUID()}@example.test`).id;
});
afterEach(async () => {
  await state.cleanup();
});

const sender = { channelId: "slack", accountId: "default", senderId: "U0123456789" };

function message(text: string, overrides: Partial<MsgContext> = {}) {
  return createRoutedTestCtx("slack", "slack:U0123456789", {
    SenderId: sender.senderId,
    Body: text,
    RawBody: text,
    CommandBody: text,
    ...overrides,
  });
}

function unlinked(text: string, overrides: Partial<MsgContext> = {}) {
  const ctx = message(text, overrides);
  bindUnlinkedChannelRequester(ctx, () => true);
  return ctx;
}

const issue = (profileId: string, accountId = "default") =>
  `link ${issueChannelLinkCode({ profileId, channelId: "slack", accountId }).code}`;

it("links the verified direct-message sender to the code's profile and spends the code", async () => {
  const text = issue(alice);
  expect(await tryRedeemChannelLinkCode(unlinked(text))).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/^Linked this account to your profile/) },
  });
  expect(await listCanonicalUserChannelIdentities(alice)).toEqual([
    { profileId: alice, identity: sender },
  ]);
  expect(await tryRedeemChannelLinkCode(unlinked(text))).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/invalid or expired/) },
  });
});

it("spends a code posted outside a direct message and leaves the message to normal handling", async () => {
  const text = issue(alice);
  expect(await tryRedeemChannelLinkCode(unlinked(text, { ChatType: "group" }))).toEqual({
    handled: false,
  });
  expect(takeChannelLinkCode(text)).toBeUndefined();
  expect(await listCanonicalUserChannelIdentities(alice)).toEqual([]);
});

it("refuses codes from another account, unverified senders and the shared Owner", async () => {
  const otherAccount = issue(alice, "work");
  expect((await tryRedeemChannelLinkCode(unlinked(otherAccount))).handled).toBe(true);
  expect(takeChannelLinkCode(otherAccount)).toBeUndefined();

  const unverified = await tryRedeemChannelLinkCode(message(issue(alice)));
  expect(unverified).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/can't verify your account/) },
  });
  const bot = await tryRedeemChannelLinkCode(unlinked(issue(alice), { SenderIsBot: true }));
  expect(bot).toEqual(unverified);

  expect(await tryRedeemChannelLinkCode(unlinked(issue(GATEWAY_OWNER_PROFILE_ID)))).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/^Linking didn't complete/) },
  });
  expect(await listCanonicalUserChannelIdentities(alice)).toEqual([]);
});

it("never re-links a sender that already belongs to another profile", async () => {
  await changeCanonicalUserChannelIdentity("link", bob, sender);
  const ctx = message(issue(alice));
  bindRequesterProfile(ctx, { id: bob, displayName: "Bob", isCurrent: () => true });
  expect(await tryRedeemChannelLinkCode(ctx)).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/already linked to another profile/) },
  });
  // A stale unlinked ingress fact still meets the canonical conflict check.
  expect(await tryRedeemChannelLinkCode(unlinked(issue(alice)))).toEqual({
    handled: true,
    reply: { text: expect.stringMatching(/already linked to another profile/) },
  });
  expect(await listCanonicalUserChannelIdentities(alice)).toEqual([]);
  expect(await listCanonicalUserChannelIdentities(bob)).toEqual([
    { profileId: bob, identity: sender },
  ]);
});
