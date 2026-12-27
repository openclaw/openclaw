import { assert, describe, expect, it, vi } from "vitest";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { renderPresentationForDelivery } from "../../channels/plugins/outbound/presentation-delivery.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  buildStatusMessageParts,
  statusModelRefs,
} from "../../status/status-message.test-support.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { normalizeEmptyPayloadForDelivery } from "./deliver-payload-normalize.js";
import { prepareOutboundPayloadBatch } from "./deliver-prepare.js";

const metadata = { precedingInputAnswer: true } as const;
const voice = { text: " \n ", mediaUrl: "https://example.test/voice.ogg", audioAsVoice: true };

describe("message_sending presentation", () => {
  const original: ReplyPayload = {
    text: "Status update",
    presentation: {
      title: "See https://tracker.example/issue/42",
      blocks: [
        { type: "text", text: "Details: https://tracker.example/issue/42" },
        {
          type: "buttons",
          buttons: [{ label: "Open", url: "https://tracker.example/issue/42" }],
        },
      ],
    },
  };
  const rewritten = (value: string) =>
    value.replaceAll("https://tracker.example/issue/42", "https://console.example/42");

  type HookHandler = Parameters<typeof addTestHook>[0]["handler"];
  type CardEvent = { presentation?: MessagePresentation };

  async function prepareEntry(
    to: string,
    handlers: HookHandler | HookHandler[],
    input: ReplyPayload = structuredClone(original),
  ) {
    const send = vi.fn(async () => {
      throw new Error("Preparation must not send to the transport");
    });
    const plugin = createOutboundTestPlugin({
      id: "presentation-test",
      outbound: { deliveryMode: "direct", sendText: send, sendMedia: send },
    });
    const registry = createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]);
    for (const handler of [handlers].flat()) {
      addTestHook({ registry, pluginId: plugin.id, hookName: "message_sending", handler });
    }
    const before = structuredClone(input);
    const batch = await withPluginRuntimeRegistryScope(registry, () =>
      prepareOutboundPayloadBatch(
        { cfg: {}, channel: plugin.id, to, payloads: [input] },
        { hookRunner: createHookRunner(registry) },
      ),
    );
    expect(input).toEqual(before);
    expect(send).not.toHaveBeenCalled();
    return batch.entries[0];
  }

  async function prepareFor(...args: Parameters<typeof prepareEntry>) {
    const entry = await prepareEntry(...args);
    assert(entry?.status === "accepted", "Expected one accepted payload");
    return entry;
  }

  it("lets a hook rewrite one recipient's presentation and leave another's untouched", async () => {
    const seen: unknown[] = [];
    const handler = (event: { to: string; presentation?: unknown }) => {
      seen.push(event.presentation);
      if (event.to !== "rewrite-me" || !event.presentation) {
        return undefined;
      }
      return {
        presentation: JSON.parse(rewritten(JSON.stringify(event.presentation))),
      };
    };
    const rewrittenEntry = await prepareFor("rewrite-me", handler as never);
    const untouchedEntry = await prepareFor("leave-me", handler as never);

    expect(seen).toEqual([original.presentation, original.presentation]);
    expect(rewrittenEntry.messageHookChanged).toBe(true);
    expect(rewrittenEntry.payload.text).toBe("Status update");
    expect(rewrittenEntry.payload.presentation).toEqual(
      JSON.parse(rewritten(JSON.stringify(original.presentation))),
    );
    expect(untouchedEntry.messageHookChanged).toBe(false);
    expect(untouchedEntry.payload.presentation).toEqual(original.presentation);
  });

  it("does not let an in-place mutation of the event leak into the payload", async () => {
    const entry = await prepareFor("anyone", ((event: { presentation?: { title?: string } }) => {
      if (event.presentation) {
        event.presentation.title = "mutated";
      }
      return undefined;
    }) as never);
    expect(entry.messageHookChanged).toBe(false);
    expect(entry.payload.presentation).toEqual(original.presentation);
  });

  it("gives each handler its own card and keeps an earlier handler's returned card", async () => {
    let seenBySecond: unknown;
    const entry = await prepareFor("anyone", [
      ((event: CardEvent) => {
        event.presentation!.title = "from the first handler";
        return { presentation: event.presentation };
      }) as never,
      ((event: CardEvent) => {
        seenBySecond = structuredClone(event.presentation);
        event.presentation!.title = "mutated by the second handler";
        event.presentation!.blocks.length = 0;
        return undefined;
      }) as never,
    ]);
    expect(seenBySecond).toEqual(original.presentation);
    expect(entry.payload.presentation).toEqual({
      ...original.presentation,
      title: "from the first handler",
    });
  });

  it("ignores changes a handler makes to its card after returning it", async () => {
    const returned: MessagePresentation = {
      title: "accepted",
      blocks: [{ type: "text", text: "accepted" }],
    };
    const entry = await prepareFor("anyone", [
      (() => ({ presentation: returned })) as never,
      (() => {
        returned.title = "changed later";
        returned.blocks.push({ type: "divider" });
        return undefined;
      }) as never,
    ]);
    expect(entry.payload.presentation).toEqual({
      title: "accepted",
      blocks: [{ type: "text", text: "accepted" }],
    });
  });

  it("removes the card and keeps the text when a hook returns an empty card", async () => {
    const card: MessagePresentation = {
      blocks: [
        { type: "buttons", buttons: [{ label: "Open", url: "https://tracker.example/issue/42" }] },
      ],
    };
    const entry = await prepareFor("anyone", (() => ({ presentation: { blocks: [] } })) as never, {
      text: "Status update",
      presentation: card,
    });
    expect(entry.messageHookChanged).toBe(true);
    expect(entry.payload).toEqual({ text: "Status update" });
  });

  it("keeps an earlier handler's empty card when a later handler returns no card", async () => {
    const entry = await prepareFor("anyone", [
      (() => ({ presentation: { blocks: [] } })) as never,
      (() => ({ content: "Rewritten" })) as never,
    ]);
    expect(entry.payload).toEqual({ text: "Rewritten" });
  });

  describe("with text that is only the card's fallback", () => {
    const fallback: ReplyPayload = {
      text: "Build failed\nhttps://tracker.example/issue/42",
      presentation: {
        title: "Build failed",
        titleUrl: "https://tracker.example/issue/42",
        blocks: [{ type: "text", text: "Step 3" }],
      },
      presentationTextMode: "fallback",
    };
    const replaceWith = (result: object) => (() => result) as never;
    // Renders like a channel with native cards and returns the text and card it would send.
    const renderNatively = async (payload: ReplyPayload) => {
      let card: MessagePresentation | undefined;
      const rendered = await renderPresentationForDelivery(
        {
          renderPresentation: (input, source) => {
            card = source;
            return input;
          },
        },
        payload,
      );
      return { text: rendered.text, card };
    };

    it("sends nothing when a hook removes the card", async () => {
      const entry = await prepareEntry(
        "anyone",
        replaceWith({ presentation: { blocks: [] } }),
        structuredClone(fallback),
      );
      expect(entry).toMatchObject({
        status: "suppressed",
        reason: "empty_after_message_sending_hook",
      });
    });

    it("still sends the media when a hook removes the card", async () => {
      const mediaUrl = "https://example.test/log.png";
      const entry = await prepareFor("anyone", replaceWith({ presentation: { blocks: [] } }), {
        ...structuredClone(fallback),
        mediaUrl,
      });
      expect(entry.payload.mediaUrl).toBe(mediaUrl);
      expect(entry.payload).not.toHaveProperty("presentation");
      expect(entry.payload).not.toHaveProperty("presentationTextMode");
      expect(JSON.stringify(entry)).not.toContain("tracker.example");
    });

    it("rebuilds the text from a replaced card", async () => {
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => ({
          presentation: JSON.parse(rewritten(JSON.stringify(event.presentation))),
        })) as never,
        structuredClone(fallback),
      );
      expect(entry.payload.presentationTextMode).toBe("fallback");
      expect(entry.payload.text).toContain("Build failed");
      expect(entry.payload.text).toContain("https://console.example/42");
      expect(entry.payload.text).toContain("Step 3");
      expect(JSON.stringify(entry)).not.toContain("tracker.example");
    });

    it("keeps the origin marker in the rebuilt text", async () => {
      const origin = { type: "context" as const, text: "From #general" };
      const input = structuredClone(fallback);
      input.presentation!.blocks.push(origin);
      const entry = await prepareFor(
        "anyone",
        replaceWith({ presentation: { title: "short", blocks: [] } }),
        setReplyPayloadMetadata(input, { crossContextOriginBlock: structuredClone(origin) }),
      );
      expect(entry.payload.presentation).toEqual({ title: "short", blocks: [origin] });
      expect(entry.payload.text).toContain("short");
      expect(entry.payload.text).toContain("From #general");
      expect(entry.payload.text).not.toContain("tracker.example");
    });

    it.each([
      ["removes the card", { blocks: [] }, undefined],
      ["replaces the card", { title: "short", blocks: [] }, { title: "short", blocks: [] }],
      ["returns the same card", fallback.presentation, fallback.presentation],
    ])("delivers the hook's own text when it also %s", async (_name, presentation, card) => {
      const entry = await prepareFor(
        "anyone",
        replaceWith({ content: "from the hook", presentation }),
        structuredClone(fallback),
      );
      expect(entry.payload.text).toBe("from the hook");
      expect(await renderNatively(entry.payload)).toEqual({ text: "from the hook", card });
    });

    it("delivers one handler's text next to another handler's card", async () => {
      const entry = await prepareFor(
        "anyone",
        [
          replaceWith({ content: "from the hook" }),
          replaceWith({ presentation: { title: "short", blocks: [] } }),
        ],
        structuredClone(fallback),
      );
      expect(await renderNatively(entry.payload)).toEqual({
        text: "from the hook",
        card: { title: "short", blocks: [] },
      });
    });

    it("keeps status details that the card leaves out when a hook renames the card", async () => {
      const { text, presentation } = buildStatusMessageParts({
        modelRefs: statusModelRefs({ provider: "openai", model: "gpt-test" }),
        config: { agents: { defaults: { userTimezone: "UTC" } } },
        agent: { model: "openai/gpt-test" },
        channelFeatureLine: "Rich messages: on",
      });
      const reference = text.split("\n").find((line) => line.startsWith("Reference UTC:"));
      assert(reference, "Expected a reference time in the status text");
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => ({
          presentation: { ...event.presentation, title: "Renamed status" },
        })) as never,
        { text, presentation, presentationTextMode: "fallback" },
      );
      const lines = entry.payload.text!.split("\n");
      expect(lines[0]).toBe("Renamed status");
      expect(lines).toContain(reference);
      expect(lines).toContain("Rich messages: on");
      expect(entry.payload.text).not.toContain(presentation.title);
      // Lines the card already covers are not repeated.
      expect(entry.payload.text!.match(/openai\/gpt-test/g)).toHaveLength(1);
      // A channel that can't show the card's table sends this text.
      expect(await renderNatively(entry.payload)).toEqual({ text: entry.payload.text });
    });

    it.each([
      ["keeps a line the card does not have", "Runner: ci-7", "Runner: ci-7"],
      [
        "cuts a replaced link out of a kept line",
        "Runner ci-7, see https://tracker.example/issue/42.",
        "Runner ci-7, see .",
      ],
      [
        "keeps a longer link the card does not have",
        "Log: https://tracker.example/issue/42/log",
        "Log: https://tracker.example/issue/42/log",
      ],
      ["drops a line that only repeats the card", "- **Step 3**", undefined],
    ])("%s", async (_name, line, kept) => {
      const input = structuredClone(fallback);
      input.text += `\n${line}`;
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => ({
          presentation: JSON.parse(rewritten(JSON.stringify(event.presentation))),
        })) as never,
        input,
      );
      expect(entry.payload.text).toBe(
        ["Build failed", "Step 3", "https://console.example/42", ...(kept ? [kept] : [])].join(
          "\n\n",
        ),
      );
    });

    it("does not repeat rebuilt text next to a native card", async () => {
      const entry = await prepareFor(
        "anyone",
        replaceWith({ presentation: { title: "short", blocks: [] } }),
        structuredClone(fallback),
      );
      expect(entry.payload.text).toBe("short");
      expect(await renderNatively(entry.payload)).toEqual({
        text: undefined,
        card: { title: "short", blocks: [] },
      });
    });

    it("keeps the payload when a hook returns the same text and card", async () => {
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent & { content: string }) => ({
          content: event.content,
          presentation: event.presentation,
        })) as never,
        structuredClone(fallback),
      );
      expect(entry.payload).toEqual(fallback);
    });

    it("keeps the text when a hook returns the same card", async () => {
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => ({ presentation: event.presentation })) as never,
        structuredClone(fallback),
      );
      expect(entry.payload).toEqual(fallback);
    });
  });

  describe("with a host origin marker", () => {
    const origin = { type: "context" as const, text: "From #general" };
    const mark = (presentation: MessagePresentation): ReplyPayload =>
      setReplyPayloadMetadata(
        { text: "Status update", presentation },
        { crossContextOriginBlock: structuredClone(origin) },
      );
    const [body, buttons] = original.presentation!.blocks;

    it("hides the marker from hooks and keeps it in place on a replaced card", async () => {
      const seen: unknown[] = [];
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => {
          seen.push(event.presentation);
          return { presentation: JSON.parse(rewritten(JSON.stringify(event.presentation))) };
        }) as never,
        mark({ blocks: [body!, origin, buttons!] }),
      );
      expect(seen).toEqual([{ blocks: [body, buttons] }]);
      expect(entry.payload.presentation).toEqual({
        blocks: [
          JSON.parse(rewritten(JSON.stringify(body))),
          origin,
          JSON.parse(rewritten(JSON.stringify(buttons))),
        ],
      });
    });

    it("keeps the marker when a hook returns a shorter card", async () => {
      const entry = await prepareFor(
        "anyone",
        (() => ({ presentation: { title: "short", blocks: [] } })) as never,
        mark({ blocks: [body!, origin, buttons!] }),
      );
      expect(entry.payload.presentation).toEqual({ title: "short", blocks: [origin] });
    });

    it("keeps the text and the marker when a hook returns an empty card", async () => {
      const entry = await prepareFor(
        "anyone",
        (() => ({ presentation: { blocks: [] } })) as never,
        mark({ blocks: [body!, origin, buttons!] }),
      );
      expect(entry.payload).toEqual({
        text: "Status update",
        presentation: { blocks: [origin] },
      });
    });

    it("sends nothing when a hook empties both the text and the card", async () => {
      const entry = await prepareEntry(
        "anyone",
        (() => ({ content: "", presentation: { blocks: [] } })) as never,
        mark({ blocks: [body!, origin, buttons!] }),
      );
      expect(entry).toMatchObject({
        status: "suppressed",
        reason: "empty_after_message_sending_hook",
      });
    });

    it("adds a marker that is not a block of its own to a replaced card", async () => {
      const seen: unknown[] = [];
      const card: MessagePresentation = { title: "From #general", blocks: [buttons!] };
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => {
          seen.push(event.presentation);
          return { presentation: { title: "short", blocks: [] } };
        }) as never,
        mark(card),
      );
      expect(seen).toEqual([card]);
      expect(entry.payload.presentation).toEqual({ title: "short", blocks: [origin] });
    });

    it("lets a hook remove a link from a message block that names the origin", async () => {
      const seen: unknown[] = [];
      const card: MessagePresentation = {
        title: "From #general",
        blocks: [{ type: "text", text: "#general: [ticket](https://tracker.example/issue/42)" }],
      };
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => {
          seen.push(event.presentation);
          return { presentation: { blocks: [{ type: "text", text: "ticket" }] } };
        }) as never,
        mark(card),
      );
      expect(seen).toEqual([card]);
      expect(entry.payload.presentation).toEqual({
        blocks: [origin, { type: "text", text: "ticket" }],
      });
    });

    it("does not offer a card that holds only the marker", async () => {
      const seen: unknown[] = [];
      const entry = await prepareFor(
        "anyone",
        ((event: CardEvent) => {
          seen.push(event.presentation);
          return { presentation: { title: "injected", blocks: [] } };
        }) as never,
        mark({ blocks: [origin] }),
      );
      expect(seen).toEqual([undefined]);
      expect(entry.messageHookChanged).toBe(false);
      expect(entry.payload.presentation).toEqual({ blocks: [origin] });
    });
  });

  it("ignores a returned presentation when the payload had none", async () => {
    const send = vi.fn();
    const plugin = createOutboundTestPlugin({
      id: "presentation-none-test",
      outbound: { deliveryMode: "direct", sendText: send, sendMedia: send },
    });
    const registry = createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]);
    addTestHook({
      registry,
      pluginId: plugin.id,
      hookName: "message_sending",
      handler: () => ({ presentation: { title: "injected", blocks: [] } }),
    });
    const batch = await withPluginRuntimeRegistryScope(registry, () =>
      prepareOutboundPayloadBatch(
        { cfg: {}, channel: plugin.id, to: "anyone", payloads: [{ text: "plain" }] },
        { hookRunner: createHookRunner(registry) },
      ),
    );
    const entry = batch.entries[0];
    assert(entry?.status === "accepted", "Expected one accepted payload");
    expect(entry.messageHookChanged).toBe(false);
    expect(entry.payload).toEqual({ text: "plain" });
  });
});

describe("outbound preparation metadata", () => {
  it.each([
    ["flattened details", "<details><summary>More</summary>Body</details>", "**More**\n\nBody"],
    ["changed sanitized text", "Before.", "After."],
    ["unchanged sanitized text", "Ready café 世界.", "Ready café 世界."],
    ["message hook visible-text rewrite", "Before.", "After."],
    ["message hook spoken-text rewrite", "Before.", "After."],
  ])("preserves reply metadata through %s", async (name, before, after) => {
    const spoken = name === "message hook spoken-text rewrite";
    const hooked = name.startsWith("message hook");
    const payload: ReplyPayload = spoken ? { ...voice, spokenText: before } : { text: before };
    const expectedPayload = spoken ? { ...voice, text: "", spokenText: after } : { text: after };
    const input = setReplyPayloadMetadata({ ...payload }, metadata);
    const deliveryInput = spoken ? normalizeEmptyPayloadForDelivery(input) : input;
    assert(deliveryInput);
    if (spoken) {
      expect(deliveryInput).toEqual({ ...payload, text: "" });
    }
    const send = vi.fn(async () => {
      throw new Error("Preparation must not send to the transport");
    });
    const plugin = createOutboundTestPlugin({
      id: "metadata-test",
      outbound: {
        deliveryMode: "direct",
        sendText: send,
        sendMedia: send,
        ...(name === "flattened details" ? {} : { preserveMarkdownDetails: () => true }),
        ...(name.includes("sanitized") ? { sanitizeText: () => after } : {}),
      },
    });
    const registry = createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]);
    if (hooked) {
      addTestHook({
        registry,
        pluginId: plugin.id,
        hookName: "message_sending",
        handler: () => ({ content: after }),
      });
    }
    const batch = await withPluginRuntimeRegistryScope(registry, () =>
      prepareOutboundPayloadBatch(
        { cfg: {}, channel: plugin.id, to: "test-recipient", payloads: [deliveryInput] },
        { hookRunner: createHookRunner(registry) },
      ),
    );
    expect(batch.entries).toHaveLength(1);
    const entry = batch.entries[0];
    assert(entry?.status === "accepted", "Expected one accepted payload");
    expect(entry.payload).toEqual(expectedPayload);
    expect(getReplyPayloadMetadata(entry.payload)).toEqual(metadata);
    expect(input).toEqual(payload);
    expect(getReplyPayloadMetadata(input)).toEqual(metadata);
    expect(send).not.toHaveBeenCalled();
  });

  it("suppresses whitespace-only payloads without mutating the source", () => {
    const input = setReplyPayloadMetadata({ text: " \n " }, metadata);
    expect(normalizeEmptyPayloadForDelivery(input)).toBeNull();
    expect(input.text).toBe(" \n ");
    expect(getReplyPayloadMetadata(input)).toEqual(metadata);
  });
});
