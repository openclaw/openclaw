import { describe, expect, it } from "vitest";
import { transcriptRewritePreservesAdmission } from "./session-transcript-rewrite-effects.js";

type Meta = Record<string, unknown>;

function userEvent(content: unknown, meta?: Meta, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    id: "entry-1",
    parentId: "entry-0",
    timestamp: "2026-11-29T10:00:00.000Z",
    message: {
      role: "user",
      content,
      timestamp: 1_795_900_000_000,
      ...(meta ? { __openclaw: meta } : {}),
    },
    ...over,
  });
}

const stored = [{ type: "text", text: "What changed in the release?" }];
// What a prompt hook made the model actually see: different from the stored content on purpose.
const projection = { version: 1, text: "[context note]\nWhat changed in the release?" };
const annotation = {
  mirrorIdentity: "mirror-abc",
  upstreamUserText: "What changed in the release?",
  mirrorOrigin: "codex-app-server",
  mirrorSourceFingerprint: "fp-123",
  runId: "run-1",
};

describe("transcriptRewritePreservesAdmission: first-time attaches", () => {
  it("keeps the generation for a first-time model prompt projection that differs from stored content", () => {
    expect(
      transcriptRewritePreservesAdmission(
        userEvent(stored),
        userEvent(stored, { modelPromptProjection: projection }),
      ),
    ).toBe(true);
  });

  it("keeps the generation for a first-time user-turn annotation", () => {
    expect(
      transcriptRewritePreservesAdmission(userEvent(stored), userEvent(stored, { ...annotation })),
    ).toBe(true);
  });

  it("keeps the generation for both first-time attaches together", () => {
    expect(
      transcriptRewritePreservesAdmission(
        userEvent(stored),
        userEvent(stored, { modelPromptProjection: projection, ...annotation }),
      ),
    ).toBe(true);
  });

  it("keeps the generation when the run id already matches", () => {
    expect(
      transcriptRewritePreservesAdmission(
        userEvent(stored, { runId: "run-1" }),
        userEvent(stored, { ...annotation }),
      ),
    ).toBe(true);
  });
});

describe("transcriptRewritePreservesAdmission: everything else still rotates", () => {
  const cases: [string, string, string][] = [
    [
      "overwriting an existing projection",
      userEvent(stored, { modelPromptProjection: projection }),
      userEvent(stored, { modelPromptProjection: { version: 1, text: "different" } }),
    ],
    [
      "a projection with an unknown version",
      userEvent(stored),
      userEvent(stored, { modelPromptProjection: { version: 2, text: "x" } }),
    ],
    [
      "a projection whose text is not a string",
      userEvent(stored),
      userEvent(stored, { modelPromptProjection: { version: 1, text: 7 } }),
    ],
    [
      "a content change hidden behind a first-time projection",
      userEvent(stored),
      userEvent([{ type: "text", text: "edited" }], { modelPromptProjection: projection }),
    ],
    [
      "an annotation missing one key",
      userEvent(stored),
      userEvent(stored, { ...annotation, mirrorOrigin: undefined }),
    ],
    [
      "an annotation with an empty identity",
      userEvent(stored),
      userEvent(stored, { ...annotation, mirrorIdentity: "" }),
    ],
    [
      "an annotation without a run id",
      userEvent(stored),
      userEvent(stored, { ...annotation, runId: undefined }),
    ],
    [
      "an annotation with a different run id",
      userEvent(stored, { runId: "run-0" }),
      userEvent(stored, { ...annotation }),
    ],
    [
      "overwriting an existing annotation",
      userEvent(stored, { ...annotation }),
      userEvent(stored, { ...annotation, mirrorSourceFingerprint: "fp-999" }),
    ],
    [
      "an annotation on a terminal run",
      userEvent(stored),
      userEvent(stored, { ...annotation, runTerminal: true }),
    ],
    [
      "an unknown extra metadata key",
      userEvent(stored),
      userEvent(stored, { ...annotation, somethingElse: "x" }),
    ],
    ["a content change", userEvent(stored), userEvent([{ type: "text", text: "edited" }])],
    ["a parent change", userEvent(stored), userEvent(stored, undefined, { parentId: "entry-9" })],
    [
      "a timestamp change",
      userEvent(stored),
      userEvent(stored, undefined, { timestamp: "2026-11-29T11:00:00.000Z" }),
    ],
    [
      "a non-user event",
      JSON.stringify({ type: "message", id: "a", message: { role: "assistant", content: stored } }),
      JSON.stringify({
        type: "message",
        id: "a",
        message: { role: "assistant", content: stored, __openclaw: { ...annotation } },
      }),
    ],
  ];
  for (const [name, before, after] of cases) {
    it(`rotates for ${name}`, () => {
      expect(transcriptRewritePreservesAdmission(before, after)).toBe(false);
    });
  }

  it("still treats an unchanged row as preserving", () => {
    expect(transcriptRewritePreservesAdmission(userEvent(stored), userEvent(stored))).toBe(true);
  });
});
