import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { buildConversationIdentity } from "../config/sessions/conversation-identity.js";
import {
  listConversations,
  readConversation,
  registerConversationAddresses,
  prepareConversationRegistryScope,
} from "../config/sessions/conversation-registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as channelResolution from "../infra/outbound/channel-resolution.js";
import {
  bindOutboundSessionEntry,
  resolveOutboundSessionRoute,
} from "../infra/outbound/outbound-session.js";
import {
  registerSessionBindingAdapter,
  testing as sessionBindingTesting,
} from "../infra/outbound/session-binding-service.js";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugin-sdk/plugin-test-runtime.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { runGatewayConversationList } from "./conversation-list.js";

const LIVE_ACCOUNT_ID = "default";
type ChannelFixture = readonly [channel: string, peerId: string];
const CHANNELS: ChannelFixture[] = [
  ["matrix", "!room:example.org"],
  ["telegram", "-1001234567890"],
  ["slack", "C01234567"],
];
const discordPeer = "123456789012345678";

let plugins: ChannelPlugin[];
const unboundAdapter = { listBySession: () => [], resolveByConversation: () => null };
beforeAll(async () => {
  plugins = await Promise.all(
    [...CHANNELS.map(([channel]) => channel), "discord"].map(async (channel) => {
      const facade = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
        pluginId: channel,
        artifactBasename: "api.js",
      });
      return expectDefined(facade[`${channel}Plugin`], `${channel} channel plugin`);
    }),
  );
});

beforeEach(() => {
  vi.spyOn(channelResolution, "resolveOutboundChannelPlugin").mockReturnValue(undefined);
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(
    createTestRegistry(plugins.map((plugin) => ({ pluginId: plugin.id, source: "test", plugin }))),
  );
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
  for (const { id: channel } of plugins) {
    registerSessionBindingAdapter({ channel, accountId: LIVE_ACCOUNT_ID, ...unboundAdapter });
  }
});

const tempDirs = useSessionStoreTempDirs(afterEach, "channel-conversation-list-");
afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
  vi.unstubAllEnvs();
});

async function createConversationStore(channels: ChannelFixture[]) {
  const stateDir = tempDirs.make();
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const storePath = path.join(stateDir, "main.sqlite");
  openOpenClawAgentDatabase({ agentId: "main", path: storePath });
  const config: OpenClawConfig = {
    agents: { entries: { main: {} } },
    channels: Object.fromEntries(
      channels.map(([channel]) => [channel, { accounts: { [LIVE_ACCOUNT_ID]: {} } }]),
    ),
    session: { store: storePath },
  };
  return { config, scope: await prepareConversationRegistryScope({ config, agentId: "main" }) };
}

it.each([false, true])("preserves retired history (Discord search: %s)", async (search) => {
  const channels: ChannelFixture[] = search ? [["discord", discordPeer]] : CHANNELS;
  const { config, scope } = await createConversationStore(channels);
  const retired = search ? ["retired-one", "retired-two"] : ["retired"];
  const identities = channels.flatMap(([channel, peerId]) =>
    [...retired, ...(channel === "slack" ? [] : [LIVE_ACCOUNT_ID])].map((accountId) =>
      expectDefined(
        buildConversationIdentity({
          kind: "channel",
          channel,
          peerId,
          nativeChannelId: channel === "telegram" ? undefined : peerId,
          deliveryTarget: channel === "discord" ? `channel:${peerId}` : peerId,
          accountId,
        }),
        `synthetic ${channel} identity`,
      ),
    ),
  );
  await registerConversationAddresses(scope, identities);
  const before = await listConversations(scope);
  expect(before).toHaveLength(search ? 3 : identities.length);
  const { conversations } = await runGatewayConversationList({
    config,
    agentId: "main",
    limit: 10,
    ...(search ? { channel: "discord", query: discordPeer } : {}),
  });
  expect(conversations.map(({ channel, accountId }) => ({ channel, accountId }))).toEqual(
    channels
      .filter(([channel]) => channel !== "slack")
      .map(([channel]) => ({ channel, accountId: LIVE_ACCOUNT_ID })),
  );
  if (search) {
    expect(conversations).toEqual([
      expect.objectContaining({
        conversationRef: expectDefined(identities[2], "active account identity").conversationRef,
        accountId: LIVE_ACCOUNT_ID,
        target: `channel:${discordPeer}`,
      }),
    ]);
  }
  expect(await listConversations(scope)).toEqual(before);
});

it("lists bound and discovered workspace-qualified Slack channels with their native channel ID", async () => {
  const channelId = "C00000001";
  const boundTarget = `team:T00000001:channel:${channelId}`;
  const directoryTarget = `team:T00000002:channel:${channelId}`;
  const threadId = "1712345678.123456";
  const { config, scope } = await createConversationStore([["slack", channelId]]);
  config.channels = { slack: { botToken: "xoxb-fixture", appToken: "xapp-fixture" } };
  const slack = expectDefined(
    plugins.find(({ id }) => id === "slack"),
    "Slack plugin",
  );
  const plugin: ChannelPlugin = {
    ...slack,
    directory: {
      listGroups: async () => [{ kind: "group", id: directoryTarget, name: "Other workspace" }],
    },
  };
  vi.mocked(channelResolution.resolveOutboundChannelPlugin).mockReturnValue(plugin);

  const route = expectDefined(
    await resolveOutboundSessionRoute({
      cfg: config,
      channel: "slack",
      agentId: "main",
      accountId: LIVE_ACCOUNT_ID,
      target: boundTarget,
      threadId,
    }),
    "Slack outbound route",
  );
  expect(route).toMatchObject({ peer: { id: boundTarget }, to: boundTarget, threadId });
  await bindOutboundSessionEntry({
    cfg: config,
    channel: "slack",
    accountId: LIVE_ACCOUNT_ID,
    route,
  });

  const saved = await runGatewayConversationList({ config, agentId: "main", limit: 10 });
  expect(saved.conversations).toMatchObject([{ target: boundTarget, threadId }]);
  const bound = expectDefined(saved.conversations[0], "bound Slack conversation");
  expect(await readConversation(scope, bound.conversationRef)).toMatchObject({
    nativeChannelId: channelId,
  });

  const discovered = await runGatewayConversationList({
    config,
    agentId: "main",
    channel: "slack",
    limit: 10,
  });
  const directory = expectDefined(
    discovered.conversations.find(({ target }) => target === directoryTarget),
    "discovered Slack conversation",
  );
  expect(await readConversation(scope, directory.conversationRef)).toMatchObject({
    nativeChannelId: channelId,
    target: directoryTarget,
  });
});
