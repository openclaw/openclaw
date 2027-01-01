import { expect, it, vi } from "vitest";
import type { InternalDeliverOutboundPayloadsParams } from "../../infra/outbound/deliver-contracts.js";
import {
  sendDurableMessageBatch,
  withDurableMessageSendContext,
} from "../../plugin-sdk/channel-outbound.js";
import { withPluginRuntimePluginScope } from "../../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { sendDurableMessageBatchCore } from "./send.js";

const deliver = vi.hoisted(() =>
  vi.fn<(input: InternalDeliverOutboundPayloadsParams) => Promise<[]>>(async () => []),
);
// mock-isolation: Isolate the private delivery handoff; queue integration tests exercise the real runtime.
vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloadsInternal: deliver,
  deliverStructuredOutboundPayloadsInternal: deliver,
}));

it.each(["batch", "context"] as const)(
  "strips mirror and warns once per plugin when %s sends first",
  async (first) => {
    const pluginId = `legacy-mirror-${first}`;
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const mirror = { sessionKey: "agent:main:reef:other", text: "ignored" };
    const input = {
      cfg: {},
      channel: "reef",
      to: "reef:recipient",
      payloads: [{ text: "delivered" }],
      mirror,
    };
    deliver.mockClear();
    try {
      await withPluginRuntimePluginScope({ pluginId }, async () => {
        const batch = () => sendDurableMessageBatch(input);
        const context = () =>
          withDurableMessageSendContext(input, async (ctx) => ctx.send(await ctx.render()));
        const [send, repeat] = first === "batch" ? [batch, context] : [context, batch];
        await send();
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(
            `Plugin ${pluginId}: durable-send mirror is deprecated; use automatic destination transcript recording instead.`,
          ),
          { code: "DEP_PLUGIN_SDK", type: "DeprecationWarning" },
        );
        await repeat();
      });
      expect(warning).toHaveBeenCalledOnce();
      expect(input.mirror).toBe(mirror);
      expect(deliver).toHaveBeenCalledTimes(2);
      for (const [request] of deliver.mock.calls) {
        expect(request).not.toHaveProperty("mirror");
        expect(request.payloads).toEqual([{ text: "delivered" }]);
      }
    } finally {
      warning.mockRestore();
    }
  },
);

it.each(["batch", "context", "private-core"] as const)(
  "only explicit private arguments supply history custody through %s",
  async (entrypoint) => {
    deliver.mockClear();
    const generation = chatRef({
      agentId: "secondary",
      storePath: "/synthetic/agent.sqlite",
      sessionKey: "agent:secondary:dashboard:notice",
    });
    const injected = {
      cfg: {},
      channel: "reef",
      to: "reef:recipient",
      payloads: [{ text: "accepted notice" }],
      sessionGeneration: generation,
      session: { agentId: generation.agentId, policyKey: generation.sessionKey },
    };
    if (entrypoint === "batch") {
      await sendDurableMessageBatch(injected);
    } else if (entrypoint === "context") {
      await withDurableMessageSendContext(injected, async (ctx) => ctx.send(await ctx.render()));
    } else {
      await sendDurableMessageBatchCore(injected, undefined, undefined, generation);
    }
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0]?.[0].sessionGeneration).toEqual(
      entrypoint === "private-core" ? generation : undefined,
    );
  },
);

it.each(["batch", "context", "private-core"] as const)(
  "only the private core send can preserve the idle deadline through %s",
  async (entrypoint) => {
    deliver.mockClear();
    const input = {
      cfg: {},
      channel: "reef",
      to: "reef:recipient",
      payloads: [{ text: "transcript echo" }],
      transcriptPreserveIdleDeadline: true as const,
    };
    const publicInput = input as Omit<typeof input, "transcriptPreserveIdleDeadline">;
    if (entrypoint === "batch") {
      await sendDurableMessageBatch(publicInput);
    } else if (entrypoint === "context") {
      await withDurableMessageSendContext(publicInput, async (ctx) => ctx.send(await ctx.render()));
    } else {
      await sendDurableMessageBatchCore(input);
    }
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0]?.[0].transcriptPreserveIdleDeadline).toBe(
      entrypoint === "private-core" ? true : undefined,
    );
  },
);
