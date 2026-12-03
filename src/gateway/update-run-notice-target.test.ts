import { expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionDeliveryRoute } from "../infra/session-delivery-queue.records.js";
import { createUpdateRun, getUpdateRun } from "../infra/update-run-ledger.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import * as noticeTransport from "./server-restart-sentinel-notice.js";
import { createRestartSentinelSessionFixture } from "./server-restart-sentinel.test-support.js";
import {
  authorizeUpdateRunNoticeTarget,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";
import { createUpdateRunNotifier } from "./update-run-notice.runtime.js";

it("authorizes linked admins through Discord's direct-recipient grammar and current grant", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
      pluginId: "discord",
      artifactBasename: "api.js",
    });
    const previous = captureActivePluginRegistrySnapshot();
    using _ = { [Symbol.dispose]: () => rollbackStagedPluginRegistry(previous) };
    stageActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", plugin: discordPlugin, source: "test" }]),
      null,
      "default",
    );
    const cfg: OpenClawConfig = {
      channels: { discord: { defaultAccount: "team", accounts: { team: {} } } },
      gateway: {
        auth: { identityScopes: { "ada@example.test": ["operator.admin"] } },
        roles: {
          default: "member",
          definitions: {
            admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
            member: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
          },
        },
      },
    };
    const senderId = "123456789012345678";
    const profile = ensureProfileForEmail("ada@example.test");
    setUserProfileRole(profile.id, "admin");
    linkUserChannelIdentity(profile.id, { channelId: "discord", accountId: "team", senderId });
    const target = {
      kind: "route",
      route: {
        channel: "discord",
        accountId: "team",
        to: `user:${senderId}`,
        chatType: "direct",
      },
    } as const;
    const sessionKey = "agent:main:discord:direct:notice";
    const prepare = (route: SessionDeliveryRoute) =>
      resolveUpdateRunNoticeTarget({
        cfg,
        session: {
          ...createRestartSentinelSessionFixture(sessionKey, {
            sessionId: "notice-probe",
            updatedAt: 1,
            delivery: normalizeSessionDeliveryState({
              context: route,
              origin: { provider: route.channel, chatType: route.chatType },
            }),
          }),
          agentId: "main",
        },
      });
    for (const to of [`user:${senderId}`, `discord:user:${senderId}`, `<@${senderId}>`]) {
      const direct = { ...target, route: { ...target.route, to } };
      expect(await prepare(direct.route)).toMatchObject(direct);
    }
    for (const route of [
      { ...target.route, accountId: "another" },
      { ...target.route, to: `channel:${senderId}` },
      { ...target.route, chatType: "group" as const },
      { ...target.route, to: senderId, chatType: "channel" as const },
    ]) {
      expect((await prepare(route)).kind).toBe("none");
    }
    const admitted = await prepare(target.route);
    expect(await prepare({ ...target.route, accountId: undefined })).toMatchObject(target);
    const run = createUpdateRun({ trigger: "chat", origin: { sessionKey } });
    const send = vi
      .spyOn(noticeTransport, "sendGatewayLifecycleNotice")
      .mockImplementationOnce(async () => {
        expect(getUpdateRun(run.runId)?.origin.deliveryContext).toEqual({
          channel: "discord",
          to: target.route.to,
          accountId: "team",
        });
        return true;
      });
    try {
      const notify = await createUpdateRunNotifier(run, () => cfg, {}, admitted);
      expect(await notify(run, "ack")).toEqual({ delivered: true, owned: true });
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }
    const movedSession = {
      ...createRestartSentinelSessionFixture(sessionKey, {
        sessionId: "moved-session",
        updatedAt: 2,
        delivery: normalizeSessionDeliveryState({
          context: { ...target.route, to: "channel:987654321098765432", threadId: "moved-thread" },
          origin: { provider: "discord", chatType: "group" },
        }),
      }),
      agentId: "main",
    };
    expect(
      await resolveUpdateRunNoticeTarget({
        cfg,
        session: movedSession,
        capturedDestinationOnly: true,
        explicitDeliveryContext: { channel: "discord", to: target.route.to, accountId: "team" },
      }),
    ).toMatchObject({ kind: "route", route: { to: target.route.to, accountId: "team" } });
    const captured = await resolveUpdateRunNoticeTarget({
      cfg,
      session: movedSession,
      capturedDestinationOnly: true,
      explicitDeliveryContext: { channel: "discord", to: target.route.to, accountId: "team" },
    });
    expect(captured.kind === "route" && captured.route.threadId).toBeUndefined();
    expect(
      await resolveUpdateRunNoticeTarget({
        cfg,
        session: movedSession,
        capturedDestinationOnly: true,
        explicitDeliveryContext: { channel: "discord", to: target.route.to },
      }),
    ).toEqual({ kind: "none", reason: "the acknowledged channel account was not recorded" });
    expect(
      await resolveUpdateRunNoticeTarget({
        cfg,
        session: movedSession,
        capturedDestinationOnly: true,
      }),
    ).toEqual({
      kind: "none",
      reason: "the acknowledged update destination was not recorded",
    });
    setUserProfileRole(profile.id, "member");
    expect(authorizeUpdateRunNoticeTarget(cfg, admitted).kind).toBe("none");
    expect((await prepare(target.route)).kind).toBe("none");
    setUserProfileRole(profile.id, "admin");
    expect(authorizeUpdateRunNoticeTarget(cfg, admitted).kind).toBe("none");
    expect(await prepare(target.route)).toMatchObject(target);
    cfg.gateway!.auth!.identityScopes = {};
    const restored = await prepare(target.route);
    expect(restored).toMatchObject(target);
    cfg.gateway!.roles!.definitions.admin!.scopes = ["operator.read"];
    expect(authorizeUpdateRunNoticeTarget(cfg, restored).kind).toBe("none");
  });
});

it.each(["1712345678.123456", undefined])(
  "preserves Slack's acknowledged thread scope (%s)",
  async (threadId) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
        pluginId: "slack",
        artifactBasename: "api.js",
      });
      const previous = captureActivePluginRegistrySnapshot();
      using _ = { [Symbol.dispose]: () => rollbackStagedPluginRegistry(previous) };
      stageActivePluginRegistry(
        createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
        null,
        "default",
      );
      const cfg: OpenClawConfig = { commands: { ownerAllowFrom: ["slack:U12345678"] } };
      const sessionKey = "agent:main:slack:direct:U12345678";
      const session = {
        ...createRestartSentinelSessionFixture(sessionKey, {
          sessionId: "slack-notice",
          updatedAt: 1,
        }),
        agentId: "main",
      };
      const target = await resolveUpdateRunNoticeTarget({
        cfg,
        sessionKey,
        session,
        explicitDeliveryContext: { channel: "slack", to: "U12345678", threadId },
      });
      expect(target.kind).toBe("route");
      if (target.kind !== "route") {
        throw new Error("Slack notice target was not admitted");
      }
      expect(target.route).toMatchObject({ replyToId: threadId, threadId: undefined });
      expect(target.deliveryContext.threadId).toBe(threadId);
      const replay = await resolveUpdateRunNoticeTarget({
        cfg,
        sessionKey: `${sessionKey}:thread:9999999999.999999`,
        session,
        explicitDeliveryContext: target.deliveryContext,
        capturedDestinationOnly: true,
      });
      expect(replay).toMatchObject({
        kind: "route",
        route: {
          to: target.route.to,
          accountId: target.route.accountId,
          replyToId: threadId,
          threadId: undefined,
        },
      });
    });
  },
);
