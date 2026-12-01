import { expect, it } from "vitest";
import { buildCliSessionHistoryPrompt, renderCliSessionHistory } from "./session-history.js";

const marker = "[OpenClaw reseed history truncated; older turns dropped]";

it.each(["summary", "turn"] as const)(
  "keeps an oversized %s bounded without annotating a native data restore",
  (kind) => {
    const old = "archive ".repeat(100);
    const messages: Parameters<typeof renderCliSessionHistory>[0] = [
      kind === "summary"
        ? { role: "compactionSummary", summary: old }
        : { role: "user", content: old },
      { role: "assistant", content: "retained fact" },
    ];
    const data = renderCliSessionHistory(messages, 200);
    expect(data).toContain("Assistant: retained fact");
    expect(data?.length).toBeLessThanOrEqual(200);
    expect(data).not.toContain(marker);
    expect(
      buildCliSessionHistoryPrompt({ messages, prompt: "next", maxHistoryChars: 300 }),
    ).toContain(marker);
    expect(renderCliSessionHistory([{ role: "user", content: marker }])).toBe(`User: ${marker}`);
  },
);
