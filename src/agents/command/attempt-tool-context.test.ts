import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSenderToolPolicy } from "../sender-tool-policy.js";
import { buildCommandAttemptToolContext } from "./attempt-tool-context.js";

it.each(["id", "name", "username", "e164", "allowed"] as const)(
  "applies %s sender policy to command attempts",
  (selector) => {
    const key = {
      id: "id:guest",
      name: "name:Guest Name",
      username: "username:guest-user",
      e164: "e164:+15555550123",
      allowed: "id:another",
    }[selector];
    const cfg: OpenClawConfig = { tools: { toolsBySender: { [key]: { deny: ["exec"] } } } };
    const context = buildCommandAttemptToolContext({
      cfg,
      opts: { message: "check sender policy" },
      messageChannel: "discord",
      runContext: {
        senderId: "guest",
        senderName: "Guest Name",
        senderUsername: "guest-user",
        senderE164: "+15555550123",
      },
      sessionEntry: undefined,
      spawnedBy: undefined,
    });
    const policy = resolveSenderToolPolicy({
      config: cfg,
      sessionKey: "agent:main:discord:direct:guest",
      ...context,
    });
    expect(policy?.deny?.includes("exec") ?? false).toBe(selector !== "allowed");
  },
);
