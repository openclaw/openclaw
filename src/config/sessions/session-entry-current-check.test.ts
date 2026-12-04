import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveDatabasePathKey } from "../../infra/sqlite-worker-identity.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { beginAgentDeletionJournal } from "../../test-utils/agent-deletion-journal.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { retainConversationBindingFacts } from "./conversation-binding-facts.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import { captureConversationBindingFacts } from "./conversation-registry.js";
import {
  conversationPublication,
  retainConversationWorkerPublication,
} from "./session-accessor.sqlite-conversation-publication.js";
import {
  patchSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "./session-accessor.sqlite-lifecycle.js";
import { appendExpectedSessionTranscriptTurn } from "./session-accessor.sqlite-transcript-turn.js";
import { withTranscriptWriteSequence } from "./session-accessor.sqlite-transcript-write.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "./session-entry-current-check.js";
import type { PreparedSessionSourceAuthority } from "./session-source-authority.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";
import type { InternalSessionEntry } from "./types.js";

const tempDirs = createTempDirTracker();
function makeScope(prefix: string, sessionKey: string) {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make(prefix) };
  return {
    agentId: "main",
    sessionKey,
    storePath: resolveOpenClawAgentSqlitePath({ agentId: "main", env }),
    env,
  };
}

function withoutHostIo(run: () => void) {
  const sql = observeMainThreadSql();
  const requests = vi.spyOn(Worker.prototype, "postMessage");
  try {
    run();
    sql.expectIdle();
    expect(requests).not.toHaveBeenCalled();
  } finally {
    requests.mockRestore();
    sql.restore();
  }
}

function beginOtherAgentDeletion(env: { OPENCLAW_STATE_DIR: string }) {
  beginAgentDeletionJournal(
    {
      agentId: "other",
      operationId: "delete-other",
      agentDir: path.join(env.OPENCLAW_STATE_DIR, "agents", "other", "agent"),
      workspaceDir: path.join(env.OPENCLAW_STATE_DIR, "workspace-other"),
      sessionsDir: path.join(env.OPENCLAW_STATE_DIR, "agents", "other", "sessions"),
      deleteFiles: true,
    },
    { env },
  );
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
}

it.each<{ change: string; patch: Partial<InternalSessionEntry>; current: boolean }>([
  { change: "metadata", patch: { displayName: "Metadata changed" }, current: true },
  { change: "policy", patch: { execHost: "gateway" }, current: false },
  { change: "lifecycle", patch: { lifecycleRevision: "replacement" }, current: false },
])(
  "compares an initial snapshot with a concurrent $change publication",
  async ({ patch, current }) => {
    const scope = makeScope("entry-current-acquisition-", "agent:main:entry-current");
    const { env } = scope;
    const initial: InternalSessionEntry = { sessionId: "same", updatedAt: 1, execHost: "node" };
    replaceSessionEntrySync(scope, initial);
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    let changed = false;
    // Delay delivery, not the read: the writer commits after the worker selected its snapshot.
    // oxlint-disable-next-line typescript/unbound-method -- forwarding preserves the worker receiver.
    const emit = Worker.prototype.emit;
    const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (
      this: Worker,
      event,
      ...args
    ) {
      const message: unknown = args[0];
      if (
        !changed &&
        event === "message" &&
        isRecord(message) &&
        isRecord(message.value) &&
        isRecord(message.value.value) &&
        message.value.value.kind === "session-entry-read"
      ) {
        changed = true;
        beginOtherAgentDeletion(env);
        replaceSessionEntrySync(scope, { ...initial, ...patch });
      }
      return emit.call(this, event, ...args);
    });
    try {
      const pending = captureSessionEntryCurrentCheckAsyncInternal({
        ...scope,
        fields: ["execHost", "execNode", "sandbox", "sandboxMode"],
      });
      if (current) {
        const check = await pending;
        try {
          await expect(check.assertCurrent()).resolves.toBeUndefined();
        } finally {
          check.release();
        }
      } else {
        await expect(pending).rejects.toThrow("selected session changed");
      }
      expect(changed).toBe(true);
    } finally {
      spy.mockRestore();
    }
  },
);

beforeEach(() => {
  setRuntimeConfigSnapshot({ agents: { entries: { main: {}, other: {} } } });
});

afterEach(async () => {
  for (const stateDir of tempDirs.dirs) {
    await cleanupSessionStateForTest({ stateDir });
  }
  tempDirs.cleanup();
  clearRuntimeConfigSnapshot();
});

it("keeps prepared entry authority current through native and worker writes without host SQL", async () => {
  const scope = makeScope("entry-current-publication-", "agent:main:entry-current");
  const { env } = scope;
  const initial: InternalSessionEntry = {
    sessionId: "original",
    updatedAt: 1,
    execHost: "node",
    execNode: "original-node",
  };
  replaceSessionEntrySync(scope, initial);
  type Prepared = Awaited<ReturnType<typeof captureSessionEntryCurrentCheckAsyncInternal>>;
  const prepared: Prepared[] = [];
  const sources = new Map<Prepared, PreparedSessionSourceAuthority>();
  const capture = async (fields?: ("execHost" | "execNode")[]) => {
    const check = await captureSessionEntryCurrentCheckAsyncInternal({ ...scope, fields });
    prepared.push(check);
    const requests = vi.spyOn(Worker.prototype, "postMessage");
    try {
      sources.set(check, await check.source.prepareSessionSource());
      expect(requests).not.toHaveBeenCalled();
    } finally {
      requests.mockRestore();
    }
    return check;
  };
  const expectCurrent = async (check: Prepared, current: boolean) => {
    const sql = observeHostDataSql();
    const stat = vi.spyOn(fs, "statSync");
    const realpath = vi.spyOn(fs.realpathSync, "native");
    try {
      if (current) {
        expect(() => check.source()).not.toThrow();
        expect(() => sources.get(check)!.assertCurrent()).not.toThrow();
      } else {
        expect(() => check.source()).toThrow("selected session changed");
        expect(() => sources.get(check)!.assertCurrent()).toThrow("selected session changed");
      }
      await expect(check.isCurrent()).resolves.toBe(current);
      expect(sql.queries).toEqual([]);
      expect(stat).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      realpath.mockRestore();
      sql.restore();
    }
  };
  try {
    const generation = await capture();
    const policy = await capture(["execHost", "execNode"]);
    beginOtherAgentDeletion(env);
    await expectCurrent(generation, true);
    await expectCurrent(policy, true);
    // Borrowed snapshots may be frozen; caller edits cannot change retained policy either way.
    Reflect.set(policy.entry!, "execNode", "caller-local-edit");
    await expectCurrent(policy, true);
    const released = await policy.source.prepareSessionSource();
    await released.release?.();
    // A mutation borrows the selected entry; finishing it does not revoke its caller.
    await expectCurrent(policy, true);

    replaceSessionEntrySync(scope, { ...initial, displayName: "Native metadata edit" });
    await expectCurrent(policy, true);
    await expectCurrent(generation, true);

    await patchSessionEntryCore(scope, () => ({ displayName: "Worker metadata edit" }), {
      skipMaintenance: true,
    });
    await expectCurrent(policy, true);
    await expectCurrent(generation, true);

    // Final effect guards must observe revocation after awaited owner work.
    await patchSessionEntryCore(scope, () => ({ execNode: "replacement-node" }), {
      skipMaintenance: true,
    });
    await expectCurrent(policy, false);
    await expectCurrent(generation, true);

    replaceSessionEntrySync(scope, { ...initial, sessionId: "replacement", updatedAt: 2 });
    await expectCurrent(generation, false);
    const replacement = await capture();
    await expectCurrent(replacement, true);
    await expect(
      deleteSessionEntryLifecycle({
        ...scope,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
        archiveTranscript: false,
      }),
    ).resolves.toMatchObject({ deleted: true });
    await expectCurrent(replacement, false);

    const absent = await capture();
    expect(absent.entry).toBeUndefined();
    await expectCurrent(absent, true);
    await replaceSessionEntry(scope, { ...initial, sessionId: "created-again", updatedAt: 3 });
    await expectCurrent(absent, false);
    const lifecycle = await capture();
    await patchSessionEntryCore(scope, () => ({ lifecycleRevision: "next-generation" }), {
      skipMaintenance: true,
    });
    await expectCurrent(lifecycle, false);
    const latest = await capture();
    latest.release();
    await expectCurrent(latest, false);
  } finally {
    for (const check of prepared) {
      check.release();
      await sources.get(check)?.release?.();
    }
  }
});

// Retained sources follow owner publications; unmanaged replacement is checked at write admission.
it.skipIf(process.platform === "win32").each(["before preparation", "during preparation"] as const)(
  "refuses a guarded entry write after database replacement %s",
  async (phase) => {
    const scope = makeScope("entry-current-replacement-", "agent:main:entry-current");
    const original = { sessionId: "selected", updatedAt: 1 };
    replaceSessionEntrySync(scope, original);
    const database = openOpenClawAgentDatabase({
      agentId: scope.agentId,
      path: scope.storePath,
      env: scope.env,
    });
    const check = await captureSessionEntryCurrentCheckAsyncInternal(scope);
    const foreignPath = `${scope.storePath}.foreign`;
    const originalPath = `${scope.storePath}.original`;
    const foreign = openOpenClawAgentDatabase({
      agentId: scope.agentId,
      path: foreignPath,
      env: scope.env,
    });
    replaceSessionEntrySync(
      { ...scope, storePath: foreignPath },
      { ...original, label: "foreign" },
    );
    let replaced = false;
    const replace = () => {
      fs.renameSync(scope.storePath, originalPath);
      fs.renameSync(foreignPath, scope.storePath);
      replaced = true;
    };
    try {
      if (phase === "before preparation") {
        replace();
      }
      await expect(
        patchSessionEntryCore(
          scope,
          async () => {
            if (!replaced) {
              replace();
            }
            await Promise.resolve();
            return { label: "must not persist" };
          },
          { workerGuard: { source: check.source }, skipMaintenance: true },
        ),
      ).rejects.toThrow(/identity|target changed|selected session changed/i);
      expect(replaced).toBe(true);
      for (const opened of [database, foreign]) {
        const row = opened.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(scope.sessionKey);
        expect(String(row?.entry_json)).not.toContain("must not persist");
      }
    } finally {
      check.release();
      if (replaced) {
        fs.renameSync(scope.storePath, foreignPath);
        fs.renameSync(originalPath, scope.storePath);
      }
    }
  },
);

it("revokes absent entry authority when a managed write creates its missing database", async () => {
  const scope = makeScope("entry-current-missing-database-", "agent:main:entry-current");
  expect(fs.existsSync(scope.storePath)).toBe(false);
  const check = await captureSessionEntryCurrentCheckAsyncInternal({
    ...scope,
    fields: ["execHost"],
  });
  try {
    expect(check.entry).toBeUndefined();
    expect(fs.existsSync(scope.storePath)).toBe(false);
    expect(() => check.source()).not.toThrow();
    await expect(check.isCurrent()).resolves.toBe(true);
    const source = await check.source.prepareSessionSource();

    await replaceSessionEntry(scope, { sessionId: "created", updatedAt: 1, execHost: "node" });

    const sql = observeMainThreadSql();
    const requests = vi.spyOn(Worker.prototype, "postMessage");
    try {
      expect(() => check.source()).toThrow("selected session changed");
      expect(() => source.assertCurrent()).toThrow("selected session changed");
      await expect(check.isCurrent()).resolves.toBe(false);
      sql.expectIdle();
      expect(requests).not.toHaveBeenCalled();
    } finally {
      requests.mockRestore();
      sql.restore();
    }
  } finally {
    check.release();
  }
});

it("retains ID-selected policy and absence without revoking unrelated publications", async () => {
  const scope = makeScope("entry-current-id-", "agent:main:selected");
  const { env } = scope;
  const initial: InternalSessionEntry = { sessionId: "selected", updatedAt: 1, execHost: "node" };
  replaceSessionEntrySync(scope, initial);
  const selected = await captureSessionEntryCurrentCheckAsyncInternal({
    ...scope,
    sessionKey: "agent:main:ignored-key",
    sessionId: "selected",
    fields: ["execHost"],
  });
  const absent = await captureSessionEntryCurrentCheckAsyncInternal({
    agentId: scope.agentId,
    storePath: scope.storePath,
    env,
    sessionId: "missing",
  });
  try {
    expect(selected.entry?.execHost).toBe("node");
    expect(absent.entry).toBeUndefined();
    const selectedSource = await selected.source.prepareSessionSource();
    const absentSource = await absent.source.prepareSessionSource();
    replaceSessionEntrySync(scope, { ...initial, displayName: "Metadata edit" });
    await replaceSessionEntry(
      { ...scope, sessionKey: "agent:main:unrelated" },
      { sessionId: "unrelated", updatedAt: 2 },
    );
    const sql = observeHostDataSql();
    try {
      expect(() => selectedSource.assertCurrent()).not.toThrow();
      expect(() => absentSource.assertCurrent()).not.toThrow();
      await expect(selected.isCurrent()).resolves.toBe(true);
      await expect(absent.isCurrent()).resolves.toBe(true);
      expect(sql.queries).toEqual([]);
    } finally {
      sql.restore();
    }
    await patchSessionEntryCore(scope, () => ({ execHost: "gateway" }), {
      skipMaintenance: true,
    });
    expect(() => selectedSource.assertCurrent()).toThrow("selected session changed");
    await expect(selected.assertCurrent()).rejects.toThrow("selected session changed");
    absent.release();
    expect(() => absentSource.assertCurrent()).toThrow("selected session changed");
  } finally {
    selected.release();
    absent.release();
  }
});

const conversationAddress = {
  channel: "slack",
  accountId: "default",
  kind: "channel" as const,
  peerId: "channel:C_SYNTHETIC",
};

function conversationEntry(sessionId: string, updatedAt: number): InternalSessionEntry {
  return {
    sessionId,
    updatedAt,
    chatType: "channel" as const,
    delivery: normalizeSessionDeliveryState({
      context: {
        channel: conversationAddress.channel,
        accountId: conversationAddress.accountId,
        to: conversationAddress.peerId,
      },
    }),
  };
}

type CurrentCheck = Awaited<ReturnType<typeof captureSessionEntryCurrentCheckAsyncInternal>>;

function expectConversationCurrentWithoutSql(check: CurrentCheck, current: boolean) {
  withoutHostIo(() => {
    if (current) {
      expect(() => check.source()).not.toThrow();
    } else {
      expect(() => check.source()).toThrow("selected session changed");
    }
  });
}

it.each([true, false])(
  "publishes current conversation ownership through worker writes (matchGeneration=%s)",
  async (matchGeneration) => {
    const scope = makeScope("conversation-current-worker-", "agent:main:chosen");
    const competitor = { ...scope, sessionKey: "agent:main:competitor" };
    await replaceSessionEntry(scope, conversationEntry("chosen", 10));
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      ...scope,
      matchGeneration,
      alternatives: [{ conversations: [{ ...conversationAddress, sessionKey: scope.sessionKey }] }],
    });
    try {
      expectConversationCurrentWithoutSql(check, true);
      await replaceSessionEntry(
        { ...scope, sessionKey: "agent:main:unrelated" },
        { sessionId: "unrelated", updatedAt: 50 },
      );
      expectConversationCurrentWithoutSql(check, true);

      // Another node can win the route while the selected entry stays byte-identical.
      await replaceSessionEntry(competitor, conversationEntry("competitor", 20));
      expectConversationCurrentWithoutSql(check, false);
      await expect(check.isCurrent()).resolves.toBe(false);
      await deleteSessionEntryLifecycle({
        ...competitor,
        target: { canonicalKey: competitor.sessionKey, storeKeys: [competitor.sessionKey] },
        archiveTranscript: false,
      });
      // Deleting the winner exposes the older candidate; retaining only the winner loses it.
      expectConversationCurrentWithoutSql(check, true);

      await replaceSessionEntry(scope, conversationEntry("replacement", 30));
      expectConversationCurrentWithoutSql(check, !matchGeneration);
      await expect(check.isCurrent()).resolves.toBe(!matchGeneration);
    } finally {
      check.release();
    }
  },
);

it("keeps tentative conversation authority local to native commit and rollback", async () => {
  const scope = makeScope("conversation-current-rollback-", "agent:main:chosen");
  const { env } = scope;
  const competitor = { ...scope, sessionKey: "agent:main:competitor" };
  await replaceSessionEntry(scope, conversationEntry("chosen", 10));
  const check = await captureSessionEntryCurrentCheckAsyncInternal({
    ...scope,
    matchGeneration: false,
    alternatives: [{ conversations: [{ ...conversationAddress, sessionKey: scope.sessionKey }] }],
  });
  try {
    expectConversationCurrentWithoutSql(check, true);
    const rollback = new Error("Roll back the synthetic route");
    expect(() =>
      runOpenClawAgentWriteTransaction(
        () => {
          replaceSessionEntrySync(competitor, conversationEntry("competitor", 20));
          expectConversationCurrentWithoutSql(check, false);
          throw rollback;
        },
        { agentId: scope.agentId, path: scope.storePath, env },
      ),
    ).toThrow(rollback);
    expectConversationCurrentWithoutSql(check, true);
    replaceSessionEntrySync(competitor, conversationEntry("competitor", 20));
    expectConversationCurrentWithoutSql(check, false);
  } finally {
    check.release();
  }
});

it("revokes cold conversation authority when its database reader is retired", async () => {
  const scope = makeScope("conversation-current-retirement-", "agent:main:chosen");
  await replaceSessionEntry(scope, conversationEntry("chosen", 10));
  await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
  const check = await captureSessionEntryCurrentCheckAsyncInternal({
    ...scope,
    matchGeneration: false,
    alternatives: [{ conversations: [{ ...conversationAddress, sessionKey: scope.sessionKey }] }],
  });
  try {
    expectConversationCurrentWithoutSql(check, true);
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    expectConversationCurrentWithoutSql(check, false);
  } finally {
    check.release();
  }
});

it("keeps prepared same-store conversation authority current without path polling", async () => {
  const scope = makeScope("conversation-current-no-polling-", "agent:main:chosen");
  await replaceSessionEntry(scope, conversationEntry("chosen", 10));
  let hostActive = true;
  let alternativeActive = true;
  const capture = () =>
    captureSessionEntryCurrentCheckAsyncInternal({
      ...scope,
      isActive: () => hostActive,
      alternatives: [
        {
          isActive: () => alternativeActive,
          conversations: [{ ...conversationAddress, sessionKey: scope.sessionKey }],
        },
      ],
    });
  const active = await capture();
  const prepared = await active.source.prepareSessionSource();
  const retired = await capture();
  const retiredPrepared = await retired.source.prepareSessionSource();
  try {
    expect(active.source.nativeSource).toBeFalsy();
    const sql = observeHostDataSql();
    const stat = vi.spyOn(fs, "statSync");
    const realpath = vi.spyOn(fs.realpathSync, "native");
    try {
      for (let i = 0; i < 5; i += 1) {
        expect(() => prepared.assertCurrent()).not.toThrow();
      }
      expect(sql.queries).toEqual([]);
      expect(stat).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      realpath.mockRestore();
      sql.restore();
    }
    expect(() => active.source()).not.toThrow();
    await expect(active.isCurrent()).resolves.toBe(true);

    alternativeActive = false;
    expect(() => prepared.assertCurrent()).toThrow("selected session changed");
    await expect(active.isCurrent()).resolves.toBe(false);
    alternativeActive = true;
    expect(() => prepared.assertCurrent()).not.toThrow();

    hostActive = false;
    expect(() => prepared.assertCurrent()).toThrow("selected session changed");
    await expect(active.isCurrent()).resolves.toBe(false);
    hostActive = true;

    active.release();
    expect(() => prepared.assertCurrent()).toThrow("selected session changed");
    await expect(active.isCurrent()).resolves.toBe(false);

    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    expect(() => retiredPrepared.assertCurrent()).toThrow(/revoked|selected session changed/i);
    await expect(retired.isCurrent()).resolves.toBe(false);
  } finally {
    await prepared.release?.();
    await retiredPrepared.release?.();
    active.release();
    retired.release();
  }
});

it("refuses source preparation when a same-store symlink alias is repointed", async () => {
  const root = tempDirs.make("conversation-current-repointed-alias-");
  const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const firstDir = path.join(root, "first");
  const secondDir = path.join(root, "second");
  const convAliasDir = path.join(root, "conv-alias");
  const scopeAliasDir = path.join(root, "scope-alias");
  fs.mkdirSync(firstDir, { recursive: true });
  fs.mkdirSync(secondDir, { recursive: true });
  const firstStore = path.join(firstDir, "sessions.sqlite");
  const secondStore = path.join(secondDir, "sessions.sqlite");
  const sessionKey = "agent:main:chosen";
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: firstStore, env },
    conversationEntry("chosen-1", 10),
  );
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: secondStore, env },
    conversationEntry("chosen-2", 10),
  );
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(firstDir, convAliasDir, linkType);
  fs.symlinkSync(firstDir, scopeAliasDir, linkType);
  const convAliasCheck = await captureSessionEntryCurrentCheckAsyncInternal({
    agentId: "main",
    sessionKey,
    storePath: firstStore,
    env,
    matchGeneration: false,
    alternatives: [
      {
        conversations: [
          {
            ...conversationAddress,
            storePath: path.join(convAliasDir, "sessions.sqlite"),
            sessionKey,
          },
        ],
      },
    ],
  });
  const scopeAliasCheck = await captureSessionEntryCurrentCheckAsyncInternal({
    agentId: "main",
    sessionKey,
    storePath: path.join(scopeAliasDir, "sessions.sqlite"),
    env,
    matchGeneration: false,
    alternatives: [{ conversations: [{ ...conversationAddress, sessionKey }] }],
  });
  try {
    expect(convAliasCheck.source.nativeSource).toBeFalsy();
    expect(scopeAliasCheck.source.nativeSource).toBeFalsy();
    const initialPrepared = await convAliasCheck.source.prepareSessionSource();
    const stat = vi.spyOn(fs, "statSync");
    const realpath = vi.spyOn(fs.realpathSync, "native");
    try {
      expect(() => initialPrepared.assertCurrent()).not.toThrow();
      expect(stat).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      realpath.mockRestore();
      await initialPrepared.release?.();
    }

    fs.unlinkSync(convAliasDir);
    fs.symlinkSync(secondDir, convAliasDir, linkType);
    fs.unlinkSync(scopeAliasDir);
    fs.symlinkSync(secondDir, scopeAliasDir, linkType);

    for (const check of [convAliasCheck, scopeAliasCheck]) {
      expect(() => check.source()).toThrow("selected session changed");
      await expect(check.isCurrent()).resolves.toBe(false);
      expect(() => check.source.assertScopeCurrent()).toThrow("selected session changed");
      await expect(check.source.prepareSessionSource()).rejects.toThrow("selected session changed");
      await expect(
        patchSessionEntryCore(
          { agentId: "main", sessionKey, storePath: firstStore, env },
          () => ({ displayName: "Must not persist" }),
          { workerGuard: { source: check.source }, skipMaintenance: true },
        ),
      ).rejects.toThrow("selected session changed");
    }
  } finally {
    convAliasCheck.release();
    scopeAliasCheck.release();
  }
});

it.each(["conversation alias", "scope alias"] as const)(
  "refuses a guarded same-store conversation write when a %s is repointed during preparation",
  async (aliasKind) => {
    const root = tempDirs.make("conversation-current-callback-alias-");
    const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
    const firstDir = path.join(root, "first");
    const secondDir = path.join(root, "second");
    const aliasDir = path.join(root, "alias");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    const firstStore = path.join(firstDir, "sessions.sqlite");
    const secondStore = path.join(secondDir, "sessions.sqlite");
    const aliasStore = path.join(aliasDir, "sessions.sqlite");
    const sessionKey = "agent:main:chosen";
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: firstStore, env },
      conversationEntry("chosen-1", 10),
    );
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: secondStore, env },
      conversationEntry("chosen-2", 10),
    );
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(firstDir, aliasDir, linkType);
    const firstDb = openOpenClawAgentDatabase({ agentId: "main", path: firstStore, env });
    const secondDb = openOpenClawAgentDatabase({ agentId: "main", path: secondStore, env });
    const beforeEntries = [firstDb, secondDb].map((opened) => {
      const row = opened.db
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(sessionKey);
      expect(typeof row?.entry_json).toBe("string");
      return row?.entry_json;
    });
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId: "main",
      sessionKey,
      storePath: aliasKind === "scope alias" ? aliasStore : firstStore,
      env,
      matchGeneration: false,
      alternatives: [
        {
          conversations: [
            {
              ...conversationAddress,
              ...(aliasKind === "conversation alias" ? { storePath: aliasStore } : {}),
              sessionKey,
            },
          ],
        },
      ],
    });
    try {
      expect(check.source.nativeSource).toBeFalsy();
      let repointed = false;
      await expect(
        patchSessionEntryCore(
          { agentId: "main", sessionKey, storePath: firstStore, env },
          async () => {
            fs.unlinkSync(aliasDir);
            fs.symlinkSync(secondDir, aliasDir, linkType);
            repointed = true;
            await Promise.resolve();
            return { displayName: "Must not persist" };
          },
          { workerGuard: { source: check.source }, skipMaintenance: true },
        ),
      ).rejects.toThrow(/custody|identity|target changed|selected session changed/i);
      expect(repointed).toBe(true);
      for (const [index, opened] of [firstDb, secondDb].entries()) {
        const row = opened.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(sessionKey);
        expect(row?.entry_json).toBe(beforeEntries[index]);
      }
    } finally {
      check.release();
    }
  },
);

it.each([
  { aliasKind: "conversation alias", writer: "locked transcript append" },
  { aliasKind: "scope alias", writer: "locked transcript append" },
  { aliasKind: "conversation alias", writer: "session turn" },
  { aliasKind: "scope alias", writer: "session turn" },
] as const)(
  "refuses $writer when a fresh-source $aliasKind is repointed at final commit admission",
  async ({ aliasKind, writer }) => {
    const root = tempDirs.make("conversation-current-commit-window-");
    const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
    const firstDir = path.join(root, "first");
    const secondDir = path.join(root, "second");
    const aliasDir = path.join(root, "alias");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    const firstStore = path.join(firstDir, "sessions.sqlite");
    const secondStore = path.join(secondDir, "sessions.sqlite");
    const aliasStore = path.join(aliasDir, "sessions.sqlite");
    const sessionKey = "agent:main:chosen";
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: firstStore, env },
      conversationEntry("chosen-1", 10),
    );
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: secondStore, env },
      conversationEntry("chosen-2", 10),
    );
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(firstDir, aliasDir, linkType);
    const firstDb = openOpenClawAgentDatabase({ agentId: "main", path: firstStore, env });
    const secondDb = openOpenClawAgentDatabase({ agentId: "main", path: secondStore, env });
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId: "main",
      sessionKey,
      storePath: aliasKind === "scope alias" ? aliasStore : firstStore,
      env,
      matchGeneration: false,
      alternatives: [
        {
          conversations: [
            {
              ...conversationAddress,
              ...(aliasKind === "conversation alias" ? { storePath: aliasStore } : {}),
              sessionKey,
            },
          ],
        },
      ],
    });
    const writeScope = {
      agentId: "main",
      sessionId: "chosen-1",
      sessionKey,
      storePath: firstStore,
      env,
    };
    const readEntryRows = (opened: typeof firstDb) =>
      opened.db
        .prepare("SELECT session_key, entry_json FROM session_nodes WHERE session_key = ?")
        .all(sessionKey);
    const firstEntriesBefore = readEntryRows(firstDb);
    const secondEntriesBefore = readEntryRows(secondDb);
    let reachedCommit = false;
    const admissionSpy = probe.admission(admission, (request, grant, callback) => {
      if (request.stage === "commit" && !reachedCommit) {
        fs.unlinkSync(aliasDir);
        fs.symlinkSync(secondDir, aliasDir, linkType);
        reachedCommit = true;
      }
      callback(request, grant);
    });
    try {
      expect(check.source.nativeSource).toBeFalsy();
      const write =
        writer === "locked transcript append"
          ? withTranscriptWriteSequence(writeScope, (locked) =>
              locked.appendMessage({
                eventId: "commit-window-repoint",
                message: { role: "assistant", content: "Must not persist at commit" },
                preparation: {
                  source: check.source,
                  prepareMessage: async (message) => message,
                },
              }),
            )
          : appendExpectedSessionTranscriptTurn(writeScope, {
              expectedSessionId: "chosen-1",
              sessionFile: "synthetic-session.jsonl",
              touchSessionEntry: true,
              messages: [
                {
                  eventId: "commit-window-turn-repoint",
                  message: { role: "assistant", content: "Must not persist at commit" },
                  workerPreparation: { beforeFreshMessageCommit: check.source },
                },
              ],
            });
      await expect(write).rejects.toThrow(
        /custody|identity|target changed|selected session changed/i,
      );
      expect(reachedCommit).toBe(true);
      for (const [opened, sessionId] of [
        [firstDb, "chosen-1"],
        [secondDb, "chosen-2"],
      ] as const) {
        const events = opened.db
          .prepare("SELECT event_json FROM transcript_events WHERE session_id = ?")
          .all(sessionId);
        expect(events).toEqual([]);
      }
      expect(readEntryRows(firstDb)).toEqual(firstEntriesBefore);
      expect(readEntryRows(secondDb)).toEqual(secondEntriesBefore);
    } finally {
      admissionSpy.mockRestore();
      check.release();
    }
  },
);

it.each(["conversation alias", "scope alias"] as const)(
  "refuses a guarded transcript append when a %s is repointed during preparation",
  async (aliasKind) => {
    const root = tempDirs.make("conversation-current-transcript-alias-");
    const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
    const firstDir = path.join(root, "first");
    const secondDir = path.join(root, "second");
    const aliasDir = path.join(root, "alias");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    const firstStore = path.join(firstDir, "sessions.sqlite");
    const secondStore = path.join(secondDir, "sessions.sqlite");
    const aliasStore = path.join(aliasDir, "sessions.sqlite");
    const sessionKey = "agent:main:chosen";
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: firstStore, env },
      conversationEntry("chosen-1", 10),
    );
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: secondStore, env },
      conversationEntry("chosen-2", 10),
    );
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(firstDir, aliasDir, linkType);
    const firstDb = openOpenClawAgentDatabase({ agentId: "main", path: firstStore, env });
    const secondDb = openOpenClawAgentDatabase({ agentId: "main", path: secondStore, env });
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId: "main",
      sessionKey,
      storePath: aliasKind === "scope alias" ? aliasStore : firstStore,
      env,
      matchGeneration: false,
      alternatives: [
        {
          conversations: [
            {
              ...conversationAddress,
              ...(aliasKind === "conversation alias" ? { storePath: aliasStore } : {}),
              sessionKey,
            },
          ],
        },
      ],
    });
    const writeScope = {
      agentId: "main",
      sessionId: "chosen-1",
      sessionKey,
      storePath: firstStore,
      env,
    };
    try {
      expect(check.source.nativeSource).toBeFalsy();
      const intact = await withTranscriptWriteSequence(writeScope, (locked) =>
        locked.appendMessage({
          eventId: "intact-alias",
          message: { role: "assistant", content: "Intact alias persisted" },
          preparation: {
            source: check.source,
            prepareMessage: async (message) => message,
          },
        }),
      );
      expect(intact).toMatchObject({ appended: true, messageId: "intact-alias" });

      let repointed = false;
      await expect(
        withTranscriptWriteSequence(writeScope, (locked) =>
          locked.appendMessage({
            eventId: "repointed-alias",
            message: { role: "assistant", content: "Must not persist" },
            preparation: {
              source: check.source,
              prepareMessage: async (message) => {
                fs.unlinkSync(aliasDir);
                fs.symlinkSync(secondDir, aliasDir, linkType);
                repointed = true;
                await Promise.resolve();
                return message;
              },
            },
          }),
        ),
      ).rejects.toThrow(/custody|identity|target changed|selected session changed/i);
      expect(repointed).toBe(true);
      const firstEvents = firstDb.db
        .prepare("SELECT event_json FROM transcript_events WHERE session_id = ?")
        .all("chosen-1")
        .map((row) => String(row.event_json));
      const secondEvents = secondDb.db
        .prepare("SELECT event_json FROM transcript_events WHERE session_id = ?")
        .all("chosen-2")
        .map((row) => String(row.event_json));
      expect(firstEvents.some((json) => json.includes("Intact alias persisted"))).toBe(true);
      expect(firstEvents.some((json) => json.includes("Must not persist"))).toBe(false);
      expect(secondEvents).toEqual([]);
    } finally {
      check.release();
    }
  },
);

it("refuses an owned-source transcript append when a conversation alias is repointed before commit", async () => {
  const root = tempDirs.make("conversation-current-owned-transcript-alias-");
  const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const firstDir = path.join(root, "first");
  const secondDir = path.join(root, "second");
  const aliasDir = path.join(root, "alias");
  fs.mkdirSync(firstDir, { recursive: true });
  fs.mkdirSync(secondDir, { recursive: true });
  const firstStore = path.join(firstDir, "sessions.sqlite");
  const secondStore = path.join(secondDir, "sessions.sqlite");
  const aliasStore = path.join(aliasDir, "sessions.sqlite");
  const sessionKey = "agent:main:chosen";
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: firstStore, env },
    conversationEntry("chosen-1", 10),
  );
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: secondStore, env },
    conversationEntry("chosen-2", 10),
  );
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(firstDir, aliasDir, linkType);
  const firstDb = openOpenClawAgentDatabase({ agentId: "main", path: firstStore, env });
  const secondDb = openOpenClawAgentDatabase({ agentId: "main", path: secondStore, env });
  const check = await captureSessionEntryCurrentCheckAsyncInternal({
    agentId: "main",
    sessionKey,
    storePath: firstStore,
    env,
    matchGeneration: false,
    alternatives: [
      {
        conversations: [{ ...conversationAddress, storePath: aliasStore, sessionKey }],
      },
    ],
  });
  const writeScope = {
    agentId: "main",
    sessionId: "chosen-1",
    sessionKey,
    storePath: firstStore,
    env,
  };
  try {
    expect(check.source.nativeSource).toBeFalsy();
    let repointed = false;
    await expect(
      withSessionTranscriptWriteAssertion(writeScope, check.source, () =>
        withTranscriptWriteSequence(writeScope, (locked) =>
          locked.appendMessage({
            eventId: "owned-repointed-alias",
            message: { role: "assistant", content: "Owned must not persist" },
            preparation: {
              prepareMessage: async (message) => {
                fs.unlinkSync(aliasDir);
                fs.symlinkSync(secondDir, aliasDir, linkType);
                repointed = true;
                await Promise.resolve();
                return message;
              },
            },
          }),
        ),
      ),
    ).rejects.toThrow(/custody|identity|target changed|selected session changed/i);
    expect(repointed).toBe(true);
    for (const [opened, sessionId] of [
      [firstDb, "chosen-1"],
      [secondDb, "chosen-2"],
    ] as const) {
      const rows = opened.db
        .prepare("SELECT event_json FROM transcript_events WHERE session_id = ?")
        .all(sessionId);
      expect(rows).toEqual([]);
    }
  } finally {
    check.release();
  }
});

it.skipIf(process.platform === "win32").each(["before preparation", "during preparation"] as const)(
  "refuses a guarded same-store conversation write after database replacement %s",
  async (phase) => {
    const scope = makeScope("conversation-current-replacement-", "agent:main:chosen");
    const original = conversationEntry("chosen", 10);
    replaceSessionEntrySync(scope, original);
    const foreignPath = path.join(path.dirname(scope.storePath), "foreign.sqlite");
    const originalPath = path.join(path.dirname(scope.storePath), "original.sqlite");
    replaceSessionEntrySync(
      { ...scope, storePath: foreignPath },
      { ...original, label: "foreign" },
    );
    const database = openOpenClawAgentDatabase({
      agentId: scope.agentId,
      path: scope.storePath,
      env: scope.env,
    });
    const foreign = openOpenClawAgentDatabase({
      agentId: scope.agentId,
      path: foreignPath,
      env: scope.env,
    });
    const beforeEntries = [database, foreign].map((opened) => {
      const row = opened.db
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(scope.sessionKey);
      expect(typeof row?.entry_json).toBe("string");
      return row?.entry_json;
    });
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      ...scope,
      alternatives: [{ conversations: [{ ...conversationAddress, sessionKey: scope.sessionKey }] }],
    });
    let replaced = false;
    const replace = () => {
      fs.renameSync(scope.storePath, originalPath);
      fs.renameSync(foreignPath, scope.storePath);
      replaced = true;
    };
    try {
      expect(check.source.nativeSource).toBeFalsy();
      if (phase === "before preparation") {
        replace();
      }
      await expect(
        patchSessionEntryCore(
          scope,
          async () => {
            if (!replaced) {
              replace();
            }
            await Promise.resolve();
            return { label: "must not persist" };
          },
          { workerGuard: { source: check.source }, skipMaintenance: true },
        ),
      ).rejects.toThrow(/identity|target changed|selected session changed/i);
      expect(replaced).toBe(true);
      for (const [index, opened] of [database, foreign].entries()) {
        const row = opened.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(scope.sessionKey);
        expect(row?.entry_json).toBe(beforeEntries[index]);
      }
    } finally {
      check.release();
      if (replaced) {
        fs.renameSync(scope.storePath, foreignPath);
        fs.renameSync(originalPath, scope.storePath);
      }
    }
  },
);

it.each([
  { existing: false, native: false },
  { existing: true, native: false },
  { existing: false, native: true },
])(
  "isolates foreign conversation absence (existing store=$existing, native=$native)",
  async ({ existing, native }) => {
    const scope = makeScope("conversation-current-stores-", "agent:main:chosen");
    const { env } = scope;
    const foreign = {
      agentId: "other",
      sessionKey: "agent:other:foreign",
      storePath: resolveOpenClawAgentSqlitePath({ agentId: "other", env }),
      env,
    };
    await replaceSessionEntry(scope, conversationEntry("chosen", 10));
    if (existing) {
      await replaceSessionEntry(foreign, { sessionId: "foreign", updatedAt: 10 });
    } else {
      expect(fs.existsSync(foreign.storePath)).toBe(false);
    }
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      ...scope,
      alternatives: [
        {
          conversations: [
            { ...conversationAddress, sessionKey: scope.sessionKey },
            {
              ...conversationAddress,
              agentId: foreign.agentId,
              storePath: foreign.storePath,
              sessionKey: null,
            },
          ],
        },
      ],
    });
    const { conversationRef } = buildConversationIdentity({
      ...conversationAddress,
      deliveryTarget: conversationAddress.peerId,
    })!;
    const binding = await captureConversationBindingFacts(foreign, [conversationRef]);
    const assertBinding = (expected: string | null) => {
      const sql = observeMainThreadSql();
      try {
        expect(binding.currentSessionKey(conversationRef)).toBe(expected);
        expect(sql.count()).toBe(0);
      } finally {
        sql.restore();
      }
    };
    try {
      assertBinding(null);
      expectConversationCurrentWithoutSql(check, true);
      await replaceSessionEntry(scope, {
        ...conversationEntry("chosen", 20),
        displayName: "Updated",
      });
      assertBinding(null);
      expectConversationCurrentWithoutSql(check, true);
      if (native) {
        const rollback = new Error("roll back first foreign conversation");
        expect(() =>
          runOpenClawAgentWriteTransaction(
            () => {
              replaceSessionEntrySync(foreign, conversationEntry("foreign", 30));
              assertBinding(foreign.sessionKey);
              throw rollback;
            },
            { agentId: foreign.agentId, path: foreign.storePath, env },
          ),
        ).toThrow(rollback);
        assertBinding(null);
        replaceSessionEntrySync(foreign, conversationEntry("foreign", 30));
      } else {
        await replaceSessionEntry(foreign, conversationEntry("foreign", 30));
      }
      // Exercise the publication owner directly, without platform path-currentness guards.
      assertBinding(foreign.sessionKey);
      expectConversationCurrentWithoutSql(check, false);
      await expect(check.isCurrent()).resolves.toBe(false);
    } finally {
      binding.release();
      check.release();
    }
  },
);

it("matches an absent conversation capture key to the writer receipt canonicalPath", async () => {
  const scope = makeScope("conversation-canonical-capture-", "agent:main:canonical-capture");
  const { conversationRef } = buildConversationIdentity({
    ...conversationAddress,
    deliveryTarget: conversationAddress.peerId,
  })!;
  const capturePath = path.relative(process.cwd(), scope.storePath);
  const captureKey = resolveDatabasePathKey(capturePath);
  expect(capturePath).not.toBe(captureKey);
  expect(fs.existsSync(scope.storePath)).toBe(false);
  const binding = retainConversationBindingFacts([conversationRef], capturePath);
  binding.acknowledge({ catalogues: [], associations: [], windows: [], nodes: [] });
  const receiptPaths: string[] = [];
  const unsubscribe = conversationPublication.subscribe((receipt) => {
    receiptPaths.push(receipt.source.canonicalPath);
  });
  try {
    expect(binding.currentSessionKey(conversationRef)).toBeNull();
    await replaceSessionEntry(scope, conversationEntry("canonical-capture", 10));
    expect(receiptPaths).toContain(captureKey);
    withoutHostIo(() => {
      expect(binding.currentSessionKey(conversationRef)).toBe(scope.sessionKey);
    });
  } finally {
    unsubscribe();
    binding.release();
  }
});

it("refuses an absent-store capture during receipt-less publication through a directory alias", () => {
  const root = tempDirs.make("conversation-pending-alias-");
  const directory = path.join(root, "store");
  const alias = path.join(root, "alias");
  fs.mkdirSync(directory);
  fs.symlinkSync(directory, alias, "junction");
  const databasePath = path.join(alias, "agent.sqlite");
  const canonicalPath = resolveDatabasePathKey(databasePath);
  expect(databasePath).not.toBe(canonicalPath);
  expect(fs.existsSync(databasePath)).toBe(false);
  const publication = retainConversationWorkerPublication("file:1:2", databasePath);
  publication.begin();
  const binding = retainConversationBindingFacts(["pending-conversation"], canonicalPath);
  binding.acknowledge({ catalogues: [], associations: [], windows: [], nodes: [] });
  const sql = observeMainThreadSql();
  try {
    expect(() => binding.currentSessionKey("pending-conversation")).toThrow(
      "Conversation binding publication is unavailable",
    );
    publication.settle([], true);
    expect(() => binding.currentSessionKey("pending-conversation")).toThrow(
      "Conversation binding publication is unavailable",
    );
    sql.expectIdle();
  } finally {
    publication.settle();
    binding.release();
    sql.restore();
  }
});
