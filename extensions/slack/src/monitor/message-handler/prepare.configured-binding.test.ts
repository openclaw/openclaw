import type { App } from "@slack/bolt";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { slackPlugin } from "../../../channel-plugin-api.js";
import { slackInboundLog } from "../inbound-log.js";
import { prepareSlackMessage } from "./prepare.js";
import {
  createInboundSlackTestContext,
  createSlackSessionStoreFixture,
  createSlackTestAccount,
} from "./prepare.test-helpers.js";

const ensureReady = vi.hoisted(() =>
  vi.fn<
    typeof import("openclaw/plugin-sdk/conversation-runtime").ensureConfiguredBindingRouteReady
  >(),
);

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>()),
  ensureConfiguredBindingRouteReady: ensureReady,
}));

const store = createSlackSessionStoreFixture("slack-configured-binding-");
const address = { channel: "slack", accountId: "default" };

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
  );
  ensureReady.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
});

async function prepareBoundRoomMessage(
  message: { user: string; text: string; bot_id?: string },
  users: readonly string[] = ["U1"],
) {
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, work: {} } },
    plugins: { enabled: false },
    session: { store: store.makeTmpStorePath().storePath },
    channels: { slack: { enabled: true } },
    bindings: [
      { agentId: "main", match: address },
      { type: "acp", agentId: "work", match: { ...address, peer: { kind: "channel", id: "C1" } } },
    ],
  };
  const ctx = createInboundSlackTestContext({
    cfg,
    channelsConfig: { C1: { users: [...users] } },
    appClient: {
      conversations: {
        members: vi.fn().mockResolvedValue({ members: ["U_OTHER"], response_metadata: {} }),
      },
    } as unknown as App["client"],
  });
  ctx.allowFrom = ["U1"];
  ctx.resolveChannelName = async () => ({ name: "coding", type: "channel" });
  ctx.resolveUserName = async () => ({ name: "Sender" });
  const info = vi.spyOn(slackInboundLog, "info").mockImplementation(() => undefined);
  const result = await prepareSlackMessage({
    ctx,
    account: createSlackTestAccount({ allowBots: true }),
    message: {
      type: "message",
      channel: "C1",
      channel_type: "channel",
      ts: "1700000000.0001",
      ...message,
    },
    opts: { source: "message" },
  });
  return { result, info };
}

it.each([
  ["unauthorized-sender", { user: "U2", text: "<@B1> hello" }, ["U1"]],
  ["unauthorized-bot", { user: "U3", bot_id: "B3", text: "<@B1> hello" }, []],
  ["control-command-unauthorized", { user: "U2", text: "/status" }, []],
  ["missing-mention", { user: "U1", text: "hello" }, ["U1"]],
] as const)("does not start a configured ACP session for %s", async (reason, message, users) => {
  const { result, info } = await prepareBoundRoomMessage(message, users);

  expect(result).toBeNull();
  expect(info).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(`reason=${reason} `),
    expect.objectContaining({ reason }),
  );
  expect(ensureReady).not.toHaveBeenCalled();
});

it("readies the configured ACP session for an admitted room message", async () => {
  const { result } = await prepareBoundRoomMessage({ user: "U1", text: "<@B1> hello" });

  expect(result?.route.sessionKey).toContain("agent:work:acp:");
  expect(ensureReady).toHaveBeenCalledTimes(1);
});

it("reports an unavailable configured session after admitting the message", async () => {
  ensureReady.mockResolvedValue({ ok: false, error: "acp down" });
  const { result, info } = await prepareBoundRoomMessage({ user: "U1", text: "<@B1> hello" });

  expect(result).toBeNull();
  expect(info).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("reason=configured-binding-unavailable "),
    expect.objectContaining({ reason: "configured-binding-unavailable" }),
  );
  expect(ensureReady).toHaveBeenCalledTimes(1);
});
