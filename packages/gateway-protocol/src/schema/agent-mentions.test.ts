import { expect, it } from "vitest";
import * as S from "../index.js";
import { copies, validation } from "./protocol-validation.test-support.js";

const chatSend = validation(S.validateChatSendParams);
const base = {
  sessionKey: "agent:main:main",
  message: "@designer more purple icon for @scyphazoan",
  idempotencyKey: "run-agent-mentions",
};
const designer = { agentId: "designer", start: 0, end: 9 };
const scyphazoan = { agentId: "scyphazoan", start: 31, end: 42 };

it("accepts bounded agent mentions on chat.send", () => {
  chatSend.accepts(
    base,
    { ...base, agentMentions: [] },
    { ...base, agentMentions: [designer] },
    { ...base, agentMentions: [designer, scyphazoan] },
    { ...base, agentMentions: copies(designer, S.MAX_AGENT_MENTIONS) },
    { ...base, agentMentions: [{ ...designer, agentId: "a".repeat(64) }] },
    { ...base, agentMentions: [{ ...designer, agentId: "ops_2-bot" }] },
    {
      ...base,
      mentions: [{ profileId: "profile-ada", start: 0, end: 4 }],
      agentMentions: [designer],
    },
  );
});

it("rejects malformed agent mentions on chat.send", () => {
  chatSend.rejects(
    ...[
      ["designer"],
      [{ ...designer, agentId: "" }],
      [{ ...designer, agentId: "Designer" }],
      [{ ...designer, agentId: "-designer" }],
      [{ ...designer, agentId: "design er" }],
      [{ ...designer, agentId: "a".repeat(65) }],
      [{ ...designer, start: -1 }],
      [{ ...designer, start: 1.5 }],
      [{ ...designer, end: 0 }],
      [{ ...designer, end: 1 }],
      [{ ...designer, profileId: "profile-ada" }],
      [{ agentId: "designer", start: 0 }],
      copies(designer, S.MAX_AGENT_MENTIONS + 1),
    ].map((agentMentions) => Object.assign({}, base, { agentMentions })),
  );
});

it("marks agent mentions with the protocol vintage", () => {
  expect(S.ChatSendParamsSchema.properties.agentMentions).toMatchObject({
    "x-openclaw-since": "2026.12",
  });
});
