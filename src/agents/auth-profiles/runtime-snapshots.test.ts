import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { openSqliteReadOnlyDatabase } from "../../infra/sqlite-snapshot-source.js";
import {
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../../state/agent-database-admission.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { resolveAgentDir } from "../agent-scope-config.js";
import * as authProfileClone from "./clone.js";
import { createApiKeyCredential } from "./credential-fixtures.test-support.js";
import { noteCommittedSharedAuthStoreOwnership } from "./path-resolve.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import {
  getPreparedRuntimeAuthMaterializations as getMaterializations,
  recordRuntimeAuthMaterialization as recordMaterialization,
  runtimeAuthMaterializationChanges,
  revokeRuntimeAuthMaterializations as revokeMaterializations,
} from "./runtime-materializations.js";
import {
  createPreparedRuntimeAuthProfileUsageReader as createUsageReader,
  getOwnedRuntimeAuthProfileStoreSnapshotAtDatabasePath as getOwnedSnapshot,
  restoreOwnedRuntimeAuthProfileStoreSnapshot as restoreOwnedSnapshot,
  clearRuntimeAuthProfileStoreSnapshotCore as clearSnapshot,
  clearRuntimeAuthProfileStoreSnapshots as clearSnapshots,
  getPreparedRuntimeAuthProfileStoreSnapshotCore as getPreparedSnapshot,
  prepareRuntimeAuthProfileStoreSnapshotReader as prepareSnapshotReader,
  getRuntimeAuthProfileStoreSnapshotCore as getSnapshot,
  getRuntimeAuthProfileStoreMetadataRevision as getMetadataRevision,
  getRuntimeAuthProfileStoreCatalogRevision as getCatalogRevision,
  getRuntimeAuthProfileStoreSnapshotRevision as getSnapshotRevision,
  noteRuntimeAuthProfileStorePersistedMutation as notePersistedMutation,
  registerRuntimeAuthProfileStoreMutationListener as onStoreMutation,
  replaceRuntimeAuthProfileStoreSnapshots as replaceSnapshots,
  replaceOwnedRuntimeAuthProfileStoreSnapshots as replaceOwnedSnapshots,
  setRuntimeAuthProfileStoreSnapshot as setSnapshot,
} from "./runtime-snapshots.js";
import { createSnapshotStore as createStore, testing } from "./runtime-snapshots.test-support.js";
import { acquireAuthProfileReadDatabase } from "./sqlite-read-pool.js";
import * as sqlite from "./sqlite.js";
import { resolveAuthProfileDatabasePath } from "./sqlite.js";
import type { AuthProfileStore } from "./types.js";

const cleanups: Array<() => void> = [];
const publishMaterialization = runtimeAuthMaterializationChanges.onChange;
afterEach(() => {
  runtimeAuthMaterializationChanges.onChange = publishMaterialization;
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
  vi.restoreAllMocks();
  clearSnapshots();
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const agentDir = "/tmp/openclaw-auth-snapshot-agent";
const inheritedAuthDir = "/tmp/openclaw-auth-snapshot-inherited";
const acme = "acme:primary";
const track = (cleanup: () => void) => cleanups.push(cleanup);
function observeMaterializations(
  listener: NonNullable<typeof runtimeAuthMaterializationChanges.onChange>,
) {
  runtimeAuthMaterializationChanges.onChange = (event) => {
    publishMaterialization?.(event);
    listener(event);
  };
}
function apiStore(key: string, cooldownUntil = 20_000): AuthProfileStore {
  return {
    version: 1,
    profiles: { [acme]: createApiKeyCredential("acme", key) },
    usageStats: { [acme]: { cooldownUntil } },
  };
}
type Usage = AuthProfileStore["usageStats"];
function setUsage(store: AuthProfileStore, dir: string, usageStats: Usage) {
  setSnapshot({ ...store, usageStats }, dir);
}
function acquireReader(databasePath: string) {
  const reader = acquireAuthProfileReadDatabase(databasePath, openSqliteReadOnlyDatabase);
  expect(reader.status).toBe("readable");
  if (reader.status !== "readable") {
    throw new Error("Expected a pooled auth reader");
  }
  return reader.db;
}
function withProfile(store: AuthProfileStore, id: string, provider: string, key: string) {
  return { ...store, profiles: { ...store.profiles, [id]: createApiKeyCredential(provider, key) } };
}

const materialization = {
  provider: "openai",
  modelId: "model",
  modelApi: "openai-chatgpt-responses",
  modelBaseUrl: "https://chatgpt.com/backend-api/codex",
  requestTransportOverrides: "none",
  authMode: "oauth",
  runtimeOwnerId: "codex",
} as const;

describe("runtime auth profile snapshots", () => {
  beforeEach(() => void prepareSharedAuthStoreOwnershipForNative());

  it("retires only the changed owner's reader until the runtime closes", () => {
    const readerDir = tempDirs.make("auth-snapshot-readers-");
    const databasePath = resolveAuthProfileDatabasePath(readerDir);
    {
      using database = openNodeSqliteDatabase(databasePath);
      database.exec(
        "CREATE TABLE reader_fixture (value TEXT); INSERT INTO reader_fixture VALUES ('available')",
      );
    }
    setSnapshot(createStore("reader-owner"), readerDir);
    const reader = acquireReader(databasePath);
    const revision = getSnapshotRevision(readerDir);
    setUsage(createStore("reader-owner"), readerDir, { "openai:default": { lastUsed: 2 } });
    expect(getSnapshotRevision(readerDir)).not.toBe(revision);
    expect(reader.isOpen).toBe(true);
    clearSnapshot(path.join(readerDir, "unrelated"));
    expect(reader.isOpen).toBe(true);
    expect(reader.prepare("SELECT value FROM reader_fixture").get()).toEqual({
      value: "available",
    });

    clearSnapshot(readerDir);
    expect(reader.isOpen).toBe(false);
    const replacement = acquireReader(databasePath);
    clearSnapshots();
    expect(replacement.isOpen).toBe(false);
  });

  it("publishes inherited and local model auth facts without impersonating credential rotation", () => {
    const pluginStoreListener = vi.fn();
    const materializationListener = vi.fn();
    setSnapshot(createStore("materialized"), agentDir);
    track(onStoreMutation(pluginStoreListener));
    observeMaterializations(materializationListener);
    recordMaterialization(materialization);
    expect(materializationListener).toHaveBeenCalledWith({ affectsInheritedStores: true });
    materializationListener.mockClear();
    const facts = { ...materialization, authProfileId: "openai:default" };
    const input = { ...facts, agentDir };
    expect(recordMaterialization(input)).toBe(true);
    expect(recordMaterialization(input)).toBe(false);
    expect(getMaterializations(agentDir)).toEqual([facts]);
    expect(recordMaterialization({ ...input, modelId: "Model" })).toBe(true);
    recordMaterialization({ ...input, runtimeOwnerId: "other-harness" });
    const owner = { agentDir, provider: "openai", runtimeOwnerId: "codex" };
    expect(revokeMaterializations(owner)).toBe(true);
    expect(revokeMaterializations(owner)).toBe(false);
    expect(getMaterializations(agentDir)).toEqual([
      expect.objectContaining({ runtimeOwnerId: "other-harness", modelId: "model" }),
    ]);
    expect(materializationListener).toHaveBeenCalledTimes(4);
    expect(pluginStoreListener).not.toHaveBeenCalled();

    recordMaterialization(input);

    setSnapshot(createStore("replaced"), agentDir);
    expect(getMaterializations(agentDir)).toEqual([]);
    expect(pluginStoreListener).toHaveBeenCalledOnce();
  });

  it("keeps metadata stable while replace publishes bookkeeping for rollback readers", () => {
    const store = createStore("metadata");
    setSnapshot(store, agentDir);
    const metadataRevision = getMetadataRevision(agentDir);
    const missingRevision = getMetadataRevision("/tmp/absent-auth-owner");
    const snapshotRevision = getSnapshotRevision(agentDir);
    const listener = vi.fn();
    track(onStoreMutation(listener));
    const next = {
      ...store,
      runtimeInheritsMainState: true,
      runtimeExternalProfileIds: [],
      runtimeExternalProfileIdsAuthoritative: true,
      lastGood: { openai: "openai:default" },
      usageStats: {
        "openai:default": {
          lastUsed: 2,
          errorCount: 2,
          failureCounts: { timeout: 2 },
          lastFailureAt: 2,
          lastProbeAt: 2,
        },
      },
    };
    replaceSnapshots([{ agentDir, store: next }]);
    expect(getSnapshot(agentDir)).toEqual(next);
    expect(getSnapshotRevision(agentDir)).toBeGreaterThan(snapshotRevision);
    expect(getMetadataRevision(agentDir)).toBe(metadataRevision);
    expect(getMetadataRevision("/tmp/absent-auth-owner")).toBe(missingRevision);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each(["set", "replace"] as const)(
    "classifies %s availability separately from catalog identity",
    (operation) => {
      const store = apiStore("synthetic");
      setSnapshot(store, agentDir);
      const listener = vi.fn();
      track(onStoreMutation(listener));
      const publish = (next: AuthProfileStore) =>
        operation === "set"
          ? setSnapshot(next, agentDir)
          : replaceSnapshots([{ agentDir, store: next }]);
      const catalogRevision = getCatalogRevision(agentDir);
      const metadataRevision = getMetadataRevision(agentDir);
      const availabilityChanges: AuthProfileStore["usageStats"][] = [
        { [acme]: { cooldownUntil: 30_000, cooldownReason: "rate_limit" as const } },
        { [acme]: { blockedUntil: 40_000, blockedModel: "model", blockedScope: "model" as const } },
        { [acme]: { disabledUntil: 50_000, disabledReason: "billing" as const } },
        {},
      ];
      for (const usageStats of availabilityChanges) {
        publish({ ...store, usageStats });
        expect(listener).toHaveBeenLastCalledWith({
          agentDir,
          affectsInheritedStores: false,
          profileSetChanged: false,
          availabilityOnly: true,
        });
        expect(getCatalogRevision(agentDir)).toBe(catalogRevision);
      }
      expect(getMetadataRevision(agentDir)).toBeGreaterThan(metadataRevision);
      for (const next of [
        { ...store, order: { acme: [acme] } },
        apiStore("rotated-synthetic"),
        withProfile(store, "acme:secondary", "acme", "second-synthetic"),
      ]) {
        const previous = getCatalogRevision(agentDir);
        publish(next);
        expect(listener).toHaveBeenLastCalledWith(
          expect.objectContaining({ availabilityOnly: false }),
        );
        expect(getCatalogRevision(agentDir)).toBeGreaterThan(previous);
      }
    },
  );

  it("keeps catalog revisions stable when availability churn exceeds the metadata revision bound", () => {
    const dirs = Array.from({ length: 257 }, (_, index) => `${agentDir}-${index}`);
    const store = apiStore("synthetic");
    for (const dir of dirs) {
      setSnapshot(store, dir);
    }
    const revisions = dirs.map(getCatalogRevision);
    for (const dir of dirs.slice(0, 3)) {
      setUsage(store, dir, {});
    }
    expect(dirs.map(getCatalogRevision)).toEqual(revisions);
  });

  it("bounds remembered revisions while refreshing a repeatedly cleared owner", () => {
    const root = tempDirs.make("auth-snapshot-revisions-");
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const metadataRevision = getMetadataRevision(first);
    const snapshotRevision = getSnapshotRevision(first);
    clearSnapshot(first);
    clearSnapshot(second);
    clearSnapshot(first);
    for (let index = 0; index < 255; index += 1) {
      clearSnapshot(path.join(root, `missing-${index}`));
    }
    expect(getMetadataRevision(first)).toBe(metadataRevision + 3);
    expect(getSnapshotRevision(first)).toBe(snapshotRevision + 3);
    expect(getMetadataRevision(second)).toBe(metadataRevision + 258);
    expect(getSnapshotRevision(second)).toBe(snapshotRevision + 258);
  });

  it.each(["replace", "remove"] as const)(
    "invalidates inherited runtimes after a shared-store %s publishes the complete roster",
    (operation) => {
      const sharedPath = "/tmp/openclaw-auth-publication/state/openclaw.sqlite";
      const agentPath = "/tmp/openclaw-auth-publication/agents/other/agent/openclaw-agent.sqlite";
      const entry = (databasePath: string, key: string) => ({
        databasePath,
        agentDir: path.dirname(databasePath),
        owner: {
          kind: "resolved" as const,
          sharedDatabasePath: sharedPath,
          location: "state-db" as const,
        },
        store: { version: 1, profiles: { [acme]: createApiKeyCredential("acme", key) } },
      });
      const shared = entry(sharedPath, "shared-not-real");
      const local = entry(agentPath, "local-not-real");
      replaceOwnedSnapshots([shared, local]);
      const nextLocal = entry(agentPath, "replacement-local-not-real");
      const nextShared =
        operation === "replace" ? entry(sharedPath, "replacement-shared-not-real") : undefined;
      const listener = vi.fn(() => {
        expect(getOwnedSnapshot(agentPath)?.store).toEqual(nextLocal.store);
        expect(getOwnedSnapshot(sharedPath)?.store).toEqual(nextShared?.store);
      });
      track(onStoreMutation(listener));
      replaceOwnedSnapshots(nextShared ? [nextShared, nextLocal] : [nextLocal]);
      expect(listener).toHaveBeenCalledExactlyOnceWith({
        affectsInheritedStores: true,
        profileSetChanged: operation === "remove",
        availabilityOnly: false,
      });
    },
  );

  it("retains the JSON clone contract for nested values without encoding credential bodies", () => {
    const nested = { value: "original" };
    const array: unknown[] = [undefined];
    array.length = 2;
    array.push(Number.NaN, Infinity, -0, nested);
    const store = {
      ...createStore("synthetic-access"),
      metadata: {
        absent: undefined,
        date: new Date("2026-01-01T00:00:00.000Z"),
        array,
        first: nested,
        second: nested,
        projected: { toJSON: (key: string) => ({ key }) },
        boxed: [Object(3), Object("string"), Object(false)],
        ...JSON.parse('{"__proto__":{"synthetic":true}}'),
      },
    };
    const stringify = vi.spyOn(JSON, "stringify");
    const cloned = authProfileClone.cloneAuthProfileStore(store);
    expect(stringify).not.toHaveBeenCalled();
    stringify.mockRestore();
    expect(cloned).toEqual({
      ...store,
      metadata: {
        date: "2026-01-01T00:00:00.000Z",
        array: [null, null, null, null, 0, { value: "original" }],
        first: { value: "original" },
        second: { value: "original" },
        projected: { key: "projected" },
        boxed: [3, "string", false],
        ["__proto__"]: { synthetic: true },
      },
    });
    expect(Object.getPrototypeOf(cloned.metadata)).toBe(Object.prototype);
    nested.value = "mutated";
    expect(cloned.metadata.first).toEqual({ value: "original" });
    expect(cloned.metadata.first).not.toBe(cloned.metadata.second);
  });

  it.each([Symbol("non-json")])("rejects non-JSON auth values %s", (value) => {
    expect(() =>
      authProfileClone.cloneAuthProfileStore({ ...createStore("synthetic"), value }),
    ).toThrow(TypeError);
  });

  it("rejects cycles without rejecting repeated JSON containers", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      authProfileClone.cloneAuthProfileStore({ ...createStore("synthetic"), circular }),
    ).toThrow(TypeError);
  });

  it("refreshes only owned usage while keeping frozen worker credentials and references", () => {
    const descriptor = {
      type: "token" as const,
      provider: "acme",
      tokenRef: { source: "env" as const, provider: "default", id: "ACME_TOKEN" },
    };
    const published: AuthProfileStore = {
      version: 1,
      profiles: { [acme]: descriptor },
      usageStats: { [acme]: { cooldownUntil: 20_000 } },
    };
    const worker = Object.freeze({
      ...published,
      profiles: Object.freeze({
        [acme]: Object.freeze({ ...descriptor, token: "resolved-not-real" }),
        "worker:external": Object.freeze(createApiKeyCredential("worker", "worker-not-real")),
      }),
      order: Object.freeze({ acme: [acme] }),
      lastGood: Object.freeze({ acme }),
      usageStats: Object.freeze({
        [acme]: Object.freeze({ cooldownUntil: 20_000 }),
        "worker:external": Object.freeze({ lastUsed: 7 }),
      }),
    });
    setSnapshot(published, agentDir);
    const read = createUsageReader(agentDir, agentDir);
    setUsage(published, agentDir, {});
    const cleared = read(worker);
    expect(cleared.usageStats).toEqual({ "worker:external": { lastUsed: 7 } });
    expect(cleared.profiles).toBe(worker.profiles);
    expect(cleared.order).toBe(worker.order);
    expect(cleared.lastGood).toBe(worker.lastGood);
    expect(worker.usageStats[acme]).toEqual({ cooldownUntil: 20_000 });

    const usage = { cooldownUntil: 30_000, failureCounts: { timeout: 2 } };
    const inlineId = "inline-api-key:acme";
    setUsage(published, agentDir, { [acme]: usage, [inlineId]: usage });
    const blocked = read(worker);
    expect(blocked.usageStats?.[acme]).toEqual(usage);
    expect(blocked.usageStats?.[inlineId]).toEqual(usage);
    expectDefined(blocked.usageStats?.[acme], "published usage").cooldownUntil = 99;
    expect(read(worker).usageStats?.[acme]?.cooldownUntil).toBe(30_000);
    expect(cleared.usageStats).toEqual({ "worker:external": { lastUsed: 7 } });
    setUsage(published, agentDir, {});
    expect(read(blocked).usageStats?.[inlineId]).toBeUndefined();
  });

  it("keeps usage with the captured physical owner and matching credential", () => {
    const siblingDir = "/tmp/openclaw-auth-catalog-sibling";
    const original = apiStore("owned-not-real");
    setSnapshot(original, agentDir);
    setUsage(original, siblingDir, {});
    const read = createUsageReader(agentDir, agentDir);
    expect(read(original)).toBe(original);
    setUsage(apiStore("replacement-not-real"), agentDir, {});
    expect(read(original)).toBe(original);
    const current = expectDefined(
      getOwnedSnapshot(resolveAuthProfileDatabasePath(agentDir)),
      "published physical owner",
    );
    restoreOwnedSnapshot(
      {
        ...current,
        store: { ...original, usageStats: {} },
        owner: { kind: "unresolved", scope: { stateDir: siblingDir, sharedMainDir: siblingDir } },
      },
      agentDir,
    );
    expect(read(original)).toBe(original);
    clearSnapshot(agentDir);
    expect(read(original)).toBe(original);
  });

  it.each([
    { change: "a renewed token", accountId: "account-1", visible: true },
    { change: "another account", accountId: "account-2", visible: false },
  ])("reads the current cooldown after $change: $visible", ({ accountId, visible }) => {
    const profileId = "test:primary";
    const store = (account: string, access: string): AuthProfileStore => ({
      version: 1,
      profiles: {
        [profileId]: {
          type: "oauth",
          provider: "test",
          accountId: account,
          access,
          refresh: `${access}-refresh`,
          expires: 1,
        },
      },
    });
    const worker = store("account-1", "before");
    setSnapshot(worker, agentDir);
    const read = createUsageReader(agentDir, agentDir);
    setUsage(store(accountId, "after"), agentDir, { [profileId]: { cooldownUntil: 30_000 } });
    const current = read(worker);
    expect(current.usageStats?.[profileId]?.cooldownUntil).toBe(visible ? 30_000 : undefined);
    expect(current.profiles).toBe(worker.profiles);
  });

  it("refreshes inherited usage without crossing an agent-local profile override", () => {
    const inherited = withProfile(
      apiStore("inherited-not-real"),
      "other:primary",
      "other",
      "other-not-real",
    );
    const local = apiStore("local-not-real", 30_000);
    setSnapshot(inherited, inheritedAuthDir);
    setSnapshot(local, agentDir);
    const worker = expectDefined(
      getPreparedSnapshot(agentDir, inheritedAuthDir),
      "effective catalog auth",
    );
    const read = createUsageReader(agentDir, inheritedAuthDir);
    setUsage(inherited, inheritedAuthDir, { "other:primary": { cooldownUntil: 40_000 } });
    expect(read(worker).usageStats).toEqual({
      [acme]: { cooldownUntil: 30_000 },
      "other:primary": { cooldownUntil: 40_000 },
    });
    expect(read(worker).profiles).toBe(worker.profiles);
    setSnapshot(inherited, inheritedAuthDir);
    setUsage(local, agentDir, {});
    expect(read(worker).usageStats?.[acme]).toBeUndefined();
  });

  it("merges inherited and agent prepared stores without persisted fallback", () => {
    setSnapshot(
      withProfile(createStore("inherited"), "anthropic:default", "anthropic", "inherited-key"),
      inheritedAuthDir,
    );
    setSnapshot(createStore("agent"), agentDir);

    const prepared = getPreparedSnapshot(agentDir, inheritedAuthDir);

    expect(prepared?.profiles).toMatchObject({
      "openai:default": { type: "oauth", provider: "openai", access: "agent" },
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "inherited-key" },
    });
    expect(getPreparedSnapshot("/tmp/missing-auth", "/tmp/also-missing-auth")).toBeUndefined();
  });

  it("reads the current local and inherited publications under the prepared owner's refusal", () => {
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    try {
      const root = tempDirs.make("prepared-auth-snapshot-reader-");
      setTestEnvValue("OPENCLAW_STATE_DIR", root);
      noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" });
      const localDir = resolveAgentDir(
        { agents: { entries: { child: { agentDir: path.join(root, "custom-auth-dir") } } } },
        "child",
      );
      const inheritedDir = path.join(root, "custom-inherited-dir");
      const inherited = vi.fn(() => inheritedDir);
      const resolveOwner = vi.spyOn(sqlite, "resolveAuthProfileDatabaseOwnerId");
      const read = prepareSnapshotReader(localDir, inherited, { ...process.env });
      expect.soft(resolveOwner).toHaveBeenCalledExactlyOnceWith(localDir);
      expect.soft(inherited).toHaveBeenCalledOnce();
      const credential = (id: string) => read()?.profiles[id];
      const profileId = "openai:default";
      setSnapshot(
        withProfile(createStore("legacy"), "anthropic:default", "anthropic", "legacy"),
        inheritedDir,
      );
      resolveOwner.mockClear();
      expect(credential(profileId)).toMatchObject({ access: "legacy" });
      expect(resolveOwner).not.toHaveBeenCalled();
      expect(inherited).toHaveBeenCalledOnce();
      setSnapshot(createStore("local"), localDir);
      const rollback = expectDefined(
        getOwnedSnapshot(resolveAuthProfileDatabasePath(localDir)),
        "local publication",
      );
      expect(credential(profileId)).toMatchObject({ access: "local" });
      expect(credential("anthropic:default")).toMatchObject({ key: "legacy" });

      recordAgentDatabaseAdmissions([
        createAgentDatabaseInspectionRefusal({
          agentId: "child",
          paths: [resolveAuthProfileDatabasePath(localDir)],
          reason: "synthetic refusal",
        }),
      ]);
      expect(read()).toBeUndefined();
      recordAgentDatabaseAdmissions([]);
      setSnapshot(createStore("refreshed"), localDir);
      expect(credential(profileId)).toMatchObject({ access: "refreshed" });
      restoreOwnedSnapshot(rollback, localDir);
      expect(credential(profileId)).toMatchObject({ access: "local" });

      noteCommittedSharedAuthStoreOwnership({ location: "state-db" });
      setSnapshot(withProfile(createStore("shared"), "anthropic:default", "anthropic", "state-db"));
      expect(credential(profileId)).toMatchObject({ access: "local" });
      expect(credential("anthropic:default")).toMatchObject({ key: "state-db" });
    } finally {
      recordAgentDatabaseAdmissions([]);
      env.restore();
    }
  });

  it("does not attribute shared order to an agent without its own snapshot", () => {
    setSnapshot(
      { ...createStore("inherited-order"), runtimeLocalOrderProviderIds: ["openai"] },
      inheritedAuthDir,
    );
    expect(getPreparedSnapshot(agentDir, inheritedAuthDir)).toMatchObject({
      order: { openai: ["openai:default"] },
      runtimeLocalOrderProviderIds: [],
    });
    expect(getSnapshot(inheritedAuthDir)).toMatchObject({
      runtimeLocalOrderProviderIds: ["openai"],
    });
  });

  it("keeps a prepared same-owner snapshot isolated", () => {
    const store = createStore("prepared");
    setSnapshot(store, agentDir);
    const prepared = expectDefined(getPreparedSnapshot(agentDir, agentDir), "prepared snapshot");
    expect(prepared).toMatchObject(store);
    expectDefined(prepared.order?.openai, "prepared profile order").push("mutated");
    expect(getSnapshot(agentDir)?.order?.openai).toEqual(["openai:default"]);
  });

  it("bounds persisted mutation lineage by owner and profile", () => {
    for (let index = 0; index <= testing.MAX_PERSISTED_MUTATION_OWNERS; index += 1) {
      notePersistedMutation(`/tmp/openclaw-mutation-owner-${index}`, {
        credentialsChanged: true,
        stateChanged: false,
        profileIds: ["openai:default"],
      });
    }
    for (let index = 0; index <= testing.MAX_PERSISTED_MUTATION_PROFILES_PER_OWNER; index += 1) {
      notePersistedMutation("/tmp/openclaw-mutation-profile-owner", {
        credentialsChanged: true,
        stateChanged: false,
        profileIds: [`openai:${index}`],
      });
    }

    const counts = testing.getPersistedMutationRecordCounts();
    expect(counts.owners).toBeLessThanOrEqual(testing.MAX_PERSISTED_MUTATION_OWNERS);
    expect(counts.profiles).toBeLessThanOrEqual(testing.MAX_PERSISTED_MUTATION_PROFILES_PER_OWNER);
    testing.resetPersistedMutationLineage();
  });
});
