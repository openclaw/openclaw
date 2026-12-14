import { createDefaultWorkboardSessionsBoardSpec } from "@openclaw/workboard-contract";
import { beforeEach, expect, it, vi } from "vitest";
import {
  presentWorkboardBoard,
  presentWorkboardBoards,
  requireReadableSessionReferences,
  type SessionReferenceGateway,
} from "./sessions-board-references.js";
import { facts } from "./sessions-board.test-support.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => ({ warn }),
}));
beforeEach(() => warn.mockClear());

const row = facts("saved-reference");
type SelectedFacts = Parameters<Parameters<SessionReferenceGateway["withSessionFacts"]>[1]>[0];
function gateway(sessions: SelectedFacts["sessions"] = [row]): SessionReferenceGateway {
  return {
    withSessionFacts: async (_selection, run) =>
      run({ scope: "reference-scope", revision: "reference-revision", sessions }),
  };
}
function board() {
  return {
    sessions: {
      ...createDefaultWorkboardSessionsBoardSpec(),
      scope: { includeSessionKeys: [row.key], hiddenSessionKeys: [row.key] },
    },
  };
}

it("logs raw saved-reference reader failures while presentation and additions fail closed", async () => {
  const failure = new Error("private-saved-reference-reader-marker");
  const canRead = async () => {
    throw failure;
  };
  const shown = await presentWorkboardBoard(gateway(), board(), canRead);
  expect.soft(shown.sessions.scope).toEqual({ includeSessionKeys: [] });
  expect.soft(JSON.stringify(shown)).not.toContain(failure.message);
  await expect
    .soft(requireReadableSessionReferences(gateway(), [row.key], canRead))
    .rejects.toThrow("Session is not available in this board's scope.");
  expect.soft(warn).toHaveBeenCalledWith(expect.stringContaining(failure.message));
});

it("keeps allowed references and omits unavailable references", async () => {
  const canRead = vi.fn(async () => true);
  expect(await presentWorkboardBoard(gateway(), board(), canRead)).toEqual(board());
  await expect(
    requireReadableSessionReferences(gateway(), [row.key], canRead),
  ).resolves.toBeUndefined();
  canRead.mockClear();
  const unavailable = gateway([{ ...row, unavailable: "reference facts unavailable" }]);
  expect((await presentWorkboardBoard(unavailable, board(), canRead)).sessions.scope).toEqual({
    includeSessionKeys: [],
  });
  expect(canRead).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("filters the board agent reference when no scope is saved", async () => {
  const saved = {
    sessions: { ...createDefaultWorkboardSessionsBoardSpec(), agentSessionKey: row.key },
  };
  expect(await presentWorkboardBoard(gateway(), saved, async () => true)).toEqual(saved);
  expect(await presentWorkboardBoard(gateway([]), saved)).toEqual(saved);
  const [shown] = await presentWorkboardBoards(gateway(), [saved], async () => false);
  expect(shown?.sessions).not.toHaveProperty("agentSessionKey");
  expect(shown?.sessions).not.toHaveProperty("scope");
  expect(saved.sessions.agentSessionKey).toBe(row.key);
});
