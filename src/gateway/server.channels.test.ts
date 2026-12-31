import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createPairingPrefixStripper } from "../channels/plugins/pairing-adapters.js";
import type { ChannelAccountSnapshot, ChannelPlugin } from "../channels/plugins/types.public.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { setRegistry } from "./server.agent.gateway-server-agent.mocks.js";
import { createRegistry } from "./server.e2e-registry-helpers.js";
import {
  connectOk,
  connectWebchatClient,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const createStubChannelPlugin = (params: {
  id: ChannelPlugin["id"];
  label: string;
  inspection?: Record<string, unknown>;
  pairing?: ChannelPlugin["pairing"];
  config?: Partial<ChannelPlugin["config"]>;
}): ChannelPlugin => ({
  ...createChannelTestPluginBase({
    id: params.id,
    label: params.label,
    config: {
      inspectAccount: (_cfg, accountId) => ({
        accountId,
        enabled: true,
        configured: false,
        ...params.inspection,
      }),
      isConfigured: async () => false,
      ...params.config,
    },
  }),
  pairing: params.pairing,
  status: {
    defaultRuntime: { accountId: "default", lastProbeAt: null },
  },
  gateway: { logoutAccount: async () => ({ cleared: false, envToken: false }) },
});

const defaultRegistry = createRegistry(
  [
    { id: "whatsapp", label: "WhatsApp" },
    { id: "telegram", label: "Telegram", inspection: { tokenSource: "none" } },
    { id: "signal", label: "Signal" },
  ].map((params) => ({
    pluginId: params.id,
    source: "test",
    plugin: createStubChannelPlugin(params),
  })),
);

let port: number;
let server: Awaited<ReturnType<typeof startServerWithClient>>["server"];
let ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"];

beforeAll(async () => {
  setRegistry(defaultRegistry);
  const started = await startServerWithClient();
  port = started.port;
  server = started.server;
  ws = started.ws;
  await connectOk(ws);
});

afterAll(async () => {
  ws.close();
  await server.close();
});

test("channels.status returns snapshot without probe", async () => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
  setRegistry(defaultRegistry);
  const res = await rpcReq<{
    channels?: Record<string, ChannelAccountSnapshot>;
  }>(ws, "channels.status", { probe: false, timeoutMs: 2000 });
  expect(res.ok).toBe(true);
  expect(res.payload?.channels?.whatsapp?.configured).toBe(false);
  expect(res.payload?.channels?.telegram?.tokenSource).toBe("none");
  for (const channel of ["telegram", "signal"]) {
    const snapshot = res.payload?.channels?.[channel];
    expect([snapshot?.configured, snapshot?.probe, snapshot?.lastProbeAt]).toEqual([
      false,
      undefined,
      null,
    ]);
  }
});

test("channels.status reports the inspected DM allowlist without probe to admins only", async () => {
  const resolveAllowFrom = vi.fn(() => ["operational"]);
  setRegistry(
    createRegistry(
      [
        createStubChannelPlugin({
          id: "whatsapp",
          label: "WhatsApp",
          inspection: { config: { allowFrom: ["+15550100042", 42] } },
          config: { resolveAllowFrom },
        }),
        createStubChannelPlugin({
          id: "telegram",
          label: "Telegram",
          inspection: { config: { allowFrom: ["tg:4242", "4242"] } },
          pairing: {
            idLabel: "telegramUserId",
            normalizeAllowEntry: createPairingPrefixStripper(/^(telegram|tg):/i),
          },
          config: { resolveAllowFrom },
        }),
      ].map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
    ),
  );
  const reader = await connectWebchatClient({ port, scopes: ["operator.read"] });
  const readAllowFrom = async (client: typeof ws) => {
    const res = await rpcReq<{
      channels?: Record<string, ChannelAccountSnapshot>;
      channelAccounts?: Record<string, ChannelAccountSnapshot[]>;
    }>(client, "channels.status", {});
    expect(res.ok).toBe(true);
    return ["whatsapp", "telegram"].map((channel) => [
      res.payload?.channelAccounts?.[channel]?.[0]?.allowFrom,
      res.payload?.channels?.[channel]?.allowFrom,
    ]);
  };
  const configured = ["+15550100042", "42"];
  try {
    expect(await readAllowFrom(ws)).toEqual([
      [configured, configured],
      [
        ["4242", "4242"],
        ["4242", "4242"],
      ],
    ]);
    expect(await readAllowFrom(reader)).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
    expect(resolveAllowFrom).not.toHaveBeenCalled();
  } finally {
    reader.close();
    setRegistry(defaultRegistry);
  }
});

test("channels.logout reports no session when missing", async () => {
  setRegistry(defaultRegistry);
  const res = await rpcReq<{ cleared?: boolean; channel?: string }>(ws, "channels.logout", {
    channel: "whatsapp",
  });
  expect(res).toMatchObject({ ok: true, payload: { channel: "whatsapp", cleared: false } });
});
