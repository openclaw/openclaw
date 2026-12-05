import { describe, expect, it } from "vitest";
import { buildChannelJoinIntroPrompt } from "./join-intro-prompt.js";

function snapshotBody(prompt: string) {
  return prompt
    .split("\n\n")
    .at(-1)
    ?.replace(/^[^\n]*\n/, "");
}

describe("buildChannelJoinIntroPrompt", () => {
  it("caps the injected snapshot and drops the oldest messages before newer room evidence", () => {
    const prompt = buildChannelJoinIntroPrompt({
      context: {
        title: "#releases",
        // A full fetch of the 100-message limit at realistic length overruns the character
        // budget, so this exercises the drop-oldest path rather than fitting inside it.
        recentMessages: Array.from({ length: 100 }, (_, index) => ({
          sender: `sender-${String(index).padStart(2, "0")}`,
          text: `message-${String(index).padStart(2, "0")} ${"details ".repeat(35)}`,
        })),
      },
    });
    const snapshot = snapshotBody(prompt);

    expect(snapshot).toBeDefined();
    expect(snapshot?.length).toBeLessThanOrEqual(12_000);
    expect(snapshot).toContain("message-99");
    expect(snapshot).not.toContain("message-00");
    expect(snapshot?.indexOf("message-98")).toBeLessThan(snapshot?.indexOf("message-99") ?? -1);
  });

  it.each([
    { name: "room metadata", context: { title: `#a${"🙂".repeat(6_000)}` } },
    {
      name: "the newest message",
      context: { title: "#a", recentMessages: [{ text: "🙂".repeat(6_000) }] },
    },
  ])("preserves Unicode when truncating $name", ({ context }) => {
    const prompt = buildChannelJoinIntroPrompt({ context });
    const snapshot = snapshotBody(prompt);

    expect(snapshot?.length).toBeLessThanOrEqual(12_000);
    expect(snapshot).toContain("🙂");
    // In Unicode mode, this range matches only unpaired surrogate code units.
    expect(/[\uD800-\uDFFF]/u.test(prompt)).toBe(false);
  });

  it("assembles room facts and distinguishes unreadable history", () => {
    const context = { title: "Design Team", purpose: "Brand review" };
    const inviterLabel = "Avery";
    const prompt = buildChannelJoinIntroPrompt({
      context: { ...context, historyUnavailable: true },
      inviterLabel,
    });

    for (const fact of [context.title, context.purpose, inviterLabel]) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).not.toBe(buildChannelJoinIntroPrompt({ context, inviterLabel }));
  });
});
