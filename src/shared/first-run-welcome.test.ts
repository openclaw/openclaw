import { expect, test } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { readAssistantDisplayContent } from "./assistant-display-content.js";
import type { ClawHubRecommendation } from "./clawhub-recommendations.js";
import { SUPPORTED_LOCALES } from "./control-ui-locale.js";
import {
  firstRunWelcomeCopy,
  firstRunWelcomePrompt,
  withFirstRunWelcomeCards,
} from "./first-run-welcome.js";

test("every saved welcome title starts with one lobster before its localized wording", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const { title } = firstRunWelcomeCopy(locale, "Molty");
    expect(title, locale).toMatch(/^🦞 (?!🦞)\S/u);
  }
  expect(firstRunWelcomeCopy("ja-JP", "Molty").title).toBe("🦞 OpenClaw へようこそ");
  expect(firstRunWelcomeCopy("sl", "Molty").intro).toBe(
    "Živjo, sem Molty, tvoj agent OpenClaw. Pomagam ti lahko neposredno ali pa zate ustvarim druge agente.",
  );
});

const card: ClawHubRecommendation = {
  type: "clawhub",
  kind: "plugin",
  id: "ch_local_match",
  name: "Granola",
  official: true,
  installed: false,
};

test("the prompt asks for the localized, named welcome verbatim, not the matched inventory", () => {
  const copy = firstRunWelcomeCopy("es", "Ada");
  expect(copy.intro).toBe(
    "Hola, soy Ada, tu agente de OpenClaw. Puedo ayudarte directamente o crear otros agentes para ti.",
  );
  const matched = firstRunWelcomePrompt(copy, true);
  expect(matched).toMatch(/verbatim/i);
  expect(matched).toMatch(/do not use tools/i);
  expect(
    matched.endsWith([copy.intro, copy.matching, copy.secondary, copy.invitation].join("\n\n")),
  ).toBe(true);
  expect(matched).not.toContain(card.name);
  expect(matched).not.toContain(card.id);

  const fallback = firstRunWelcomePrompt(copy, false);
  expect(fallback.endsWith([copy.intro, copy.fallback, copy.question].join("\n\n"))).toBe(true);
  expect(fallback).toContain("Notion, Granola y Dropbox");
  expect(fallback).not.toContain(copy.matching);
});

test.each([
  { heading: "Aquí están:", after: "¿Seguimos?", anchored: true },
  { heading: "Algunas ideas", after: "¿Seguimos?", anchored: false },
])(
  "cards decorate the actual reply without changing model content: $heading",
  ({ heading, after, anchored }) => {
    const before = `Hola desde el modelo.\n\n${heading}`;
    const text = `${before}\n\n${after}`;
    const message = makeAgentAssistantMessage({ content: [{ type: "text", text }] });
    const result = withFirstRunWelcomeCards(message, "Aquí están:", [card]);
    expect(result.content).toBe(message.content);
    expect(message).not.toHaveProperty("openclawDisplayContent");
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(readAssistantDisplayContent(result)).toEqual(
      anchored
        ? [{ type: "text", text: before }, card, { type: "text", text: after }]
        : [{ type: "text", text }, card],
    );
  },
);

test("unsuccessful and empty replies, and welcomes without cards, are left alone", () => {
  const failed = makeAgentAssistantMessage({
    content: [{ type: "text", text: "Generation failed" }],
    stopReason: "error",
  });
  const blank = makeAgentAssistantMessage({ content: [{ type: "text", text: "   " }] });
  const welcome = makeAgentAssistantMessage({ content: [{ type: "text", text: "Hello" }] });
  expect(withFirstRunWelcomeCards(failed, "Apps:", [card])).toBe(failed);
  expect(withFirstRunWelcomeCards(blank, "Apps:", [card])).toBe(blank);
  expect(withFirstRunWelcomeCards(welcome, "Apps:", [])).toBe(welcome);
});
