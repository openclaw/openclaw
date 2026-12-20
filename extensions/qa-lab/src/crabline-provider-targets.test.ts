import { describe, expect, it, vi } from "vitest";
import { createCrablineProviderDelivery, resolveDiscordQaId } from "./crabline-provider-targets.js";

describe("Crabline provider target translation", () => {
  it.each([
    {
      source: "thread:/v1/dm/Alice/Topic",
      prefix: "dm",
      kind: "direct",
      id: "Alice",
      threadId: "Topic",
      matrixId: "!3bc51062973c458d:matrix-qa.test",
    },
    {
      source: "thread:/v1/group/Room%2FOne/Topic%2FTwo",
      prefix: "group",
      kind: "group",
      id: "Room/One",
      threadId: "Topic/Two",
      matrixId: "!ebcb8064d1475072:matrix-qa.test",
    },
    {
      source: "thread:/v1/channel/Room%2FOne/Topic%2FTwo",
      prefix: "channel",
      kind: "channel",
      id: "Room/One",
      threadId: "Topic/Two",
      matrixId: "!ebcb8064d1475072:matrix-qa.test",
    },
  ])(
    "separates the Crabline parent from the thread for $source",
    ({ source, prefix, kind, id, threadId, matrixId }) => {
      for (const channel of ["matrix", "discord"] as const) {
        const createAgentDelivery = vi.fn(() => ({
          channel,
          providerTargetKey: "provider-target",
          replyChannel: channel,
          replyTo: "provider-target",
          to: "provider-target",
        }));
        const adapter = { channel, createAgentDelivery };
        const embedded = createCrablineProviderDelivery(adapter, source);
        expect(embedded.logicalTarget).toEqual({ conversation: { id, kind }, threadId });
        const expected = {
          target: `${prefix}:${channel === "matrix" ? matrixId : resolveDiscordQaId(id)}`,
          threadId: channel === "matrix" ? undefined : resolveDiscordQaId(threadId),
        };
        expect(createAgentDelivery).toHaveBeenCalledExactlyOnceWith(expected);
        expect(createCrablineProviderDelivery(adapter, `${prefix}:${id}`, threadId)).toEqual(
          embedded,
        );
        expect(createAgentDelivery).toHaveBeenLastCalledWith(expected);
        expect(() => createCrablineProviderDelivery(adapter, source, "other")).toThrow(
          "conflicting thread targets",
        );
        expect(createAgentDelivery).toHaveBeenCalledTimes(2);
      }
    },
  );
});
