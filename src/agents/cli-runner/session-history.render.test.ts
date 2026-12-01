import { expect, it } from "vitest";
import { buildCliSessionHistoryPrompt, renderCliSessionHistory } from "./session-history.js";

const marker = "[OpenClaw reseed history truncated; older turns dropped]";

it.each(["summary", "near-limit summary", "turn"] as const)(
  "keeps an oversized %s bounded without annotating a native data restore",
  (kind) => {
    const old =
      kind === "near-limit summary"
        ? "x".repeat(200 - "Compaction summary: ".length - "\n\n".length - 1)
        : "archive ".repeat(100);
    const messages: Parameters<typeof renderCliSessionHistory>[0] = [
      kind === "turn"
        ? { role: "user", content: old }
        : { role: "compactionSummary", summary: old },
      { role: "user", content: "Where should the order go?" },
      { role: "assistant", content: "retained fact" },
    ];
    const data = renderCliSessionHistory(messages, 200);
    expect(data).toContain("User: Where should the order go?\n\nAssistant: retained fact");
    expect(data?.length).toBeLessThanOrEqual(200);
    expect(data).not.toContain(marker);
    expect(
      buildCliSessionHistoryPrompt({ messages, prompt: "next", maxHistoryChars: 300 }),
    ).toContain(marker);
    expect(renderCliSessionHistory([{ role: "user", content: marker }])).toBe(`User: ${marker}`);
  },
);
