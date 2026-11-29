import * as channelOutbound from "openclaw/plugin-sdk/channel-outbound";
import { vi } from "vitest";
import type { DiscordSendResult } from "../send.types.js";

// Native-option fixtures stay store-free; send-service integration exercises
// the real durable owner and persisted destination history.
export function installNativeDiscordSendFixture() {
  vi.spyOn(channelOutbound, "sendDurableMessageBatch").mockImplementation(
    async ({ deps, to, payloads }) => {
      const send = channelOutbound.resolveOutboundSendDep<
        (to: string, text: string) => Promise<DiscordSendResult>
      >(deps, "discord");
      if (!send) {
        throw new Error("Expected the native Discord transport");
      }
      const result = await send(to, payloads[0]?.text ?? "");
      const results = [{ channel: "discord", messageId: result.messageId }];
      return {
        status: "sent",
        results,
        receipt: channelOutbound.createMessageReceiptFromOutboundResults({ results }),
      };
    },
  );
}

export type DiscordChannelInfoTest = {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  parent_id?: string;
};

export type DiscordSearchResult = Record<string, unknown> & { messages: unknown[] };
