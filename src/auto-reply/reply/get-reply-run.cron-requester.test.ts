import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  bindLinkedSenderReadmission,
  createReplyCronAuthorityFactory,
  logReplyCronOwnerWithoutAuthority,
  resolveReplyCronChannelRequester,
} from "./get-reply-run.cron-requester.js";

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({
      ...actual.createSubsystemLogger(name),
      info: logInfo,
    }),
  };
});
const recordedReason = (context: object, params: { channel: string; accountId?: string }) => {
  logInfo.mockClear();
  logReplyCronOwnerWithoutAuthority(context, params);
  expect(logInfo).toHaveBeenCalledOnce();
  const [message, fields] = logInfo.mock.calls[0] ?? [];
  expect(message).toBe("cron: owner turn without management authority");
  expect(fields).toMatchObject({ channel: params.channel });
  return (fields as { reason?: string } | undefined)?.reason;
};

it.each(
  ["telegram", "discord", "slack"].flatMap((channel) =>
    ["default", "work"].map((accountId) => ({ channel, accountId })),
  ),
)(
  "captures a configured $channel owner through the real host ingress ($accountId)",
  ({ channel, accountId }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const host = createHostIngressFixture(channel, {
        commands: { ownerAllowFrom: [`${channel}:123`] },
      });
      try {
        const message = ingressMessage(channel, `agent:main:${channel}:direct:123`, "123", {
          accountId: accountId === "default" ? undefined : accountId,
        });
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, { identity: { authentication: "verified" } }),
        );
        const context = host.buildContext({ ...message, channelIngress });
        const authority = getCommandOwnerAuthority(context);
        expect(authority?.isCurrent()).toBe(true);
        expect(authority?.channelPrincipal).toEqual({
          channelId: channel,
          accountId,
          senderId: "123",
        });
        const params = {
          channel,
          senderId: "123",
          accountId: accountId === "default" ? undefined : accountId,
          replyAccountId: "other",
        };
        expect(resolveReplyCronChannelRequester(context, params)).toEqual({
          version: 1,
          channel,
          accountId,
          senderId: "123",
        });
        const savedKind = (chatType: string) =>
          resolveReplyCronChannelRequester(context, { ...params, chatType })?.chatType;
        expect(savedKind("direct")).toBe("direct");
        expect(savedKind("group")).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, accountId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, senderId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, channel: "other" }),
        ).toBeUndefined();
        expect(recordedReason(context, { channel: "other" })).toBe("ingress-identity-mismatch");
        host.retire();
        expect(resolveReplyCronChannelRequester(context, params)).toBeUndefined();
        expect(recordedReason(context, params)).toBe("owner-revoked");
      } finally {
        host.retire();
      }
    }),
);

it.each([
  ["their own chat", "alice", { callerScopedCreation: true }],
  ["another person's chat", "bob", { personalEditsOnly: true }],
])("readmits a linked sender who waited in %s", (_label, creator, access) => {
  const source = (id: string, scopes: string[]) =>
    createTestOperatorAuthority({ profileId: id, canonicalIdentity: { profileId: id }, scopes });
  const readmit = bindLinkedSenderReadmission({
    channel: "telegram",
    senderId: "123",
    personalProfileId: "alice",
  });
  const session = {
    sessionId: "waited",
    updatedAt: 1,
    createdActor: { type: "human", source: "profile", id: creator },
  } as const;
  const scope = readmit("queued", source("alice", ["operator.write"]), session);
  expect(scope).toMatchObject({ personalProfileId: "alice", ...access });
  expect(scope?.managementEntitlement).toBeUndefined();
  expect(readmit("queued", source("bob", ["operator.admin"]), session)).toBeUndefined();
  expect(readmit("queued", source("alice", ["operator.read"]), session)).toBeUndefined();
  expect(readmit("queued", undefined, session)).toBeUndefined();
});

it.each([undefined, "", "   ", "123"])("rejects an unbound Telegram sender %s", (senderId) => {
  expect(
    resolveReplyCronChannelRequester({}, { channel: "telegram", accountId: "work", senderId }),
  ).toBeUndefined();
});

it.each(["telegram", "discord", "slack"])("rejects an unbound %s owner", (channel) => {
  expect(
    resolveReplyCronChannelRequester({}, { channel, senderId: "123", accountId: "work" }),
  ).toBeUndefined();
  expect(recordedReason({}, { channel, accountId: "work" })).toBe("ingress-identity-unbound");
});

it.each([
  ["linked to a non-admin profile", ["operator.write"], false],
  ["admitted as the owner principal", ["operator.admin"], true],
  ["on an asserted channel (no admitted grant)", undefined, true],
] as const)("mints channel-owner management for an owner %s: %s", (_label, scopes, mints) => {
  const context = {};
  bindCommandOwnerAuthority(context, {
    channelPrincipal: { channelId: "discord", accountId: "default", senderId: "123" },
    ...(scopes
      ? {
          operatorAuthority: createTestOperatorAuthority({
            profileId: "person",
            scopes: [...scopes],
          }),
        }
      : {}),
    isCurrent: () => true,
  });
  const params = { channel: "discord", senderId: "123" };
  const factory = createReplyCronAuthorityFactory(context, params);
  expect(factory?.("run-1")?.managementEntitlement).toEqual(
    mints ? { source: "channel-owner" } : undefined,
  );
  if (!mints) {
    expect(recordedReason(context, params)).toBe("grant-without-manage");
  }
});
