import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createSessionCatalogRequestEntrySnapshot,
  selectSessionCatalogEntryKeys,
  type SessionCatalogInstances,
} from "./server-methods/session-catalog-entry-snapshot.js";
import {
  catalogHost,
  catalogSession,
} from "./server-methods/session-catalog.fixtures.test-support.js";
import { expectCollected, weak, weakControl } from "./session-collection.test-support.js";
import { ready } from "./session-row-projection-record.js";
import {
  createTestProjection,
  holdForeground,
  seedRow as writeEntry,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions, prepareSessionRowSelection } from "./session-utils-list.js";

it("releases superseded display configs while resident row facts remain usable", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = (name: string) => ({ agents: { entries: { main: { identity: { name } } } } });
    setRuntimeConfigSnapshot(config("Initial"));
    const keys = Array.from({ length: 4 }, (_, index) => `agent:main:config-retention-${index}`);
    for (const key of keys) {
      writeEntry(key, { sessionId: key, updatedAt: 1 });
    }
    using _ = holdForeground();
    using projection = await createTestProjection({
      cfg: getRuntimeConfigSnapshot()!,
      getConfig: () => getRuntimeConfigSnapshot()!,
      modelCatalog: [],
    });
    async function refreshConfigs() {
      const retired: WeakRef<object>[] = [];
      for (const [index, key] of keys.entries()) {
        setRuntimeConfigSnapshot(config(`Revision ${index}`));
        await projection.ensureMaterialized();
        expect(projection.describe({ agentId: "main", key })).toBeDefined();
        if (index < keys.length - 1) {
          retired.push(weak(getRuntimeConfigSnapshot()!));
        }
      }
      setRuntimeConfigSnapshot(config("Current"));
      return retired;
    }
    const retired = await refreshConfigs();
    await expectCollected(weakControl(), ...retired);
    for (const key of keys) {
      expect(projection.snapshot({ agentId: "main", key }, {}).row?.sessionId).toBe(key);
    }
  });
});

it("releases old catalog planning rosters while published adoption identities remain usable", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:catalog-retention";
    writeEntry(key, { sessionId: "original", updatedAt: 1 });
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const host = catalogHost({ sessions: [catalogSession("thread", { sessionKey: key })] });
    const instances: SessionCatalogInstances = new Map();
    function capture() {
      const planning = createSessionCatalogRequestEntrySnapshot({
        cfg,
        fallbackAgentId: "main",
        projection,
      });
      planning.freeze();
      planning.captureHostInstances(host, instances);
      const entries = planning.sessionEntries.entriesForCatalog!();
      return [weak(entries), ...entries.map(weak)];
    }
    const retired = capture();
    writeEntry(key, { sessionId: "replacement", updatedAt: 2 });
    await projection.ensureMaterialized();
    await expectCollected(weakControl(), ...retired);
    expect(instances.get(key)?.sessionId).toBe("original");
    const delivery = createSessionCatalogRequestEntrySnapshot({
      cfg,
      fallbackAgentId: "main",
      projection,
      selection: selectSessionCatalogEntryKeys(cfg, "main", [key]),
    });
    expect(delivery.projectHostSessions(host, instances).sessions[0]?.sessionKey).toBeUndefined();
  });
});

it("collects superseded resident rows and their materializations after metadata refreshes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const keys = Array.from({ length: 4 }, (_, index) => `agent:main:retention-${index}`);
    const write = (key: string, revision: number) =>
      writeEntry(key, {
        sessionId: key,
        updatedAt: revision + 1,
        label: `Revision ${revision}`,
        lastRunError: `${key}: ${"synthetic error ".repeat(2_048)}`,
      });
    for (const key of keys) {
      write(key, 0);
    }
    const listeners = readGlobalSingleton(
      Symbol.for("openclaw.internalSessionTranscriptListeners"),
    );
    if (!(listeners instanceof Set)) {
      throw new Error("Transcript listener registry is unavailable");
    }
    const listenersBefore = listeners.size;
    const release = holdForeground();
    const projection = await createTestProjection({ cfg, modelCatalog: [] });
    const rows = () => projection.selectEntries().filter(ready);
    const retired: WeakRef<object>[] = [];
    const selections: WeakRef<object>[] = [];
    const snapshots: WeakRef<object>[] = [];
    function captureSelections() {
      for (const opts of [{}, { agentId: "main" }, { configuredAgentsOnly: true }]) {
        for (const activeOnly of [false, true]) {
          selections.push(
            ...prepareSessionRowSelection(projection, { ...opts, activeOnly }, { ordered: true })
              .entries("all")
              .map(weak),
          );
        }
      }
    }
    const control = weakControl();
    function refreshEntries(revision: number) {
      for (const row of rows()) {
        retired.push(...[row, row.entry, row.materialized, row.materialized.row].map(weak));
        write(row.key, revision);
      }
    }
    async function captureList(revision: number) {
      const result = await listProjectedSessions({
        projection,
        opts: { limit: keys.length, includePeople: true },
        acceptsSerializedJson: true,
      });
      snapshots.push(...result.sessions.map(weak));
      expect(result.sessions.map((row) => row.label)).toEqual(
        keys.map(() => `Revision ${revision}`),
      );
    }
    try {
      await projection.ensureMaterialized();
      await captureList(0);
      for (let revision = 1; revision <= 4; revision++) {
        refreshEntries(revision);
        await projection.ensureMaterialized();
        await captureList(revision);
        captureSelections();
      }
      refreshEntries(5);
      await projection.ensureMaterialized();
      await expectCollected(control, ...retired, ...selections, ...snapshots);
      expect(rows()).toHaveLength(keys.length);
      await listProjectedSessions({ projection, opts: {}, acceptsSerializedJson: true });
      const materializations = rows().map((row) => weak(row.materialized));
      sessionChanges.emit({ all: true, scope: "catalog" });
      await projection.ensureMaterialized();
      rows().forEach((row, index) => {
        expect(row.materialized).toBe(materializations[index]!.deref());
      });
      await listProjectedSessions({ projection, opts: {}, acceptsSerializedJson: true });
      const disposedEntries = projection.selectEntries().map((row) => weak(row.entry));
      captureSelections();
      projection.dispose();
      expect(listeners.size).toBe(listenersBefore);
      await expectCollected(...materializations, ...disposedEntries, ...selections);
    } finally {
      projection.dispose();
      release();
      await nextTurn();
    }
  });
});

it("does not retain a superseded child entry through a held parent display row", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const parent = "agent:main:compact-parent";
    const child = "agent:main:compact-child";
    writeEntry(parent, { sessionId: "compact-parent", updatedAt: 1 });
    const writeChild = (updatedAt: number) =>
      writeEntry(child, { sessionId: "compact-child", updatedAt, parentSessionKey: parent });
    writeChild(1);
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const heldParent = projection.describe({ agentId: "main", key: parent })!;
    const retiredChild = new WeakRef(projection.describe({ agentId: "main", key: child })!.entry);
    writeChild(2);
    await projection.ensureMaterialized();
    await expectCollected(retiredChild);
    expect(heldParent.materialized.source.childLinks?.[0]?.entry.sessionId).toBe("compact-child");
    expect(
      projection.snapshot({ agentId: "main", key: parent }, { now: 2 }).row?.childSessions,
    ).toEqual([child]);
  });
});

it("releases cached childLinks when archived parents are demoted", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const archivedParents = Array.from(
      { length: 105 },
      (_, index) => `agent:main:archived-parent-${index}`,
    );
    for (const [index, key] of archivedParents.entries()) {
      writeEntry(key, {
        sessionId: `archived-parent-${index}`,
        updatedAt: index + 1,
        archivedAt: index + 1,
      });
      writeEntry(`agent:main:subagent:archived-child-${index}`, {
        sessionId: `archived-child-${index}`,
        updatedAt: index + 1,
        parentSessionKey: key,
        spawnedBy: key,
      });
    }

    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();

    await listProjectedSessions({
      projection,
      opts: { archived: true, limit: 1, offset: 104 },
    });
    function captureFirstArchivedLinks() {
      const firstRow = projection.describe({ agentId: "main", key: archivedParents[0]! });
      expect(firstRow?.materialized.source.childLinks?.length).toBe(1);
      return weak(firstRow!.materialized.source.childLinks!);
    }
    const firstArchivedLinks = captureFirstArchivedLinks();
    await listProjectedSessions({
      projection,
      opts: { archived: true, limit: 104, offset: 0 },
    });
    await expectCollected(weakControl(), firstArchivedLinks);
  });
});
