import { afterEach, expect, it } from "vitest";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createTargetsTestRegistry } from "../../infra/outbound/targets.test-helpers.js";
import { buildChannelOutboundSessionRoute } from "../../plugin-sdk/channel-core.js";
import { recordInboundSession } from "../../plugin-sdk/conversation-runtime.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import type { RoutePeer } from "../../routing/resolve-route.js";
import { createOutboundTestPlugin } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveDeliveryTarget } from "./delivery-target.js";
import { resolveChannelDefaultAccountIdForDelivery } from "./delivery-target.runtime.js";

const registry = captureActivePluginRegistrySnapshot();
afterEach(() => restoreActivePluginRegistrySnapshot(registry));

function fixture(
  options: {
    defaultAccount?: string;
    bindingAccount?: string;
    main?: SessionEntry;
    rememberedAccount?: string;
    currentPeer?: RoutePeer;
    lastPeer?: RoutePeer;
    differentBase?: boolean;
  } = {},
) {
  const currentPeer: RoutePeer = options.currentPeer ?? { kind: "group", id: "peer" };
  const lastPeer = options.lastPeer ?? currentPeer;
  const plugin = createOutboundTestPlugin({
    id: "forum",
    outbound: {
      deliveryMode: "direct",
      sendText: async () => ({ channel: "forum", messageId: "fixture" }),
      resolveTarget: ({ to }) => ({ ok: true, to: to ?? "peer" }),
    },
    messaging: {
      targetResolver: {
        looksLikeId: () => true,
        resolveTarget: async ({ input }) => ({
          to: input,
          kind: currentPeer.kind === "direct" ? "user" : currentPeer.kind,
        }),
      },
      resolveOutboundSessionRoute: (params) => {
        const peer = params.resolvedTarget ? currentPeer : lastPeer;
        const route = buildChannelOutboundSessionRoute({
          ...params,
          channel: "forum",
          peer,
          chatType: peer.kind,
          from: "forum:peer",
          to: "peer",
          threadId: params.threadId ?? undefined,
        });
        return options.differentBase && !params.resolvedTarget
          ? { ...route, baseSessionKey: `${route.baseSessionKey}:other-scope` }
          : route;
      },
    },
  });
  plugin.config.defaultAccountId = () => options.defaultAccount ?? "default";
  setActivePluginRegistry(createTargetsTestRegistry([plugin]));
  const cfg = {
    channels: { forum: { enabled: true } },
    ...(options.bindingAccount
      ? {
          bindings: [
            {
              type: "route" as const,
              agentId: "main",
              match: { channel: "forum", accountId: options.bindingAccount },
            },
          ],
        }
      : {}),
  };
  expect(
    resolveChannelDefaultAccountIdForDelivery({
      cfg: { channels: { forum: { enabled: true } } },
      channel: "forum",
      agentId: "main",
    }),
  ).toBe(
    options.defaultAccount && options.defaultAccount !== "default"
      ? options.defaultAccount
      : undefined,
  );
  return (accountId: string | undefined, explicitTo: boolean, threadId?: string) =>
    resolveDeliveryTarget(
      cfg,
      "main",
      { channel: "forum", accountId, to: explicitTo ? "peer" : undefined, threadId },
      {
        sessionContext: {
          mainSessionKey: "agent:main:main",
          rawSessionKey: "agent:main:source",
          threadSessionKey: "agent:main:source",
          usedSharedMainFallback: false,
          main: options.main ?? {
            sessionId: "source",
            updatedAt: 1,
            delivery: normalizeSessionDeliveryState({
              context: {
                channel: "forum",
                to: "peer",
                accountId: options.rememberedAccount,
                threadId: "remembered",
              },
            }),
          },
        },
      },
    );
}

const accounts = [
  ["default", undefined, undefined, true],
  ["ops-team", undefined, "OPS-TEAM", true],
  ["ops-team", "OPS / TEAM", "ops-team", true],
  ["ops_team", "Ops_Team", "OPS_TEAM", true],
  ["ops-team", "secondary", undefined, true],
  ["ops-team", undefined, "secondary", false],
  ["ops-team", "ops-team", "secondary", false],
  ["ops-team", "default", "ops-team", false],
] as const;

it.each(
  accounts.flatMap(([defaultAccount, rememberedAccount, deliveryAccount, sameAccount]) =>
    [true, false].map((explicitTo) => ({
      defaultAccount,
      rememberedAccount,
      deliveryAccount,
      sameAccount,
      explicitTo,
    })),
  ),
)(
  "scopes remembered threads to effective accounts: $defaultAccount/$rememberedAccount/$deliveryAccount explicit=$explicitTo",
  async ({ defaultAccount, rememberedAccount, deliveryAccount, sameAccount, explicitTo }) => {
    const resolve = fixture({ defaultAccount, rememberedAccount });
    const result = await resolve(deliveryAccount, explicitTo);
    expect(result).toMatchObject({ ok: true, threadId: sameAccount ? "remembered" : undefined });
  },
);

it.each([
  ["group", "channel", "peer", false, false],
  ["channel", "group", "peer", false, false],
  ["group", "group", "peer", false, true],
  ["channel", "channel", "peer", false, true],
  ["direct", "direct", "peer", false, true],
  ["direct", "group", "peer", false, false],
  ["channel", "direct", "peer", false, false],
  ["group", "channel", "other", false, false],
  ["group", "group", "peer", true, false],
] as const)(
  "compares %s to %s without merging another peer or namespace",
  async (kind, lastKind, lastId, differentBase, keep) => {
    const resolve = fixture({
      currentPeer: { kind, id: "peer" },
      lastPeer: { kind: lastKind, id: lastId },
      differentBase,
    });
    expect(await resolve("default", true)).toMatchObject({
      ok: true,
      threadId: keep ? "remembered" : undefined,
    });
  },
);

it.each([true, false])(
  "preserves an explicit thread across accounts, explicit target=%s",
  async (explicitTo) => {
    const resolve = fixture({ rememberedAccount: "other" });
    expect(await resolve("default", explicitTo, "explicit")).toMatchObject({
      ok: true,
      threadId: "explicit",
    });
  },
);

it.each(["ops-team", "default"])(
  "checks an account-less stored thread with channel default %s and a non-default binding",
  async (defaultAccount) => {
    await withOpenClawTestState({ label: "cron-bound-account-upgrade" }, async () => {
      const options: Parameters<typeof fixture>[0] = { defaultAccount, bindingAccount: "ops-team" };
      const resolve = fixture(options);
      const sessionKey = "agent:main:source";
      const storePath = resolveDefaultSessionStorePath("main");
      const errors: unknown[] = [];
      await recordInboundSession({
        storePath,
        sessionKey,
        createIfMissing: true,
        ctx: {
          Provider: "forum",
          Surface: "forum",
          From: "forum:group:peer",
          To: "peer",
          ChatType: "group",
          MessageThreadId: "remembered",
        },
        updateLastRoute: { sessionKey, channel: "forum", to: "peer", threadId: "remembered" },
        onRecordError: (error) => {
          errors.push(error);
        },
      });
      expect(errors).toEqual([]);
      const read = await readSessionEntriesFromStoreInWorker({
        agentId: "main",
        storePath,
        sessionKeys: [sessionKey],
      });
      options.main = read.entries[0]?.entry;
      expect(options.main?.delivery).toMatchObject({
        kind: "external",
        context: { channel: "forum", to: "peer", threadId: "remembered" },
      });
      expect(
        options.main?.delivery?.kind === "external"
          ? options.main.delivery.context.accountId
          : undefined,
      ).toBeUndefined();
      for (const explicitTo of [true, false]) {
        expect(await resolve(undefined, explicitTo)).toMatchObject({
          ok: true,
          accountId: "ops-team",
          threadId: defaultAccount === "ops-team" ? "remembered" : undefined,
        });
      }
    });
  },
);
