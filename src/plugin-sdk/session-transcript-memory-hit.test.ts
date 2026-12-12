import { expect, it } from "vitest";
import {
  formatSessionTranscriptMemoryHitKey,
  resolveSessionTranscriptMemoryHitKeyToSessionKeys,
} from "./session-transcript-memory-hit.js";

const key = formatSessionTranscriptMemoryHitKey({ agentId: "main", sessionId: "sealed" });

it("maps a transcript hit to its visible session", () => {
  expect(
    resolveSessionTranscriptMemoryHitKeyToSessionKeys({
      key,
      store: { "agent:main:telegram:direct:111": { sessionId: "sealed", updatedAt: 1 } },
    }),
  ).toEqual(["agent:main:telegram:direct:111"]);
});

it("never maps a transcript hit to a private session or a fallback key", () => {
  expect(
    resolveSessionTranscriptMemoryHitKeyToSessionKeys({
      key,
      store: {
        "agent:main:private:sealed": { sessionId: "sealed", updatedAt: 1, privateSession: true },
      },
    }),
  ).toEqual([]);
});
