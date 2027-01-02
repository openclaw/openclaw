import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSenderToolPolicy } from "../sender-tool-policy.js";
import { resolveSpawnRequesterConversationTarget } from "../spawn-requester-origin.js";
import { buildCommandAttemptToolContext } from "./attempt-tool-context.js";

it.each(["222", undefined])(
  "keeps a forwarded spawn on the destination (thread %s)",
  (threadId) => {
    const requesterOrigin = {
      sessionKey: "agent:main:discord:channel:111",
      messageThreadId: "111",
    };
    const to = "channel:222";
    const context = buildCommandAttemptToolContext({
      cfg: {},
      opts: {
        message: "follow up",
        sessionKey: "agent:main:discord:channel:222",
        inputProvenance: { kind: "inter_session", sourceSessionKey: requesterOrigin.sessionKey },
        deliver: true,
        to,
        threadId,
        requesterOrigin,
      },
      messageChannel: "discord",
      runContext: {},
      sessionEntry: undefined,
      spawnedBy: undefined,
    });
    expect(context.requesterOrigin).toEqual(requesterOrigin);
    expect(
      resolveSpawnRequesterConversationTarget({
        agentTo: to,
        agentThreadId: context.messageThreadId,
      }),
    ).toEqual({ to, threadId });
  },
);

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

it.each([undefined, "246"])(
  "keeps a command turn's parent channel %s for its tool rules",
  (parent) => {
    const context = buildCommandAttemptToolContext({
      cfg: {},
      opts: { message: "check", sessionKey: "agent:main:discord:channel:357" },
      messageChannel: "discord",
      runContext: {
        accountId: "work",
        groupId: "357",
        groupParentId: parent,
        groupSpace: "145",
        groupChannel: "café",
        senderId: "guest",
      },
      sessionEntry: undefined,
      spawnedBy: undefined,
    });
    expect(context.requesterOrigin).toEqual(
      parent && {
        sessionKey: "agent:main:discord:channel:357",
        messageProvider: "discord",
        accountId: "work",
        groupId: "357",
        groupParentId: "246",
        groupSpace: "145",
        groupChannel: "café",
        senderId: "guest",
      },
    );
  },
);
