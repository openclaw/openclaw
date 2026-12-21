import { expect, it } from "vitest";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { useTempSessionsFixture } from "./test-helpers.js";

const fixture = useTempSessionsFixture("openclaw-participant-tool-grants-compat-");

it("loads and writes a session whose saved entry carries participant tool grants", async () => {
  const scope = { sessionKey: "agent:main:grant-reader", storePath: fixture.storePath() };
  const participantToolGrants = {
    sessionId: "grant-reader",
    grants: [{ profileId: "carol", tool: "write", grantedBy: "ada", grantedAt: 1 }],
  };
  await upsertSessionEntryCore(scope, {
    sessionId: "grant-reader",
    updatedAt: 1,
    participantToolGrants,
  });
  expect(loadSessionEntry(scope)).toMatchObject({ sessionId: "grant-reader" });
  await patchSessionEntryCore(scope, () => ({ label: "Still writable" }));
  expect(loadSessionEntry(scope)).toMatchObject({
    sessionId: "grant-reader",
    label: "Still writable",
  });
});
