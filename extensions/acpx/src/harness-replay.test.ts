import { expect, it } from "vitest";
import { buildAcpReplayPrompt } from "./harness-replay.js";

const turn = {
  agent: "antigravity",
  prompt: "current request 🐚",
  instructions: "keep instructions",
  windowTokens: 512,
  occupiedTokens: 0,
  imageCount: 0,
  previous: [
    { role: "user" as const, content: "old beginning" + "🐚".repeat(5000), timestamp: 1 },
    { role: "user" as const, content: "newest correction", timestamp: 2 },
  ],
};

it("keeps the newest correction and the complete current turn within the replay allowance", () => {
  const text = buildAcpReplayPrompt(turn);
  expect(text).toContain("keep instructions");
  expect(text).not.toContain("old beginning");
  expect(text).toContain("omitted");
  expect(text).not.toContain("�");
  expect(text).toContain("newest correction");
  expect(text.endsWith(`Current turn:\n${turn.prompt}`)).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4 * turn.windowTokens);
});

it("does not displace the current turn when native occupancy and images exhaust replay", () => {
  expect(buildAcpReplayPrompt({ ...turn, occupiedTokens: 511, imageCount: 1 })).toBe(
    `Conversation instructions:\n${turn.instructions}\n\nCurrent turn:\n${turn.prompt}`,
  );
});
