import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  ComponentType,
  type APIContainerComponent,
  type APIButtonComponentWithCustomId,
} from "discord-api-types/v10";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { discordSetupPlugin } from "../channel.setup.js";
import { discordComponentRegistryState } from "../components-registry-state.js";
import { resolveDiscordComponentEntryWithPersistence } from "../components-registry.js";
import { clearDiscordComponentEntriesForTest } from "../components-registry.test-support.js";
import { parseDiscordComponentCustomId } from "../components.js";
import type { MessagePayload } from "../internal/discord.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import {
  deliverDiscordInteractionReply,
  hasRenderableReplyPayload,
  resolveDiscordInteractionReplyOptions,
  settleDiscordInteractionWithoutVisibleReply,
} from "./native-command-reply.js";

const loadWebMediaMock = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/web-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/web-media")>()),
  loadWebMedia: loadWebMediaMock,
}));

function createInteraction() {
  return {
    rawData: {},
    reply: vi.fn<(payload: MessagePayload) => Promise<unknown>>().mockResolvedValue({ ok: true }),
    followUp: vi
      .fn<(payload: MessagePayload) => Promise<unknown>>()
      .mockResolvedValue({ ok: true }),
  };
}

const componentRoute = {
  accountId: "work",
  agentId: "assistant",
  sessionKey: "agent:assistant:discord:direct:owner",
};

function deliver(
  params: Omit<
    Parameters<typeof deliverDiscordInteractionReply>[0],
    "cfg" | "textLimit" | "chunkMode"
  >,
) {
  return deliverDiscordInteractionReply({
    cfg: {},
    textLimit: 2000,
    chunkMode: "length",
    ...params,
  });
}

function presentation(buttons: [label: string, command: string][], text?: string) {
  return {
    blocks: [
      ...(text ? [{ type: "text" as const, text }] : []),
      {
        type: "buttons" as const,
        buttons: buttons.map(([label, command]) => ({
          label,
          action: { type: "command" as const, command },
        })),
      },
    ],
  };
}

async function expectUnregistered(ids: string[]) {
  for (const id of ids) {
    expect(await resolveDiscordComponentEntryWithPersistence({ id, consume: false })).toBeNull();
  }
}

beforeEach(() => {
  loadWebMediaMock.mockReset();
  clearDiscordComponentEntriesForTest();
});

afterEach(() => clearDiscordComponentEntriesForTest());

it.each([
  ["length", 2500, 2000],
  ["newline", 2500, 2000],
  ["length", 1800, 1800],
] as const)(
  "sends Discord command replies in %s mode with a configured limit of %i",
  async (chunkMode, textChunkLimit, expectedLimit) => {
    const interaction = createInteraction();
    const text = `${"a".repeat(2100)}!`;
    const discordConfig = { textChunkLimit, streaming: { chunkMode } };
    const options = resolveDiscordInteractionReplyOptions({
      cfg: { channels: { discord: discordConfig } },
      discordConfig,
      accountId: "default",
    });

    await deliverDiscordInteractionReply({
      ...options,
      interaction: interaction as never,
      payload: { text },
    });

    const chunks = interaction.followUp.mock.calls.map(([payload]) =>
      typeof payload === "string" ? payload : payload.content,
    );
    expect(chunks.map((chunk) => chunk?.length)).toEqual([expectedLimit, 2101 - expectedLimit]);
    expect(chunks.join("")).toBe(text);
  },
);

it("uses the declared upload cap and live overrides with retained interaction options", async () => {
  const snapshot = getRuntimeConfigSnapshot();
  clearRuntimeConfigSnapshot();
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordSetupPlugin }]),
  );
  onTestFinished(() => {
    resetPluginRuntimeStateForTest();
    clearRuntimeConfigSnapshot();
    if (snapshot) {
      setRuntimeConfigSnapshot(snapshot);
    }
  });
  loadWebMediaMock.mockResolvedValue({
    buffer: Buffer.from("report"),
    fileName: "report.pdf",
    contentType: "application/pdf",
  });
  const cfg = {};
  setRuntimeConfigSnapshot(cfg, {});
  const options = resolveDiscordInteractionReplyOptions({
    cfg,
    discordConfig: {},
    accountId: "work",
  });
  const send = () =>
    deliverDiscordInteractionReply({
      ...options,
      interaction: createInteraction() as never,
      payload: { mediaUrl: "https://example.com/report.pdf" },
    });
  await send();
  expect(loadWebMediaMock).toHaveBeenLastCalledWith(
    "https://example.com/report.pdf",
    expect.objectContaining({ maxBytes: 100 * 1024 * 1024 }),
  );
  setRuntimeConfigSnapshot(
    { channels: { discord: { mediaMaxMb: 32, accounts: { work: { mediaMaxMb: 16 } } } } },
    { channels: { discord: { mediaMaxMb: 32, accounts: { work: { mediaMaxMb: 16 } } } } },
  );
  await send();
  expect(loadWebMediaMock).toHaveBeenLastCalledWith(
    "https://example.com/report.pdf",
    expect.objectContaining({ maxBytes: 16 * 1024 * 1024 }),
  );
});

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "registers buttons after native acceptance (message ID=%s, expired=%s)",
  async (hasMessageId, expires) => {
    const interaction = createInteraction();
    const started = createDeferred<void>();
    const accepted = createDeferred<unknown>();
    const sender = interaction.followUp;
    sender.mockImplementation(() => {
      started.resolve();
      return accepted.promise;
    });
    const choices: [string, string][] = [
      ["All models", "/login choice token 0"],
      ["Keep restrictions", "/login choice token 1"],
    ];
    const delivery = deliver({
      interaction: interaction as never,
      payload: {
        text: "Choose model access: /login choice token 0 or /login choice token 1",
        presentationTextMode: "fallback",
        presentation: presentation(choices, "Credentials saved. Choose model access."),
      },
      componentRoute,
      responseEphemeral: true,
    });
    const outcome = delivery.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await started.promise;
    const message = sender.mock.calls[0]?.[0];
    assert(message && typeof message !== "string");
    expect(message).not.toHaveProperty("content");
    expect(message.ephemeral).toBe(true);
    const component = message.components?.[0];
    assert(component && "serialize" in component);
    const container = component.serialize() as APIContainerComponent;
    expect(container.type).toBe(ComponentType.Container);
    const buttons = container.components
      .flatMap((part) => (part.type === ComponentType.ActionRow ? part.components : []))
      .filter(
        (part): part is APIButtonComponentWithCustomId =>
          part.type === ComponentType.Button && "custom_id" in part,
      );
    expect(buttons.map((button) => button.label)).toEqual(choices.map(([label]) => label));
    const ids = buttons.map((button) => {
      const parsed = parseDiscordComponentCustomId(button.custom_id);
      assert(parsed);
      return parsed.componentId;
    });
    await expectUnregistered(ids);
    if (expires) {
      accepted.reject({ discordCode: 10062 });
    } else {
      accepted.resolve(hasMessageId ? { id: "native-message" } : undefined);
    }
    const result = await outcome;
    if (expires) {
      expect(result).toEqual({ error: expect.any(PlatformMessageNotDispatchedError) });
      await expectUnregistered(ids);
      return;
    }
    expect(result).toEqual({ value: true });
    const entries = await Promise.all(
      ids.map((id) => resolveDiscordComponentEntryWithPersistence({ id, consume: false })),
    );
    expect(entries.map((entry) => [entry?.label, entry?.callbackData])).toEqual(choices);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        ...componentRoute,
        callbackDataKind: "command",
        messageId: hasMessageId ? "native-message" : undefined,
      });
    }
  },
);

it.each([false, true])(
  "waits for native button persistence without changing delivery on failure=%s",
  async (fail) => {
    const started = createDeferred<void>();
    const registered = createDeferred<void>();
    discordComponentRegistryState.persistentComponentStore = {
      register: async () => {
        started.resolve();
        await registered.promise;
      },
      lookup: async () => undefined,
      consume: async () => undefined,
      delete: async () => false,
    };
    const interaction = createInteraction();
    let completed = false;
    const delivery = deliver({
      interaction: interaction as never,
      payload: { presentation: presentation([["Choose", "/help"]]) },
      componentRoute,
    }).then((value) => {
      completed = true;
      return value;
    });
    try {
      await started.promise;
      await setImmediate();
      expect(interaction.followUp).toHaveBeenCalledOnce();
      expect(completed).toBe(false);
      if (fail) {
        registered.reject(new Error("synthetic persistence unavailable"));
      } else {
        registered.resolve();
      }
      expect(await delivery).toBe(true);
      expect(discordComponentRegistryState.persistentRegistryDisabled).toBe(fail);
    } finally {
      registered.resolve();
      await delivery;
    }
  },
);

it("preserves native attachments and embeds, keeping text when one attachment fails", async () => {
  const interaction = createInteraction();
  const onDelivered = vi.fn(async () => {});
  const embeds = [{ title: "Status" }];
  loadWebMediaMock.mockRejectedValueOnce(new MediaFetchError("http_error", "HTTP 404"));
  loadWebMediaMock.mockResolvedValue({
    buffer: Buffer.from("image"),
    fileName: "status.png",
    contentType: "image/png",
  });

  await deliver({
    interaction: interaction as never,
    payload: {
      text: "x".repeat(2_100),
      presentationTextMode: "fallback",
      presentation: presentation([["Continue", "/status"]], "Status details"),
      mediaUrls: ["https://example.com/files/missing.png", "file:///tmp/status.png"],
      channelData: { discord: { embeds } },
    },
    onDelivered,
  });

  const receipt = `${"x".repeat(100)}\n⚠️ missing.png: Delivery failed. Try sending this file again.`;
  expect(interaction.followUp).toHaveBeenNthCalledWith(1, {
    content: "x".repeat(2_000),
    embeds,
    files: [{ name: "status.png", data: Buffer.from("image"), contentType: "image/png" }],
  });
  expect(interaction.followUp).toHaveBeenNthCalledWith(2, { content: receipt });
  expect(onDelivered).toHaveBeenCalledExactlyOnceWith(
    ["x".repeat(2_000), "Status", receipt].join("\n"),
  );
});

it("omits legacy content and embeds from native Components V2 replies", async () => {
  const interaction = createInteraction();
  const onDelivered = vi.fn(async () => {});
  const components = [
    {
      type: 17,
      components: [
        { type: 10, content: "Choose" },
        {
          type: 9,
          components: [{ type: 10, content: "Actions" }],
          accessory: { type: 2, style: 1, label: "Read", custom_id: "private-action-id" },
        },
      ],
    },
  ];

  await deliver({
    interaction: interaction as never,
    payload: {
      text: "legacy fallback",
      channelData: { discord: { components, embeds: [{ title: "legacy embed" }] } },
    },
    onDelivered,
  });

  expect(interaction.followUp).toHaveBeenCalledWith({ components });
  expect(interaction.reply).not.toHaveBeenCalled();
  expect(onDelivered).toHaveBeenCalledExactlyOnceWith("Choose\nActions\nRead");
});

it("sends singular WebP media after blank plural URLs across a real multipart request", async () => {
  const loopback = await createDiscordLoopbackRest();
  loadWebMediaMock.mockResolvedValue({
    buffer: Buffer.from("webp"),
    fileName: "sticker.webp",
    contentType: "image/webp",
    kind: "image",
  });
  const interaction = {
    rawData: {},
    reply: vi.fn(),
    followUp: vi.fn(async (data: unknown) =>
      loopback.rest.post("/webhooks/123/token", { body: data }),
    ),
  };

  try {
    const payload = { text: "sticker", mediaUrls: ["   "], mediaUrl: "file:///tmp/sticker.webp" };
    expect(hasRenderableReplyPayload(payload)).toBe(true);

    await deliver({ interaction: interaction as never, payload });

    expect(loadWebMediaMock.mock.calls).toEqual([["file:///tmp/sticker.webp", expect.anything()]]);
    const upload = loopback.requests.find((request) => request.method === "POST");
    expect(upload).toMatchObject({
      path: expect.stringContaining("/webhooks/123/token"),
      contentType: expect.stringMatching(/^multipart\/form-data; boundary=/),
    });
    expect(upload?.body).toContain('filename="sticker.webp"\r\nContent-Type: image/webp');
  } finally {
    await loopback.close();
  }
});
it.each([
  ["deferred", 1],
  ["deferred-update", 0],
] as const)("settles %s without deleting component messages", async (responseState, calls) => {
  const interaction = { responseState, deleteReply: vi.fn().mockResolvedValue(undefined) };
  await settleDiscordInteractionWithoutVisibleReply(interaction as never);
  expect(interaction.deleteReply).toHaveBeenCalledTimes(calls);
});
