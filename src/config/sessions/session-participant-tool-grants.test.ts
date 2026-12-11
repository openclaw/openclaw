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

it("keeps participant tool grants only for the session id they were written under", async () => {
  const scope = { sessionKey: "agent:main:grants", storePath: fixture.storePath() };
  const entry = { sessionId: "first", updatedAt: Date.now() };
  await patchSessionEntryCore(scope, () => entry, {
    fallbackEntry: entry,
    replaceEntry: true,
    skipMaintenance: true,
  });
  const grant = (tool: string) =>
    updateSessionParticipantToolGrants(scope, {
      expectedSessionId: "first",
      change: {
        kind: "add",
        grant: { profileId: "carol", tool, grantedBy: "alex", grantedAt: 1 },
      },
      assertCurrent: () => {},
    });
  await expect(grant("write")).resolves.toEqual({ changed: true, removed: [] });
  await expect(grant("write")).resolves.toEqual({ changed: false, removed: [] });
  await grant("exec");

  // Ordinary writes without the field retain the grants for the same incarnation.
  await patchSessionEntryCore(scope, () => ({ label: "Renamed" }));
  expect(listSessionParticipantGrantedTools(loadSessionEntry(scope), "carol")).toEqual([
    "write",
    "exec",
  ]);
  await expect(
    updateSessionParticipantToolGrants(scope, {
      expectedSessionId: "first",
      change: { kind: "remove", person: "carol", tool: "exec" },
      assertCurrent: () => {},
    }),
  ).resolves.toMatchObject({ changed: true, removed: [{ tool: "exec" }] });

  // A replacement incarnation never inherits them, and writes for the old one refuse.
  await patchSessionEntryCore(scope, (current) => ({ ...current, sessionId: "second" }));
  expect(loadSessionEntry(scope)?.participantToolGrants).toBeUndefined();
  await expect(grant("read")).rejects.toThrow("session changed");
  expect(listSessionParticipantGrantedTools(loadSessionEntry(scope), "carol")).toEqual([]);
});
