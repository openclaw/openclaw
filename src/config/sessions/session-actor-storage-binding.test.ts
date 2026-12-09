import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { SessionActor } from "./session-actor-contract.js";
import { memorySessionActorRegistry } from "./session-actor-memory-registry.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
  runWithSessionActorStorage,
} from "./session-actor-storage-binding.js";

const authority = { assertCurrent() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };

async function seed(actor: SessionActor, sessionId: string) {
  expect(
    await actor.storage!.mutate(
      {
        type: "session.entry.create",
        input: { entry: { sessionId, updatedAt: 1 }, cwd: "/synthetic" },
      },
      authority,
    ),
  ).toMatchObject({ kind: "committed", value: { sessionId } });
}

it("reads later registrations while preserving selected owners across same-path replacement", async () => {
  const env = { OPENCLAW_STATE_DIR: "/synthetic/session-owner-import-order" };
  const target = {
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
  };
  const scope = {
    agentId: target.agentId,
    storePath: target.path,
    sessionKey: "agent:main:dashboard:incognito-import-order",
  };
  const capture = () => captureSessionActorStorageOwner(scope, authority)!;
  expect(capture().owner).toBeUndefined();
  expect(memorySessionActorRegistry.read(target)).toBeUndefined();

  // Read ownership before loading creation: both module orders must use the same registry.
  const { acquireSessionActorStorage } = await import("./session-actor-storage-acquisition.js");
  const { createMemorySessionActorOwner } = await import("./session-actor-memory.js");
  const actors: SessionActor[] = [];
  const directOwner = createMemorySessionActorOwner(target);
  try {
    await expect(
      acquireSessionActorStorage(scope, { authority, lifetime }),
    ).resolves.toBeUndefined();
    expect(capture().owner).toBeUndefined();
    const pending = acquireSessionActorStorage(scope, { authority, lifetime, create: true });
    const registeredBeforeYield = capture().owner;
    const registered = (await pending)!;
    actors.push(registered.actor);
    expect(registeredBeforeYield).toBeDefined();
    await seed(registered.actor, "registered-session");
    expect(readCapturedSessionActorEntry(capture(), scope.sessionKey)?.sessionId).toBe(
      "registered-session",
    );

    const directActor = await directOwner.acquire(
      { database: directOwner.identity, sessionKey: scope.sessionKey },
      lifetime,
    );
    actors.push(directActor);
    await seed(directActor, "direct-session");
    const direct = { actor: directActor, authority, agentId: target.agentId, path: target.path };
    await runWithSessionActorStorage(registered, async () => {
      await Promise.resolve();
      expect(readCapturedSessionActorEntry(capture(), scope.sessionKey)?.sessionId).toBe(
        "registered-session",
      );
      const explicit = captureSessionActorStorageOwner({ ...scope, sessionActor: direct })!;
      expect(readCapturedSessionActorEntry(explicit, scope.sessionKey)?.sessionId).toBe(
        "direct-session",
      );
      await runWithSessionActorStorage(direct, async () => {
        await Promise.resolve();
        expect(readCapturedSessionActorEntry(capture(), scope.sessionKey)?.sessionId).toBe(
          "direct-session",
        );
      });
      expect(readCapturedSessionActorEntry(capture(), scope.sessionKey)?.sessionId).toBe(
        "registered-session",
      );
    });

    memorySessionActorRegistry.closeDatabase(target);
    const replacement = (await acquireSessionActorStorage(scope, {
      authority,
      lifetime,
      create: true,
    }))!;
    actors.push(replacement.actor);
    await seed(replacement.actor, "replacement-session");
    expect(readCapturedSessionActorEntry(capture(), scope.sessionKey)?.sessionId).toBe(
      "replacement-session",
    );
    const stale = captureSessionActorStorageOwner({ ...scope, sessionActor: registered })!;
    expect(() => readCapturedSessionActorEntry(stale, scope.sessionKey)).toThrow("closed");
    const selected = captureSessionActorStorageOwner({ ...scope, sessionActor: direct })!;
    expect(readCapturedSessionActorEntry(selected, scope.sessionKey)?.sessionId).toBe(
      "direct-session",
    );
    directOwner.close();
    const closed = captureSessionActorStorageOwner({ ...scope, sessionActor: direct })!;
    expect(() => readCapturedSessionActorEntry(closed, scope.sessionKey)).toThrow("closed");
  } finally {
    await Promise.all(actors.map((actor) => actor.release()));
    directOwner.close();
    memorySessionActorRegistry.closeDatabase(target);
  }
});

it("matches prepared summaries and pending receipts only to their selected storage owner", async () => {
  const { resolveIdleCompactionAppend } =
    await import("../../agents/prompt-cache-idle-compaction.js");
  const messageAnchors = await import("../../agents/sessions/session-manager-message-anchor.js");
  const { withSessionManagerWrite } =
    await import("../../agents/sessions/session-manager-write-admission.js");
  const { SessionManager } = await import("../../agents/sessions/session-manager.js");
  const { captureSessionModelContextView, sessionModelContextMemoryOwner } =
    await import("./session-model-context-view.js");
  const { createOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
  const state = await createOpenClawTestState({ scenario: "minimal" });
  const env = { OPENCLAW_STATE_DIR: state.stateDir };
  const agentId = "main";
  const path = resolveIncognitoOpenClawAgentSqlitePath({ agentId, env });
  const target = {
    agentId,
    storePath: path,
    sessionKey: "agent:main:dashboard:incognito-receipt",
    sessionId: "same-id",
    env,
  };
  const { createMemorySessionActorOwner } = await import("./session-actor-memory.js");
  const owners = [
    createMemorySessionActorOwner({ agentId, path }),
    createMemorySessionActorOwner({ agentId, path }),
  ];
  const actors: SessionActor[] = [];
  try {
    for (const owner of owners) {
      const actor = await owner.acquire(
        { database: owner.identity, sessionKey: target.sessionKey },
        lifetime,
      );
      actors.push(actor);
      await seed(actor, target.sessionId);
    }
    const bind = <T>(index: number, run: () => T) =>
      runWithSessionActorStorage({ actor: actors[index]!, agentId, path, authority }, run);
    const original = await bind(0, () => SessionManager.openAsync(target));
    const alternate = await bind(1, () => SessionManager.openAsync(target));
    const first = (await original.appendMessageAsync({
      role: "user",
      content: "Synthetic retained message",
      timestamp: 1,
    }))!;
    const source = original[messageAnchors.sessionManagerReadMessageAnchor](first)!;
    expect(source).toBeDefined();
    const before = await withSessionManagerWrite(original, () =>
      captureSessionModelContextView(original),
    );
    const pending = {
      source,
      route: { provider: "synthetic", model: "synthetic" },
      expiresAt: 0,
      endedAt: 0,
      result: { summary: "summary", firstKeptEntryId: first, tokensBefore: 100 },
      pendingAppend: { before, itemId: "fixture-checkpoint" },
    };
    await original.appendCompactionAsync("summary", first, 100, undefined, false, {
      itemId: "fixture-checkpoint",
    });
    await alternate.appendMessageAsync({
      role: "user",
      content: "Independent synthetic message",
      timestamp: 2,
    });
    await alternate.reloadPersistedTranscriptAsync();
    expect(original.getSessionTarget()).toEqual(alternate.getSessionTarget());
    expect(owners[0]!.identity).not.toEqual(owners[1]!.identity);
    await expect(resolveIdleCompactionAppend(pending, original)).resolves.toMatchObject({
      type: "compaction",
    });
    const reopenedActor = await owners[0]!.acquire(
      { database: owners[0]!.identity, sessionKey: target.sessionKey },
      lifetime,
    );
    actors.push(reopenedActor);
    const reopened = await bind(2, () => SessionManager.openAsync(target));
    expect(before.isBoundTo(reopened.getSessionTarget())).toBe(true);
    expect(before.isBoundTo(alternate.getSessionTarget())).toBe(false);
    // A locator-only scheduler cannot distinguish these owners; it must not supersede the receipt.
    expect(before.isBoundTo({ ...original.getSessionTarget()! })).toBe(true);
    await expect(resolveIdleCompactionAppend(pending, reopened)).resolves.toMatchObject({
      type: "compaction",
    });
    const unobserved = await SessionManager.openAsync(target);
    await expect(resolveIdleCompactionAppend(pending, unobserved)).rejects.toThrow(
      "Cannot verify the selected memory owner",
    );
    await expect(resolveIdleCompactionAppend(pending, alternate)).rejects.toThrow(
      "session writer claim changed",
    );
    const alias = { ...target, storePath: join(state.sessionsDir(agentId), "sessions.json") };
    const logical = await bind(2, () => SessionManager.openAsync(alias));
    const {
      promptCacheKeepWarmState: { held },
      promptCacheKeepWarmCandidateKey,
    } = await import("../../agents/prompt-cache-keep-warm-candidates.js");
    const { withSessionEntryReadOnlyInWorker } = await import("./session-entry-read-runtime.js");
    const key = promptCacheKeepWarmCandidateKey(agentId, target.sessionKey);
    let currentActor = 0;
    const readMemoryTarget = () =>
      bind(currentActor, () =>
        withSessionEntryReadOnlyInWorker(
          alias,
          () => authority.assertCurrent(),
          async (read, owner) => {
            if (!read.ok) {
              throw read.error;
            }
            expect(owner.kind).toBe("incognito");
            expect(owner.memoryOwner).toEqual(owners[0]!.identity);
            expect(owner.selectedStore).toBeUndefined();
            return {
              ...alias,
              sessionId: read.value!.sessionId,
              [sessionModelContextMemoryOwner]: owner.memoryOwner,
            };
          },
        ),
      );
    const { pendingAppend, ...unused } = pending;
    const selected = await readMemoryTarget();
    const independent = { ...unused };
    held.set(key, selected, pending);
    held.set(key, alternate.getSessionTarget(), independent);
    held.beginAppend(pending, pendingAppend);
    try {
      expect(held.get(key, logical.getSessionTarget())).toBe(pending);
      expect(held.get(key, reopened.getSessionTarget())).toBe(pending);
      expect(held.get(key, alternate.getSessionTarget())).toBe(independent);
      const { openOpenClawAgentDatabase } = await import("../../state/openclaw-agent-db.js");
      const { writeSessionEntry } = await import("./session-accessor.sqlite-entry-store.js");
      const { readSessionEntryIdentity } = await import("./session-accessor.sqlite-entry-read.js");
      const { observeSessionTranscriptDatabase } = await import("./prepared-session-store.js");
      const db = openOpenClawAgentDatabase({ agentId, env });
      writeSessionEntry(db, target.sessionKey, { sessionId: target.sessionId, updatedAt: 1 });
      const file = {
        ...target,
        storePath: db.path,
        sessionId: readSessionEntryIdentity(db, target.sessionKey)!.sessionId,
      };
      observeSessionTranscriptDatabase(file, db.path);
      const atFileLocator = await bind(0, () =>
        SessionManager.openAsync({ ...target, storePath: db.path }),
      );
      expect(atFileLocator.getSessionTarget()?.storePath).toBe(file.storePath);
      expect(held.get(key, atFileLocator.getSessionTarget())).toBe(pending);
      held.settleAppend(pending);
      held.beginAppend(pending, {
        ...pendingAppend,
        before: await withSessionManagerWrite(atFileLocator, () =>
          captureSessionModelContextView(atFileLocator),
        ),
      });
      expect(held.get(key, atFileLocator.getSessionTarget())).toBe(pending);
      expect(held.get(key, file)).toBeUndefined();
      held.settleAppend(pending);
      const filePending = { ...unused, source: { ...source, storePath: db.path } };
      const fileBefore = captureSessionModelContextView({
        getSessionTarget: () => file,
        getTranscriptSnapshotVersion: () => undefined,
        getLeafId: () => null,
      });
      held.beginAppend(filePending, { before: fileBefore, itemId: "file-checkpoint" });
      try {
        expect(held.get(key, file)).toBe(filePending);
        expect(held.get(key, atFileLocator.getSessionTarget())).toBe(pending);
      } finally {
        held.settleAppend(filePending);
      }
      held.beginAppend(pending, pendingAppend);
      const rotate = async (sessionId: string) => {
        const actor = actors[currentActor]!;
        const expected = actor.snapshot(authority)!.entry!;
        expect(
          await actor.storage!.mutate(
            {
              type: "session.entry.replace",
              input: { expected, entry: { ...expected, sessionId } },
            },
            authority,
          ),
        ).toMatchObject({ kind: "committed" });
        const owner = owners[0]!;
        const replacement = await owner.acquire(
          { database: owner.identity, sessionKey: target.sessionKey },
          lifetime,
        );
        currentActor = actors.push(replacement) - 1;
        const current = await readMemoryTarget();
        expect(current.sessionId).toBe(sessionId);
        held.retireRotated(key, current);
        return current;
      };
      const second = await rotate("second-id");
      const secondManager = await bind(currentActor, () =>
        SessionManager.openAsync({ ...target, sessionId: second.sessionId }),
      );
      const secondIdle = { ...unused, source: { ...source, sessionId: second.sessionId } };
      using prepared = held.prepare(key, secondManager.getSessionTarget()!, path);
      prepared.hold(secondIdle);
      expect(held.get(key, second)).toBe(secondIdle);
      await rotate("third-id");
      expect(held.get(key, secondManager.getSessionTarget())).toBeUndefined();
      expect(held.get(key, reopened.getSessionTarget())).toBe(pending);
      expect(held.get(key, alternate.getSessionTarget())).toBe(independent);
      held.settleAppend(pending);
      expect(held.get(key, reopened.getSessionTarget())).toBe(pending);
    } finally {
      held.settleAppend(pending);
      held.clear();
    }
  } finally {
    await Promise.all(actors.map((actor) => actor.release()));
    for (const owner of owners) {
      owner.close();
    }
    await state.cleanup();
  }
});
