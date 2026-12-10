import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  authorizeChatAgentMentions,
  normalizeChatAgentMentions,
  resolveAgentMentionsDelivery,
} from "./chat-agent-mentions.js";

const text = "@designer more purple icon for @scyphazoan";
const designer = { agentId: "designer", start: 0, end: 9 };
const scyphazoan = { agentId: "scyphazoan", start: 31, end: 42 };

function normalize(
  agentMentions: { agentId: string; start: number; end: number }[],
  message = text,
  humanMentions?: { profileId: string; start: number; end: number }[],
) {
  return normalizeChatAgentMentions({
    text: message,
    agentMentions,
    sanitizedText: message,
    humanMentions,
  });
}

it("sorts, deduplicates, and keeps spans bound to the literal @agentId text", () => {
  expect(normalize([scyphazoan, designer, designer])).toEqual({
    ok: true,
    value: [designer, scyphazoan],
  });
  expect(normalize([])).toEqual({ ok: true, value: undefined });
});

it("maps spans onto the trimmed message the Gateway stores", () => {
  const padded = `  ${text} `;
  expect(
    normalizeChatAgentMentions({
      text: padded,
      agentMentions: [{ agentId: "designer", start: 2, end: 11 }],
      sanitizedText: padded,
    }),
  ).toEqual({ ok: true, value: [designer] });
});

it.each([
  ["a different agent id", [{ ...designer, agentId: "scyphazoan" }]],
  ["a shifted span", [{ ...designer, start: 1, end: 10 }]],
  ["a truncated token", [{ ...designer, end: 8 }]],
  [
    "overlapping selections",
    [designer, { agentId: "designer", start: 0, end: 9 }, { agentId: "d", start: 0, end: 2 }],
  ],
  ["a span past the message", [{ agentId: "x", start: text.length, end: text.length + 2 }]],
])("rejects %s", (_case, mentions) => {
  expect(normalize(mentions)).toMatchObject({ ok: false });
});

it("rejects an agent span that overlaps a selected person", () => {
  expect(normalize([designer], text, [{ profileId: "designer-person", start: 0, end: 9 }])).toEqual(
    {
      ok: false,
      error: "An agent mention cannot overlap a selected person.",
    },
  );
  expect(normalize([designer], text, [{ profileId: "scy", start: 31, end: 42 }])).toMatchObject({
    ok: true,
  });
});

const cfg = {
  agents: { ownership: "explicit", entries: { main: {}, designer: {}, scyphazoan: {} } },
} as OpenClawConfig;

function authorize(
  agentId: string,
  overrides: Partial<Parameters<typeof authorizeChatAgentMentions>[0]> = {},
) {
  return authorizeChatAgentMentions({
    cfg,
    client: null,
    sessionKey: "agent:main:main",
    sessionAgentId: "main",
    agentMentions: [{ agentId, start: 0, end: agentId.length + 1 }],
    ...overrides,
  });
}

it("admits configured agents other than the session's own agent", () => {
  expect(authorize("designer")).toBeUndefined();
});

it.each([
  ["the session's own agent", "main", "own session"],
  ["an unknown agent", "ghost", "not available to mention"],
  ["a reserved system agent", "openclaw", "not available to mention"],
])("rejects %s", (_case, agentId, message) => {
  expect(authorize(agentId)).toMatchObject({
    code: "INVALID_REQUEST",
    message: expect.stringContaining(message),
  });
});

it("rejects agent mentions in incognito sessions", () => {
  const sessionKey = "agent:main:dashboard:incognito-abc";
  expect(authorize("designer", { sessionKey })).toMatchObject({
    code: "INVALID_REQUEST",
    message: "agent mentions are unavailable in incognito sessions",
  });
});

it("reports whether agent-to-agent policy can reach every addressed agent", () => {
  expect(resolveAgentMentionsDelivery(cfg, "main", undefined)).toBeUndefined();
  expect(resolveAgentMentionsDelivery(cfg, "main", [designer])).toBe("delegated");
  const disabled = { ...cfg, tools: { agentToAgent: { enabled: false } } } as OpenClawConfig;
  expect(resolveAgentMentionsDelivery(disabled, "main", [designer])).toBe("unavailable");
  const narrowed = {
    ...cfg,
    tools: { agentToAgent: { allow: ["main", "designer"] } },
  } as OpenClawConfig;
  expect(resolveAgentMentionsDelivery(narrowed, "main", [designer])).toBe("delegated");
  expect(resolveAgentMentionsDelivery(narrowed, "main", [designer, scyphazoan])).toBe(
    "unavailable",
  );
});
