// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { groupMessages } from "./chat-thread-grouping.ts";
import { collapseCompletedTurnWork } from "./chat-turn-presentation.ts";

type Scenario = {
  name: string;
  messages: unknown[];
  worked: string[];
  inline: string[];
  disclosures?: number;
};

const { scenarios } = JSON.parse(
  readFileSync(
    new URL("../../../../test/fixtures/chat-worked-fold-scenarios.json", import.meta.url),
    "utf8",
  ),
) as { scenarios: Scenario[] };

it.each(scenarios)("$name", ({ messages, worked, inline, disclosures }) => {
  const groups = groupMessages(
    messages.map((message, index) => ({ kind: "message", key: `message:${index}`, message })),
    {},
    undefined,
    true,
  );
  const items = collapseCompletedTurnWork(groups, {
    sessionKey: "agent:main:dashboard:scenarios",
    runWorking: false,
  });
  const folded = JSON.stringify(items.filter((item) => item.kind === "work-group"));
  const visible = JSON.stringify(items.filter((item) => item.kind !== "work-group"));
  const location = (token: string) => ({
    token,
    worked: folded.includes(`"${token}"`),
    inline: visible.includes(`"${token}"`),
  });
  if (disclosures !== undefined) {
    expect(items.filter((item) => item.kind === "work-group")).toHaveLength(disclosures);
  }
  expect([...worked, ...inline].map(location)).toEqual([
    ...worked.map((token) => ({ token, worked: true, inline: false })),
    ...inline.map((token) => ({ token, worked: false, inline: true })),
  ]);
});
