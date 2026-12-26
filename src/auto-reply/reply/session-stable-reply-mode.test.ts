import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { FinalizedMsgContext } from "../templating.js";
import { resolveStableMessageToolAvailability } from "./session-stable-reply-mode.js";

const none = { tools: { deny: ["*"] } };
const full = { tools: { allow: ["*"] } };

it.each([
  ["blocked", { ABC: none }, false],
  ["allowed", { "*": none, ABC: full }, true],
])("keeps the message tool %s with and without an inbound group ID", (_name, groups, want) => {
  const to = "whatsapp:group:ABC";
  const available = (ChatId?: string) =>
    resolveStableMessageToolAvailability({
      cfg: { channels: { whatsapp: { groups } } } as OpenClawConfig,
      ctx: { Provider: "whatsapp", ChatType: "group", ChatId } as FinalizedMsgContext,
      sessionAgentId: "main",
      sessionKey: "agent:main:whatsapp:group:abc",
      sessionEntry: {
        sessionId: "group-session",
        updatedAt: 1,
        delivery: {
          kind: "external",
          context: { channel: "whatsapp", to },
          route: { channel: "whatsapp", target: { to } },
          origin: { provider: "whatsapp" },
        },
      } as SessionEntry,
    });

  expect([available("ABC"), available()]).toEqual([want, want]);
});
