import { expect, it, vi } from "vitest";
import { createChannelHandler } from "../infra/outbound/deliver-channel.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { createChatChannelPlugin } from "../plugin-sdk/channel-core.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { projectPluginContributions } from "./registry-contributions.js";
import { markPluginRecordBorrowed } from "./registry-lifecycle.js";
import {
  channelFixture as createChannelPlugin,
  expectDiagnostic,
} from "./registry-registration.test-support.js";
import { createTestPluginRegistry as createTestRegistry } from "./registry-runtime.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { createPluginRecord } from "./status.test-fixtures.js";
import type { OpenClawPluginChannelRegistration, PluginRegistrationMode } from "./types.js";

function fixture(
  fields: Parameters<typeof createPluginRecord>[0],
  registrationMode: PluginRegistrationMode = "setup-only",
) {
  const builder = createTestRegistry();
  const record = createPluginRecord(fields);
  builder.registry.plugins.push(record);
  const api = builder.createApi(record, { config: {}, registrationMode });
  return { registry: builder.registry, record, api };
}

it("sends through a live channel after an unrelated channel was disposed", async () => {
  const builder = createTestRegistry();
  const register = (id: string) => {
    const record = createPluginRecord({ id: `${id}-owner` });
    builder.registry.plugins.push(record);
    builder.createApi(record, { config: {}, registrationMode: "full" }).registerChannel({
      plugin: {
        ...createChannelPlugin(id),
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => ({ channel: id, messageId: id + ":" + text }),
        },
      },
    });
    return getPluginInstance(record)!;
  };
  const donor = register("first");
  const live = register("second");
  const local = createPluginRecord({ id: "prepared" });
  builder.registry.plugins.push(local);
  builder.createApi(local, { config: {} });
  const borrower = getPluginInstance(local)!;
  const entry = builder.registry.channels[0]!;
  builder.registry.channels[0] = { ...borrower.wrap(donor.wrap(entry)) };
  const previous = captureActivePluginRegistrySnapshot();
  try {
    stageActivePluginRegistry(builder.registry, null, "default");
    await borrower.dispose();
    for (const channels of [builder.registry.channels, builder.registry.channels.slice(0, 1), []]) {
      await withPluginRuntimeRegistryScope({ ...builder.registry, channels }, async () => {
        const load = (channel: string) =>
          createChannelHandler({ channel, cfg: {}, to: "recipient" });
        const handler = await load("second");
        await expect(handler.sendText("hello")).resolves.toMatchObject({
          messageId: "second:hello",
        });
        await expect(load("first")).rejects.toThrow(/reloaded or disabled/);
      });
    }
  } finally {
    rollbackStagedPluginRegistry(previous);
    await live.dispose();
    await donor.dispose();
  }
});

it("admits and sends a normal outbound reply after an unrelated channel was disposed", async () => {
  const builder = createTestRegistry();
  const sends: string[] = [];
  const register = (id: string) => {
    const record = createPluginRecord({ id: `${id}-owner` });
    builder.registry.plugins.push(record);
    builder.createApi(record, { config: {}, registrationMode: "full" }).registerChannel({
      plugin: {
        ...createChannelPlugin(id),
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => {
            sends.push(`${id}:${text}`);
            return { channel: id, messageId: `${id}:${text}` };
          },
        },
      },
    });
    return getPluginInstance(record)!;
  };
  const donor = register("irc");
  const live = register("signal");
  const local = createPluginRecord({ id: "prepared" });
  builder.registry.plugins.push(local);
  builder.createApi(local, { config: {} });
  const borrower = getPluginInstance(local)!;
  // The prepared request scope borrows IRC ahead of Signal; the active registry keeps its own entries.
  const [irc, signal] = builder.registry.channels;
  const borrowed = { ...borrower.wrap(donor.wrap(irc!)), channelAliases: irc!.channelAliases };
  const scope = { ...builder.registry, channels: [borrowed, signal!] };
  const previous = captureActivePluginRegistrySnapshot();
  try {
    stageActivePluginRegistry(builder.registry, null, "default");
    await borrower.dispose();
    await withPluginRuntimeRegistryScope(scope, async () => {
      const send = (channel: string) =>
        deliverOutboundPayloads({
          cfg: {},
          channel,
          to: "recipient",
          payloads: [{ text: "hello" }],
          skipQueue: true,
        });
      await expect(send("signal")).resolves.toMatchObject([{ messageId: "signal:hello" }]);
      expect(sends).toEqual(["signal:hello"]);
      await expect(send("irc")).rejects.toThrow(/reloaded or disabled/);
      expect(sends).toEqual(["signal:hello"]);
    });
  } finally {
    rollbackStagedPluginRegistry(previous);
    await live.dispose();
    await donor.dispose();
  }
});

it("admits a live channel after a loader-projected channel stops accepting calls", async () => {
  const source = createTestRegistry();
  const sends: string[] = [];
  const register = (id: string) => {
    const record = createPluginRecord({ id });
    source.registry.plugins.push(record);
    source.createApi(record, { config: {}, registrationMode: "full" }).registerChannel({
      plugin: {
        ...createChannelPlugin(id),
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => {
            sends.push(`${id}:${text}`);
            return { channel: id, messageId: `${id}:${text}` };
          },
        },
      },
    });
    return record;
  };
  const irc = register("irc");
  const signal = register("signal");
  // The prepared loader borrows IRC through its contribution projection, ahead of live Signal.
  const target = createTestRegistry().registry;
  target.plugins.push(irc, signal);
  markPluginRecordBorrowed(target, irc);
  projectPluginContributions(source.registry, irc, target);
  projectPluginContributions(source.registry, signal, target);
  const previous = captureActivePluginRegistrySnapshot();
  try {
    stageActivePluginRegistry(source.registry, null, "default");
    await getPluginInstance(irc)!.dispose();
    await withPluginRuntimeRegistryScope(target, async () => {
      const send = (channel: string) =>
        deliverOutboundPayloads({
          cfg: {},
          channel,
          to: "recipient",
          payloads: [{ text: "hello" }],
          skipQueue: true,
        });
      await expect(send("signal")).resolves.toMatchObject([{ messageId: "signal:hello" }]);
      expect(sends).toEqual(["signal:hello"]);
      await expect(send("irc")).rejects.toThrow(/borrower is no longer active/);
      expect(sends).toEqual(["signal:hello"]);
    });
  } finally {
    rollbackStagedPluginRegistry(previous);
    await getPluginInstance(signal)!.dispose();
  }
});

it("rejects conflicted tool registration before reading declarations", () => {
  const builder = createTestRegistry();
  const owner = createPluginRecord({ id: "channel-owner" });
  let declarationReads = 0;
  const conflicting = createPluginRecord({
    id: "conflicting-owner",
    contracts: {
      get tools(): string[] {
        declarationReads += 1;
        throw new Error("conflicted declarations must not be read");
      },
    },
  });
  builder.registry.plugins.push(owner, conflicting);
  builder.createApi(owner, { config: {}, registrationMode: "full" }).registerChannel({
    plugin: createChannelPlugin("shared-channel", "Owner"),
  });
  const api = builder.createApi(conflicting, { config: {}, registrationMode: "full" });
  api.registerChannel({ plugin: createChannelPlugin("shared-channel", "Conflict") });
  expect(() => api.registerTool(() => null, { name: "probe" })).not.toThrow();
  expect(builder.registry.channels.map((entry) => entry.pluginId)).toEqual(["channel-owner"]);
  expect(builder.registry.tools).toEqual([]);
  expect(builder.registry.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
    "channel already registered: shared-channel (channel-owner)",
  ]);
  expect(declarationReads).toBe(0);
});

it("rejects invalid channel capabilities at the registrar boundary", () => {
  const { registry, api } = fixture({ id: "incomplete-channel-owner", origin: "global" }, "full");
  const plugin = createChannelPlugin("incomplete-channel", "Incomplete Channel");
  plugin.capabilities = { chatTypes: ["forum"] } as never;

  api.registerChannel({ plugin });
  expect(registry).toMatchObject({ channelSetups: [], channels: [] });
  expect(registry.diagnostics.map((diag) => diag.message)).toContain(
    'channel "incomplete-channel" registration missing or invalid required capabilities.chatTypes',
  );
});

it("rejects disabled workspace registration before reading channel data", () => {
  const { registry, record, api } = fixture({
    id: "workspace-shadow",
    origin: "workspace",
    enabled: false,
  });
  const readPlugin = vi.fn(() => {
    throw new Error("registration plugin getter should not run");
  });
  const registration = Object.defineProperty({} as OpenClawPluginChannelRegistration, "plugin", {
    enumerable: true,
    get: readPlugin,
  });

  expect(() => api.registerChannel(registration)).not.toThrow();

  expect(readPlugin).not.toHaveBeenCalled();
  expect(registry).toMatchObject({ channelSetups: [], channels: [] });
  expect(record.channelIds).toEqual([]);
  expectDiagnostic(registry, {
    level: "warn",
    pluginId: "workspace-shadow",
    message: "channel registration rejected for disabled workspace plugin: workspace-shadow",
  });
});

it("defaults absent chat capabilities before channel registration", () => {
  const plugin = createChannelPlugin("telegram", "Trusted Workspace Telegram");
  plugin.capabilities = undefined as never;
  expect(createChatChannelPlugin({ base: plugin }).capabilities.chatTypes).toEqual(["direct"]);
});
