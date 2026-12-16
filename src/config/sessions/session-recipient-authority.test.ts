import { afterEach, describe, expect, it } from "vitest";
import { closeOpenClawAgentDatabasesForTestAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import {
  assignSessionOwner,
  captureSessionRecipientAuthority,
  deleteSessionEntryLifecycle,
  patchSessionEntryCore,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { isSessionRecipientAuthorityCurrentInWorker } from "./session-recipient-authority-current.js";
import { addSessionMember, removeSessionMember } from "./session-sharing-store.js";

afterEach(() => closeOpenClawAgentDatabasesForTest());

describe("session recipient authority", () => {
  it("revokes a captured recipient when a lifecycle assignment replaces the owner", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const { applySessionEntryLifecycleMutation } = await import("./session-accessor.js");
      const scope = { agentId: "main", env: state.env, sessionKey: "agent:main:lifecycle-owner" };
      const storePath = openOpenClawAgentDatabase(scope).path;
      const entry = { sessionId: "same-session", lifecycleRevision: "same-revision", updatedAt: 1 };
      const setOwner = (id: string) =>
        applySessionEntryLifecycleMutation({
          agentId: scope.agentId,
          storePath,
          upserts: [{ sessionKey: scope.sessionKey, entry }],
          creation: {
            ownerAssignment: {
              sessionKey: scope.sessionKey,
              owner: { actor: { type: "human", id }, assignedAt: 1 },
            },
          },
          skipMaintenance: true,
        });
      await setOwner("original");
      const captured = await captureSessionRecipientAuthority(scope);
      await setOwner("replacement");
      await setOwner("original");
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, captured)).toBe(false);
    });
  });

  it("preserves one logical mailbox across rollover, fallback, compaction, and reopen", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:continuity",
      };
      await upsertSessionEntryCore(scope, {
        sessionId: "session-before",
        updatedAt: 1,
        lifecycleRevision: "lifecycle-before",
      });

      const authority = await captureSessionRecipientAuthority(scope);
      expect(authority.state).toBe("bound");

      await upsertSessionEntryCore(scope, {
        sessionId: "session-after",
        updatedAt: 2,
        lifecycleRevision: "lifecycle-new-conversation",
      });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, authority)).toBe(true);

      await patchSessionEntryCore(scope, () => ({
        modelProvider: "fallback-provider",
        model: "fallback-model",
        compactionCount: 2,
      }));
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, authority)).toBe(true);

      // Capture used the writer worker; await its retirement before reopening.
      await closeOpenClawAgentDatabasesForTestAsync();
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, authority)).toBe(true);
    });
  });

  it.each(["new", "reset"] as const)(
    "preserves an absent-target covenant through /%s materialization",
    async (reason) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        await captureRuntimeConfigAsyncReader()();
        const scope = {
          agentId: "main",
          env: state.env,
          sessionKey: `agent:main:${reason}-continuity`,
        };
        const authority = await captureSessionRecipientAuthority(scope);
        await upsertSessionEntryCore(scope, { sessionId: "session-before", updatedAt: 1 });
        await resetSessionEntryLifecycle({
          agentId: "main",
          storePath: openOpenClawAgentDatabase({
            agentId: "main",
            env: state.env,
          }).path,
          target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
          resetBoundary: { context: "clear", reason, cwd: state.workspaceDir },
          buildNextEntry: () => ({ sessionId: "session-after", updatedAt: 2 }),
        });
        expect(await isSessionRecipientAuthorityCurrentInWorker(scope, authority)).toBe(true);
      });
    },
  );

  it("binds an absent target through first materialization and rejects its replacement", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:replacement",
      };
      const absentAuthority = await captureSessionRecipientAuthority(scope);
      expect(absentAuthority).toEqual({
        state: "bound",
        epoch: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      });
      await upsertSessionEntryCore(scope, { sessionId: "session-before", updatedAt: 1 });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, absentAuthority)).toBe(true);

      await deleteSessionEntryLifecycle({
        agentId: "main",
        archiveTranscript: false,
        storePath: openOpenClawAgentDatabase({
          agentId: "main",
          env: state.env,
        }).path,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
      });
      await upsertSessionEntryCore(scope, { sessionId: "session-after", updatedAt: 2 });

      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, absentAuthority)).toBe(false);
      const replacementAuthority = await captureSessionRecipientAuthority(scope);
      expect(replacementAuthority).not.toEqual(absentAuthority);
    });
  });

  it("rejects delete and recreate for a present target", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:present-replacement",
      };
      await upsertSessionEntryCore(scope, { sessionId: "session-before", updatedAt: 1 });
      const authority = await captureSessionRecipientAuthority(scope);
      await deleteSessionEntryLifecycle({
        agentId: "main",
        archiveTranscript: false,
        storePath: openOpenClawAgentDatabase({
          agentId: "main",
          env: state.env,
        }).path,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
      });
      await upsertSessionEntryCore(scope, { sessionId: "session-after", updatedAt: 2 });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, authority)).toBe(false);
    });
  });

  it("advances only for effective owner reassignment and actual member removal", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:revocation",
      };
      const ownerA = { type: "human" as const, id: "owner-a", source: "unknown" as const };
      const initialAuthority = await captureSessionRecipientAuthority(scope);
      await upsertSessionEntryCore(scope, {
        sessionId: "session-revocation",
        updatedAt: 1,
        createdActor: ownerA,
      });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, initialAuthority)).toBe(true);

      assignSessionOwner(scope, {
        owner: ownerA,
        assignedBy: ownerA,
        assignedAt: 2,
      });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, initialAuthority)).toBe(true);

      assignSessionOwner(scope, {
        owner: { type: "human", id: "owner-b" },
        assignedBy: ownerA,
        assignedAt: 3,
      });
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, initialAuthority)).toBe(false);

      const reassignedAuthority = await captureSessionRecipientAuthority(scope);
      expect(
        (
          await addSessionMember(scope, {
            identityId: "member-a",
            addedBy: "owner-b",
            addedAt: 4,
          })
        ).inserted,
      ).toBe(true);
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, reassignedAuthority)).toBe(
        true,
      );

      expect(await removeSessionMember(scope, "member-a")).not.toBeNull();
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, reassignedAuthority)).toBe(
        false,
      );

      const revokedAuthority = await captureSessionRecipientAuthority(scope);
      expect(await removeSessionMember(scope, "member-a")).toBeNull();
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, revokedAuthority)).toBe(true);
    });
  });

  it("initializes missing legacy state and fails closed on malformed persisted epochs", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:malformed",
      };
      await upsertSessionEntryCore(scope, { sessionId: "session-malformed", updatedAt: 1 });
      const initialized = await captureSessionRecipientAuthority(scope);
      expect(initialized.state).toBe("bound");

      openOpenClawAgentDatabase({ agentId: "main", env: state.env })
        .db.prepare("UPDATE session_recipient_authority SET epoch = ? WHERE session_key = ?")
        .run("not-an-epoch", scope.sessionKey);
      expect(await isSessionRecipientAuthorityCurrentInWorker(scope, initialized)).toBe(false);
      await expect(captureSessionRecipientAuthority(scope)).rejects.toThrow(
        /Invalid recipient authority epoch/,
      );
    });
  });
});
