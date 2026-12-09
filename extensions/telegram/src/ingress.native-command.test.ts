import { expect, it } from "vitest";
import { resolveTelegramNativeCommandBody } from "./ingress.js";

it.each([
  ["supergroup", "read\n  me @proof_bot", "mention", "read\n  me "],
  ["group", "🦞 @other_user read\\nme @PROOF_BOT  ", "mention", "🦞 @other_user read\\nme "],
  ["private", "read @proof_bot", "mention", "read @proof_bot"],
  ["supergroup", "@proof_bot read", "mention", "@proof_bot read"],
  ["supergroup", "read @other_bot", "mention", "read @other_bot"],
  ["supergroup", "read @proof_bot_extra", "mention", "read @proof_bot_extra"],
  ["supergroup", "read @proof_bot", "code", "read @proof_bot"],
] as const)(
  "preserves native arguments except a trailing group address: %s %s %s",
  (chatType, args, type, expected) => {
    const text = `/goal@proof_bot ${args}`;
    const offset = text.lastIndexOf("@");
    const msg = {
      text,
      chat:
        chatType === "private"
          ? { id: 42, type: chatType, first_name: "Proof" }
          : { id: -42, type: chatType, title: "Proof" },
      entities: [
        { type: "bot_command" as const, offset: 0, length: 15 },
        { type, offset, length: text.slice(offset).search(/\s|$/u) },
      ],
    };
    expect(
      resolveTelegramNativeCommandBody({
        msg,
        nativeCommandNames: new Map([["goal", "goal"]]),
        botUsername: "proof_bot",
      }),
    ).toBe(`/goal ${expected}`);
  },
);
