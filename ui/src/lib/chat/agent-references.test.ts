// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  AGENT_MENTION_LIMIT,
  isMentionableAgent,
  readAgentReferences,
  type AgentMentionRosterEntry,
} from "./agent-references.ts";

const roster: AgentMentionRosterEntry[] = [
  { id: "designer" },
  { id: "scyphazoan" },
  { id: "main" },
  { id: "canvas" },
  { id: "ops-bot_2" },
  { id: "system-helper", kind: "system" },
  { id: "broken", status: "degraded" },
];
const spans = (text: string, options?: Parameters<typeof readAgentReferences>[2]) =>
  readAgentReferences(text, roster, options).map(({ agentId, start, end }) => [
    agentId,
    text.slice(start, end),
    start,
  ]);

describe("readAgentReferences", () => {
  it("reads several inline mentions in text order", () => {
    expect(spans("@designer more purple icon for @scyphazoan")).toEqual([
      ["designer", "@designer", 0],
      ["scyphazoan", "@scyphazoan", 31],
    ]);
  });

  it.each([
    ["Ask @designer, please", "@designer"],
    ["Ask (@designer)", "@designer"],
    ["Ask @designer.", "@designer"],
    ["Ask @designer?", "@designer"],
    ["Ask @designer\nnext", "@designer"],
    ["Ask @ops-bot_2 now", "@ops-bot_2"],
    ["@designer", "@designer"],
  ])("accepts %j", (text, literal) => {
    expect(spans(text).map(([, found]) => found)).toEqual([literal]);
  });

  it.each([
    "mail a@designer.com now",
    "mail me@designer",
    "see @designer.com",
    "see https://x.com/@designer",
    "path /usr/@designer/bin",
    "\\@designer",
    "`@designer`",
    "```\n@designer\n```",
    "    @designer in an indented block",
    "> @designer quoted",
    "text\n> @designer quoted",
    "@unknown",
    "@Designer",
    "@designers",
    "@designer-x",
    "@@designer",
    "foo@designer",
    "@system-helper",
    "@broken",
    "/say @designer",
    "no mention at all",
    "@ designer",
  ])("leaves %j literal", (text) => {
    expect(spans(text)).toEqual([]);
  });

  it("treats a doubled backslash as a literal backslash before the mention", () => {
    expect(spans("\\\\@designer")).toEqual([["designer", "@designer", 2]]);
  });

  it("never reads the session's own agent", () => {
    expect(spans("@main and @designer", { selfAgentId: "main" })).toEqual([
      ["designer", "@designer", 10],
    ]);
    expect(spans("@designer", { selfAgentId: "Designer" })).toEqual([]);
  });

  it("lets a plugin own the leading id and an agent own it mid-sentence", () => {
    const pluginIds = new Set(["canvas"]);
    expect(spans("@canvas draw", { pluginIds })).toEqual([]);
    expect(spans("ask @canvas to draw", { pluginIds })).toEqual([["canvas", "@canvas", 4]]);
    expect(spans("@designer then @canvas", { pluginIds })).toEqual([
      ["designer", "@designer", 0],
      ["canvas", "@canvas", 15],
    ]);
  });

  it("skips ranges covered by person selections", () => {
    const humanMentions = [{ profileId: "p-1", start: 0, end: 9 }];
    expect(spans("@designer and @scyphazoan", { humanMentions })).toEqual([
      ["scyphazoan", "@scyphazoan", 14],
    ]);
  });

  it(`caps the list at ${AGENT_MENTION_LIMIT}`, () => {
    const text = Array.from({ length: 6 }, () => "@designer").join(" ");
    expect(readAgentReferences(text, roster)).toHaveLength(AGENT_MENTION_LIMIT);
  });

  it("returns nothing without a roster", () => {
    expect(readAgentReferences("@designer", undefined)).toEqual([]);
    expect(readAgentReferences("@designer", [])).toEqual([]);
  });
});

describe("isMentionableAgent", () => {
  it.each([
    [{ id: "designer" }, true],
    [{ id: "designer", kind: "agent" as const }, true],
    [{ id: "system", kind: "system" as const }, false],
    [{ id: "slow", status: "degraded" as const }, false],
    [{ id: "Mixed" }, false],
    [{ id: "has space" }, false],
  ])("%j -> %s", (agent, expected) => {
    expect(isMentionableAgent(agent)).toBe(expected);
  });
});
