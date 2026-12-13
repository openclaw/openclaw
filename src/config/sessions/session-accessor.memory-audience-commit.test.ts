import { expect, it } from "vitest";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { applySessionEntryCanonicalReplacements } from "./session-accessor.sqlite-replacement-projection.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";

it("publishes the installed memory postimage only after commit, never on rollback", async () => {
  const env = { OPENCLAW_STATE_DIR: "/synthetic/memory-audience-commit" };
  const options = {
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
  };
  using _ = { [Symbol.dispose]: () => memorySessionActorOwners.closeDatabase(options) };
  const owner = memorySessionActorOwners.get(options);
  const sessionKey = "agent:main:dashboard:incognito-audience";
  const authority = { assertCurrent() {}, authorize() {} };
  const actor = await owner.acquire(
    { database: owner.identity, sessionKey },
    {
      assertCurrent() {},
      assertReadable() {},
    },
  );
  try {
    const storage = actor.storage!;
    expect(
      await storage.mutate(
        {
          type: "session.entry.create",
          input: {
            entry: {
              sessionId: "memory-session",
              updatedAt: 1,
              access: { mode: "audience", profileIds: ["alice", "bob"] },
            },
          },
        },
        authority,
      ),
    ).toMatchObject({ kind: "committed" });
    await runWithSessionActorStorage({ ...options, actor, authority }, async () => {
      const events: string[] = [];
      let rejectCommit = false;
      const write = (profiles: string[], rollback: boolean, accessMutation = true) =>
        applySessionEntryCanonicalReplacements({
          agentId: "main",
          storePath: options.path,
          env,
          sessionKeys: [sessionKey],
          assertCommitAllowed() {
            if (rejectCommit) {
              events.push("guard-rejected");
              throw new Error("rejected");
            }
          },
          update(entries) {
            const entry = entries.find((item) => item.sessionKey === sessionKey)?.entry;
            if (!entry) {
              throw new Error("missing memory entry");
            }
            rejectCommit = rollback;
            return {
              result: true,
              replacements: [
                {
                  sessionKey,
                  previousSessionKeys: [],
                  accessMutation,
                  entry: { ...entry, access: { mode: "audience" as const, profileIds: profiles } },
                },
              ],
            };
          },
          onCommittedEntries(entries) {
            const installed = storage.readCurrent(
              { type: "session.entry.read", input: {} },
              authority,
            );
            expect(entries.get(sessionKey)).toEqual(installed);
            events.push("committed");
          },
        });
      await write(["alice"], false);
      await write(["bob"], false, false);
      expect(
        storage.readCurrent({ type: "session.entry.read", input: {} }, authority)?.access,
      ).toEqual({ mode: "audience", profileIds: ["alice"] });
      await expect(write([], true)).rejects.toThrow("rejected");
      expect(events).toEqual(["committed", "committed", "guard-rejected"]);
      expect(
        storage.readCurrent({ type: "session.entry.read", input: {} }, authority)?.access,
      ).toEqual({ mode: "audience", profileIds: ["alice"] });
    });
  } finally {
    await actor.release();
  }
});
