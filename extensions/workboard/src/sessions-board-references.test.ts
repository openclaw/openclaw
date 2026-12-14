import { createDefaultWorkboardSessionsBoardSpec } from "@openclaw/workboard-contract";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import {
  filterReadableSessionFacts,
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

it("checks readable rows with bounded concurrency and preserves source order", async () => {
  const rows = Array.from({ length: 17 }, (_, index) => facts(`row-${index}`));
  const unavailable = { ...rows[8]!, unavailable: "facts unavailable" };
  rows[8] = unavailable;
  const releases = rows.map(() => createDeferred<boolean>());
  const firstWave = createDeferred<void>();
  const laterRow = createDeferred<void>();
  const started: number[] = [];
  let active = 0;
  let peak = 0;
  const canRead = vi.fn(async (candidate: typeof row) => {
    const index = rows.indexOf(candidate);
    started.push(index);
    peak = Math.max(peak, ++active);
    if (started.length === 8) {
      firstWave.resolve();
    }
    if (started.length === 9) {
      laterRow.resolve();
    }
    try {
      return await releases[index]!.promise;
    } finally {
      active -= 1;
    }
  });
  const pending = filterReadableSessionFacts(rows, canRead);
  await firstWave.promise;
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  releases[7]!.resolve(false);
  await laterRow.promise;
  expect(started).toContain(9);
  expect(active).toBe(8);
  for (let index = releases.length - 1; index >= 0; index -= 1) {
    releases[index]!.resolve(index % 2 === 0);
  }
  expect(await pending).toEqual(rows.filter((_candidate, index) => index % 2 === 0 && index !== 8));
  expect(canRead).toHaveBeenCalledTimes(16);
  expect(peak).toBe(8);
  expect(active).toBe(0);
});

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
