import { expect, it } from "vitest";
import { hashCliSessionText, resolveCliSessionReuse } from "../../agents/cli-session.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { FinalizedMsgContext } from "../templating.js";
import { resolveSessionStableReplyMode } from "./session-stable-reply-mode.js";

const none = { tools: { deny: ["*"] } };
const full = { tools: { allow: ["*"] } };

it.each([
  ["blocked", { ABC: none }, "automatic"],
  ["allowed", { "*": none, ABC: full }, "message_tool_only"],
])("keeps the CLI session when a turn has no group ID: %s", async (_name, groups, want) => {
  const to = "whatsapp:group:ABC";
  const fresh = { sessionId: "group-session", updatedAt: 1 } as SessionEntry;
  const saved = {
    ...fresh,
    delivery: {
      kind: "external",
      context: { channel: "whatsapp", to },
      route: { channel: "whatsapp", target: { to } },
      origin: { provider: "whatsapp" },
    },
  } as SessionEntry;
  const turn = (sessionEntry: SessionEntry, ChatId?: string) =>
    resolveSessionStableReplyMode({
      cfg: {
        channels: { whatsapp: { groups } },
        messages: { groupChat: { visibleReplies: "message_tool" } },
      } as OpenClawConfig,
      ctx: { Provider: "whatsapp", ChatType: "group", ChatId } as FinalizedMsgContext,
      sessionAgentId: "main",
      sessionKey: "agent:main:whatsapp:group:abc",
      sessionEntry,
    });
  const modes = [await turn(fresh, "ABC"), await turn(saved), await turn(saved, "ABC")];
  expect(modes).toEqual([want, want, want]);

  const [first, ...later] = modes.map((sourceReplyDeliveryMode) =>
    hashCliSessionText(
      JSON.stringify({ sourceReplyDeliveryMode, requireExplicitMessageTarget: false }),
    ),
  );
  for (const messageToolPolicyHash of later) {
    expect(
      resolveCliSessionReuse({
        binding: { sessionId: "cli-session", messageToolPolicyHash: first },
        authEpochVersion: 1,
        messageToolPolicyHash,
      }),
    ).toMatchObject({ mode: "reuse", sessionId: "cli-session" });
  }
});
