import { describe, expect, it } from "vitest";
import {
  snapshotTranscriptEntryAnchor,
  snapshotTranscriptTurnAdmission,
  type TranscriptTurnAdmission,
} from "./transcript-entry-anchor.js";
import { findSessionTranscriptPrefixAnchor } from "./transcript-store-identity.js";

const admission = {
  agentId: "main",
  sessionId: "synthetic",
  sessionKey: "agent:main:synthetic",
  storePath: "/synthetic/store.sqlite",
  generation: "generation-1",
  entryId: "entry-1",
  rawSeq: 2,
  effectiveParentId: null,
  activeMessagePosition: 1,
  logicalTurnId: "turn-1",
  role: "user",
} satisfies TranscriptTurnAdmission;

describe("transcript identity snapshots", () => {
  it.each([
    { ...admission },
    { ...admission, idempotencyKey: undefined },
    { ...admission, idempotencyKey: "request-1" },
  ])("preserves scalar values and optional key presence", (input) => {
    const captured = snapshotTranscriptTurnAdmission(input);
    expect(captured).toStrictEqual(input);
    expect(captured).not.toBe(input);
    input.generation = "generation-2";
    input.rawSeq = 99;
    expect(captured.generation).toBe("generation-1");
    expect(captured.rawSeq).toBe(2);
  });

  it("projects an entry anchor independently of turn-only fields", () => {
    expect(snapshotTranscriptEntryAnchor(admission)).toStrictEqual({
      agentId: "main",
      sessionId: "synthetic",
      sessionKey: "agent:main:synthetic",
      storePath: "/synthetic/store.sqlite",
      generation: "generation-1",
      entryId: "entry-1",
      rawSeq: 2,
      effectiveParentId: null,
      activeMessagePosition: 1,
    });
  });
});

it("locates only an anchored prefix covered by the selected transcript view", () => {
  const branch = [{ id: admission.entryId }, { id: "later" }];
  const version = { generation: admission.generation, rawSeq: admission.rawSeq + 1, updatedAt: 10 };
  const view = { sessionId: admission.sessionId, version, branch };
  expect(findSessionTranscriptPrefixAnchor(admission, view)).toBe(0);
  for (const other of [
    { ...view, sessionId: "replacement" },
    { ...view, version: { ...version, generation: "rewritten" } },
    { ...view, version: { ...version, rawSeq: 1 } },
    { ...view, branch: branch.slice(1) },
  ]) {
    expect(findSessionTranscriptPrefixAnchor(admission, other)).toBe(-1);
  }
});
