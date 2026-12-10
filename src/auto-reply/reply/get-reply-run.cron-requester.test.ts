import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  bindQueuedPersonalCronEditor,
  admitNativeOwnerCron,
  resolveReplyCronChannelRequester,
} from "./get-reply-run.cron-requester.js";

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
        expect(
          admitNativeOwnerCron("native", context, authority?.operatorAuthority)
            ?.managementEntitlement,
        ).toEqual({ source: "channel-owner" });
        expect(admitNativeOwnerCron("parentless", context)).toBeUndefined();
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
        expect(
          resolveReplyCronChannelRequester(context, { ...params, accountId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, senderId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, channel: "other" }),
        ).toBeUndefined();
        host.retire();
        expect(resolveReplyCronChannelRequester(context, params)).toBeUndefined();
      } finally {
        host.retire();
      }
    }),
);

it("restores only the original verified human’s personal edits on a queued run", () => {
  const source = (id: string, scopes: string[]) =>
    createTestOperatorAuthority({ profileId: id, canonicalIdentity: { profileId: id }, scopes });
  const resume = bindQueuedPersonalCronEditor("alice");
  expect(resume?.("queued", source("alice", ["operator.write"]))).toMatchObject({
    personalProfileId: "alice",
    personalEditsOnly: true,
  });
  expect(resume?.("queued", source("bob", ["operator.admin"]))).toBeUndefined();
  expect(resume?.("queued", source("alice", ["operator.read"]))).toBeUndefined();
  expect(resume?.("queued")).toBeUndefined();
});

it.each(["telegram", "discord", "slack"])("rejects an unbound %s owner", (channel) => {
  expect(
    resolveReplyCronChannelRequester({}, { channel, senderId: "123", accountId: "work" }),
  ).toBeUndefined();
});
