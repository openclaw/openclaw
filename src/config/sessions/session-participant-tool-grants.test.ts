import { expect, it, vi } from "vitest";
import { loadSessionEntry, patchSessionEntryCore } from "./session-accessor.js";
import {
  listSessionParticipantGrantedTools,
  updateSessionParticipantToolGrants,
} from "./session-participant-tool-grant-owner.js";
import { useTempSessionsFixture } from "./test-helpers.js";

vi.mock("../../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/user-profile-list.js")>()),
  readResidentUserProfileId: () => undefined,
}));

const fixture = useTempSessionsFixture("openclaw-participant-tool-grants-");

it("keeps participant tool grants only for the transcript they were written under", async () => {
  const scope = { sessionKey: "agent:main:grants", storePath: fixture.storePath() };
  const entry = { sessionId: "first", updatedAt: Date.now() };
  await patchSessionEntryCore(scope, () => entry, {
    fallbackEntry: entry,
    replaceEntry: true,
    skipMaintenance: true,
  });
  const grant = (tool: string) =>
    updateSessionParticipantToolGrants(scope, {
      change: {
        kind: "add",
        grant: { profileId: "carol", tool, grantedBy: "alex", grantedAt: 1 },
      },
      assertCurrent: () => {},
    });
  await expect(grant("write")).resolves.toEqual({ changed: true, removed: [] });
  await expect(grant("write")).resolves.toEqual({ changed: false, removed: [] });
  await grant("exec");

  await patchSessionEntryCore(scope, () => ({ label: "Renamed" }));
  expect(listSessionParticipantGrantedTools(loadSessionEntry(scope), "carol")).toEqual([
    "write",
    "exec",
  ]);
  await expect(
    updateSessionParticipantToolGrants(scope, {
      change: { kind: "remove", person: "carol", tool: "exec" },
      assertCurrent: () => {},
    }),
  ).resolves.toMatchObject({ changed: true, removed: [{ tool: "exec" }] });

  await patchSessionEntryCore(scope, (current) => ({ ...current, sessionId: "second" }));
  expect(loadSessionEntry(scope)?.participantToolGrants).toBeUndefined();
  expect(listSessionParticipantGrantedTools(loadSessionEntry(scope), "carol")).toEqual([]);
  await expect(grant("read")).resolves.toEqual({ changed: true, removed: [] });
  expect(loadSessionEntry(scope)?.participantToolGrants?.sessionId).toBe("second");
  expect(listSessionParticipantGrantedTools(loadSessionEntry(scope), "carol")).toEqual(["read"]);
});
