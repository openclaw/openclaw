import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, expect, it, vi } from "vitest";
import { declareAgentWorkspaceAccess } from "../agents/workspace-access.js";
import {
  admitAgentWorkspaceMemoryResource,
  listAgentWorkspaceMemoryResourceIds,
  withAgentWorkspaceMemoryCopy,
} from "../agents/workspace-memory-compat.js";
import {
  createCorePluginStateKeyedStore,
  registerMigratedPluginStateEntry,
  resetPluginStateStoreForTests,
} from "../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  hasHistoricalMemoryQuarantine,
  listHistoricalMemoryArtifactWrites,
} from "./memory-artifact-history.js";
import { resourceWorkspaceKey } from "./memory-artifact-identity.js";
import { listMemoryArtifactProvenance } from "./memory-artifact-provenance-deprecated.js";

afterEach(() => resetPluginStateStoreForTests());
const store = (namespace: string) =>
  createCorePluginStateKeyedStore<unknown>({
    ownerId: "core:memory-artifact-provenance",
    namespace,
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
  });
const observation = (sessionId: string) => ({
  fileHash: sha256Hex(sessionId),
  originClass: "untrusted" as const,
  observedAt: 1,
  sessionId,
});
const key = (workspaceKey: string, relativePath: string) =>
  `${workspaceKey}:${sha256Hex(relativePath)}`;
const row = (workspaceKey: string, relativePath: string, sessionId: string) => ({
  version: 1,
  workspaceKey,
  relativePath,
  reservationId: "old-write",
  ...observation(sessionId),
});

it("rejects retired V1 operations without publishing", async () => {
  const publish = vi.fn<() => Promise<void>>();
  await expect(admitAgentWorkspaceMemoryResource("archive")).rejects.toThrow(
    "ordinary workspace access",
  );
  await expect(withAgentWorkspaceMemoryCopy({ version: 1, copies: [], publish })).rejects.toThrow(
    "provider-owned staged publication",
  );
  expect(publish).not.toHaveBeenCalled();
});

it("lists declared and archived workspace identities once and rejects mismatched keys", () =>
  withStateDirEnv("memory-history-identities-", async ({ stateDir }) => {
    const current = "declared-and-stored";
    const archived = "stored-only";
    declareAgentWorkspaceAccess(path.join(stateDir, "workspace"), { version: 1, id: current });
    const identities = store("workspace-resource-identities");
    for (const id of [archived, current]) {
      await identities.register(resourceWorkspaceKey("", id), { version: 1, id });
    }
    const ids = await listAgentWorkspaceMemoryResourceIds();
    expect(ids.filter((id) => id === current || id === archived)).toEqual([current, archived]);
    await identities.register(resourceWorkspaceKey("", "other"), { version: 1, id: archived });
    await expect(listAgentWorkspaceMemoryResourceIds()).rejects.toThrow(
      "Invalid stored workspace memory resource identity",
    );
  }));

it("keeps creation order and entry-key ties in the deprecated listing", () =>
  withStateDirEnv("memory-history-order-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const workspaceKey = resourceWorkspaceKey(workspaceDir, null);
    const paths = ["MEMORY.md", "USER.md", "memory/notes.md"].toSorted((left, right) =>
      key(workspaceKey, left).localeCompare(key(workspaceKey, right)),
    );
    for (const [index, relativePath] of paths.entries()) {
      registerMigratedPluginStateEntry({
        pluginId: "core:memory-artifact-provenance",
        namespace: "workspace-files",
        maxEntries: 50_000,
        key: key(workspaceKey, relativePath),
        value: row(workspaceKey, relativePath, relativePath),
        createdAtMs: index === 2 ? 1 : 2,
      });
    }
    const expected = [paths[2], paths[0], paths[1]];
    expect(
      (await listMemoryArtifactProvenance({ workspaceDir })).map((entry) => entry.relativePath),
    ).toEqual(expected);
    expect(
      (await listHistoricalMemoryArtifactWrites({ workspaceDir })).map(
        (entry) => entry.relativePath,
      ),
    ).toEqual(expected);
  }));

it("reads local retained writes without modifying the archive", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const workspaceKey = resourceWorkspaceKey(workspaceDir, null);
    const archive = store("workspace-files");
    await archive.register(key(workspaceKey, "MEMORY.md"), {
      ...row(workspaceKey, "MEMORY.md", "current"),
      pendingWrite: { beforeHash: sha256Hex("previous"), previous: observation("previous") },
      inheritedQuarantines: [observation("inherited")],
    });
    const before = await archive.entries();
    expect(
      (await listHistoricalMemoryArtifactWrites({ workspaceDir })).map(
        (entry) => entry.provenance.sessionId,
      ),
    ).toEqual(["current", "previous", "inherited"]);
    expect(await archive.entries()).toEqual(before);
    expect(await hasHistoricalMemoryQuarantine()).toBe(true);
  }));

it("selects the declared remote resource and reads an unfinished legacy import without migrating it", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "remote");
    const resourceId = "history-resource";
    const localKey = resourceWorkspaceKey(workspaceDir, null);
    const resourceKey = resourceWorkspaceKey("", resourceId);
    declareAgentWorkspaceAccess(workspaceDir, { version: 1, id: resourceId });
    await store("workspace-resource-identities").register(resourceKey, {
      version: 1,
      id: resourceId,
    });
    await store("workspace-legacy-snapshots").register(localKey, { version: 1 });
    await store(`workspace-legacy-${localKey}`).register(
      key(localKey, "MEMORY.md"),
      row(localKey, "MEMORY.md", "legacy"),
    );
    await store(`workspace-resource-${resourceKey}`).register(
      key(resourceKey, "memory/note.md"),
      row(resourceKey, "memory/note.md", "remote"),
    );
    const read = async () =>
      (await listHistoricalMemoryArtifactWrites({ workspaceDir }))
        .map((entry) => entry.provenance.sessionId)
        .toSorted((left, right) => String(left).localeCompare(String(right)));
    expect(await read()).toEqual(["legacy", "remote"]);
    expect(await store("workspace-resources").entries()).toEqual([]);
    expect(await hasHistoricalMemoryQuarantine()).toBe(true);
    await store("workspace-resources").register(`${resourceKey}:${localKey}`, { version: 1 });
    expect(await read()).toEqual(["legacy", "remote"]);
  }));

it("retains mapped host and previously imported workspace history", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "logical");
    const hostRoot = path.join(stateDir, "physical");
    const previousRoot = path.join(stateDir, "previous");
    const resourceId = "mapped-history-resource";
    const hostKey = resourceWorkspaceKey(hostRoot, null);
    const previousKey = resourceWorkspaceKey(previousRoot, null);
    const resourceKey = resourceWorkspaceKey("", resourceId);
    declareAgentWorkspaceAccess(workspaceDir, { version: 1, id: resourceId, hostRoot });
    await store("workspace-files").register(
      key(hostKey, "MEMORY.md"),
      row(hostKey, "MEMORY.md", "physical"),
    );
    await store("workspace-legacy-snapshots").register(hostKey, { version: 1 });
    await store(`workspace-legacy-${hostKey}`).register(
      key(hostKey, "MEMORY.md"),
      row(hostKey, "MEMORY.md", "physical-before"),
    );
    await store("workspace-legacy-snapshots").register(previousKey, { version: 1 });
    await store(`workspace-legacy-${previousKey}`).register(key(previousKey, "USER.md"), {
      ...row(previousKey, "USER.md", "previous"),
      originClass: "agent",
    });
    await store("workspace-resources").register(`${resourceKey}:${previousKey}`, { version: 1 });
    const markers = await store("workspace-resources").entries();
    expect(
      (await listHistoricalMemoryArtifactWrites({ workspaceDir }))
        .map((entry) => entry.provenance.sessionId)
        .toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual(["physical", "physical-before", "previous"]);
    expect(await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null })).toEqual(
      [],
    );
    expect(await store("workspace-resources").entries()).toEqual(markers);
  }));

it("reports quarantine retained only in a frozen legacy snapshot", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceKey = resourceWorkspaceKey(path.join(stateDir, "workspace"), null);
    await store("workspace-legacy-snapshots").register(workspaceKey, { version: 1 });
    await store(`workspace-legacy-${workspaceKey}`).register(
      key(workspaceKey, "MEMORY.md"),
      row(workspaceKey, "MEMORY.md", "snapshot-only"),
    );
    expect(await hasHistoricalMemoryQuarantine()).toBe(true);
    expect(await store("workspace-files").entries()).toEqual([]);
  }));

it("includes mapped resource writes when reviewing their physical workspace", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const mappedRoot = path.join(workspaceDir, "memory", "imported");
    const resourceId = "physical-history-resource";
    const resourceKey = resourceWorkspaceKey("", resourceId);
    const archive = store(`workspace-resource-${resourceKey}`);
    await store("workspace-resource-identities").register(resourceKey, {
      version: 1,
      id: resourceId,
      hostRoot: mappedRoot,
    });
    await archive.register(
      key(resourceKey, "MEMORY.md"),
      row(resourceKey, "MEMORY.md", "remote-write"),
    );
    const before = await archive.entries();
    expect(await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null })).toEqual([
      { relativePath: "memory/imported/MEMORY.md", provenance: observation("remote-write") },
    ]);
    const logicalRoot = path.join(stateDir, "new-provider");
    declareAgentWorkspaceAccess(logicalRoot, {
      version: 1,
      id: "replacement-provider",
      hostRoot: workspaceDir,
    });
    expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: logicalRoot })).toContainEqual({
      relativePath: "memory/imported/MEMORY.md",
      provenance: observation("remote-write"),
    });
    expect(await archive.entries()).toEqual(before);
    expect(
      await listHistoricalMemoryArtifactWrites({
        workspaceDir: path.join(stateDir, "unrelated"),
        resourceId: null,
      }),
    ).toEqual([]);
  }));

it("projects retained local ancestor writes into a nested workspace", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const outerRoot = path.join(stateDir, "workspace");
    const workspaceDir = path.join(outerRoot, "memory", "nested");
    const outerKey = resourceWorkspaceKey(outerRoot, null);
    const archive = store("workspace-files");
    await archive.register(
      key(outerKey, "memory/nested/MEMORY.md"),
      row(outerKey, "memory/nested/MEMORY.md", "ancestor"),
    );
    await archive.register(
      key(outerKey, "memory/sibling.md"),
      row(outerKey, "memory/sibling.md", "sibling"),
    );
    await store("workspace-legacy-snapshots").register(outerKey, { version: 1 });
    await store(`workspace-legacy-${outerKey}`).register(
      key(outerKey, "memory/nested/USER.md"),
      row(outerKey, "memory/nested/USER.md", "ancestor-snapshot"),
    );
    const before = await archive.entries();
    const expected = [
      { relativePath: "MEMORY.md", provenance: observation("ancestor") },
      { relativePath: "USER.md", provenance: observation("ancestor-snapshot") },
    ];
    const local = await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null });
    expect(local).toEqual(expect.arrayContaining(expected));
    expect(local).toHaveLength(expected.length);
    const logicalRoot = path.join(stateDir, "mapped");
    declareAgentWorkspaceAccess(logicalRoot, {
      version: 1,
      id: "nested-history-resource",
      hostRoot: workspaceDir,
    });
    const mapped = await listHistoricalMemoryArtifactWrites({ workspaceDir: logicalRoot });
    expect(mapped).toEqual(expect.arrayContaining(expected));
    expect(mapped).toHaveLength(expected.length);
    expect(await archive.entries()).toEqual(before);
  }));

it("includes local history under overlapping mapped roots", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const intermediateRoot = path.join(workspaceDir, "memory", "area");
    const mappedRoot = path.join(intermediateRoot, "memory", "imported");
    const unrelatedRoot = path.join(stateDir, "unrelated");
    for (const [id, hostRoot] of [
      ["nested-resource", mappedRoot],
      ["unrelated-resource", unrelatedRoot],
    ] as const) {
      await store("workspace-resource-identities").register(resourceWorkspaceKey("", id), {
        version: 1,
        id,
        hostRoot,
      });
    }
    const mappedKey = resourceWorkspaceKey(mappedRoot, null);
    const intermediateKey = resourceWorkspaceKey(intermediateRoot, null);
    const unrelatedKey = resourceWorkspaceKey(unrelatedRoot, null);
    const archive = store("workspace-files");
    for (const [workspaceKey, relativePath, sessionId] of [
      [mappedKey, "MEMORY.md", "mapped-local"],
      [intermediateKey, "memory/imported/USER.md", "intermediate-local"],
      [unrelatedKey, "MEMORY.md", "unrelated-local"],
    ] as const) {
      await archive.register(
        key(workspaceKey, relativePath),
        row(workspaceKey, relativePath, sessionId),
      );
    }
    await store("workspace-legacy-snapshots").register(mappedKey, { version: 1 });
    await store(`workspace-legacy-${mappedKey}`).register(
      key(mappedKey, "MEMORY.md"),
      row(mappedKey, "MEMORY.md", "mapped-snapshot"),
    );
    const before = await archive.entries();
    const expected = [
      {
        relativePath: "memory/area/memory/imported/MEMORY.md",
        provenance: observation("mapped-local"),
      },
      {
        relativePath: "memory/area/memory/imported/USER.md",
        provenance: observation("intermediate-local"),
      },
      {
        relativePath: "memory/area/memory/imported/MEMORY.md",
        provenance: observation("mapped-snapshot"),
      },
    ];
    const local = await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null });
    expect(local).toEqual(expect.arrayContaining(expected));
    expect(local).toHaveLength(expected.length);
    const logicalRoot = path.join(stateDir, "mapped-parent");
    declareAgentWorkspaceAccess(logicalRoot, {
      version: 1,
      id: "parent-resource",
      hostRoot: workspaceDir,
    });
    const mapped = await listHistoricalMemoryArtifactWrites({ workspaceDir: logicalRoot });
    expect(mapped).toEqual(expect.arrayContaining(expected));
    expect(mapped).toHaveLength(expected.length);
    expect(await archive.entries()).toEqual(before);
  }));

it.each([false, true])(
  "uses a shared resource's current mapping with stored mapping=%s",
  (stored) =>
    withStateDirEnv("memory-history-", async ({ stateDir }) => {
      const workspaceDir = path.join(stateDir, "workspace");
      const currentRoot = path.join(workspaceDir, "memory", "current");
      const previousRoot = path.join(stateDir, "previous");
      const resourceId = `shared-history-${stateDir}`;
      const resourceKey = resourceWorkspaceKey("", resourceId);
      const currentKey = resourceWorkspaceKey(currentRoot, null);
      const alias = path.join(stateDir, "alias");
      if (stored) {
        await store("workspace-resource-identities").register(resourceKey, {
          version: 1,
          id: resourceId,
          hostRoot: previousRoot,
        });
      }
      declareAgentWorkspaceAccess(path.join(stateDir, "primary"), {
        version: 1,
        id: resourceId,
        hostRoot: currentRoot,
      });
      declareAgentWorkspaceAccess(alias, { version: 1, id: resourceId });
      const archive = store("workspace-files");
      await archive.register(key(currentKey, "MEMORY.md"), row(currentKey, "MEMORY.md", "current"));
      const before = await archive.entries();
      expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: alias })).toContainEqual({
        relativePath: "MEMORY.md",
        provenance: observation("current"),
      });
      expect(
        await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null }),
      ).toContainEqual({
        relativePath: "memory/current/MEMORY.md",
        provenance: observation("current"),
      });
      declareAgentWorkspaceAccess(path.join(stateDir, "retired"), {
        version: 1,
        id: resourceId,
        hostRoot: null,
      });
      declareAgentWorkspaceAccess(path.join(stateDir, "later"), { version: 1, id: resourceId });
      expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: alias })).toContainEqual({
        relativePath: "MEMORY.md",
        provenance: observation("current"),
      });
      expect(await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null })).toEqual([
        { relativePath: "memory/current/MEMORY.md", provenance: observation("current") },
      ]);
      expect(await archive.entries()).toEqual(before);
    }),
);

it.each(["unimported", "snapshot", "imported"])(
  "retains a remote logical alias before and after %s",
  (phase) =>
    withStateDirEnv("memory-history-", async ({ stateDir }) => {
      const first = path.join(stateDir, "first");
      const alias = path.join(stateDir, "alias");
      const resourceId = `remote-alias-${stateDir}`;
      const firstKey = resourceWorkspaceKey(first, null);
      const resourceKey = resourceWorkspaceKey("", resourceId);
      declareAgentWorkspaceAccess(first, { version: 1, id: resourceId });
      declareAgentWorkspaceAccess(alias, { version: 1, id: resourceId });
      await store("workspace-files").register(
        key(firstKey, "MEMORY.md"),
        row(firstKey, "MEMORY.md", "live-alias"),
      );
      if (phase !== "unimported") {
        await store("workspace-legacy-snapshots").register(firstKey, { version: 1 });
        await store(`workspace-legacy-${firstKey}`).register(
          key(firstKey, "MEMORY.md"),
          row(firstKey, "MEMORY.md", "frozen-alias"),
        );
      }
      if (phase === "imported") {
        await store("workspace-resources").register(`${resourceKey}:${firstKey}`, { version: 1 });
      }
      declareAgentWorkspaceAccess(first, { version: 1, id: `replacement-${stateDir}` });
      const expected = [
        {
          relativePath: "MEMORY.md",
          provenance: observation(phase === "unimported" ? "live-alias" : "frozen-alias"),
        },
      ];
      const markers = await store("workspace-resources").entries();
      expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: alias })).toEqual(expected);
      expect(await store("workspace-resources").entries()).toEqual(markers);
    }),
);

it("retains the declared archive key after a logical symlink is redirected", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const originalRoot = path.join(stateDir, "original");
    const replacementRoot = path.join(stateDir, "replacement");
    const first = path.join(stateDir, "first");
    const alias = path.join(stateDir, "alias");
    await fs.mkdir(originalRoot);
    await fs.mkdir(replacementRoot);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(originalRoot, first, linkType);
    const resourceId = `symlink-alias-${stateDir}`;
    const originalKey = resourceWorkspaceKey(first, null);
    const replacementKey = resourceWorkspaceKey(replacementRoot, null);
    declareAgentWorkspaceAccess(first, { version: 1, id: resourceId });
    declareAgentWorkspaceAccess(alias, { version: 1, id: resourceId });
    const archive = store("workspace-files");
    await archive.register(
      key(originalKey, "MEMORY.md"),
      row(originalKey, "MEMORY.md", "original"),
    );
    await archive.register(
      key(replacementKey, "MEMORY.md"),
      row(replacementKey, "MEMORY.md", "replacement"),
    );
    await fs.unlink(first);
    await fs.symlink(replacementRoot, first, linkType);
    expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: first })).toEqual([
      { relativePath: "MEMORY.md", provenance: observation("original") },
    ]);
    expect(
      await listHistoricalMemoryArtifactWrites({ workspaceDir: first, resourceId: null }),
    ).toEqual([{ relativePath: "MEMORY.md", provenance: observation("replacement") }]);
    declareAgentWorkspaceAccess(first, { version: 1, id: `replacement-${stateDir}` });
    expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: alias })).toEqual([
      { relativePath: "MEMORY.md", provenance: observation("original") },
    ]);
  }));

it("retains local history after physical mappings are replaced and retired", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const logical = path.join(stateDir, "logical");
    const resourceId = `retired-roots-${stateDir}`;
    for (const name of ["original", "replacement"]) {
      const hostRoot = path.join(workspaceDir, "memory", name);
      const workspaceKey = resourceWorkspaceKey(hostRoot, null);
      declareAgentWorkspaceAccess(logical, { version: 1, id: resourceId, hostRoot });
      await store("workspace-files").register(
        key(workspaceKey, "MEMORY.md"),
        row(workspaceKey, "MEMORY.md", name),
      );
    }
    expect(
      (await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null }))
        .map((entry) => [entry.relativePath, entry.provenance.sessionId])
        .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
    ).toEqual([
      ["memory/original/MEMORY.md", "original"],
      ["memory/replacement/MEMORY.md", "replacement"],
    ]);
    declareAgentWorkspaceAccess(logical, { version: 1, id: resourceId, hostRoot: null });
    const retained = await listHistoricalMemoryArtifactWrites({ workspaceDir: logical });
    expect(
      retained
        .map((entry) => entry.provenance.sessionId)
        .toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual(["original", "replacement"]);
    const local = await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null });
    expect(local.map((entry) => entry.relativePath).toSorted()).toEqual([
      "memory/original/MEMORY.md",
      "memory/replacement/MEMORY.md",
    ]);
  }));

it("projects a selected resource's old physical root after moving to its parent", () =>
  withStateDirEnv("memory-history-", async ({ stateDir }) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const oldRoot = path.join(workspaceDir, "memory", "old");
    const logical = path.join(stateDir, "logical");
    const id = `parent-remap-${stateDir}`;
    const oldKey = resourceWorkspaceKey(oldRoot, null);
    const newKey = resourceWorkspaceKey(workspaceDir, null);
    declareAgentWorkspaceAccess(logical, { version: 1, id, hostRoot: oldRoot });
    await store("workspace-files").register(
      key(oldKey, "MEMORY.md"),
      row(oldKey, "MEMORY.md", "old"),
    );
    declareAgentWorkspaceAccess(logical, { version: 1, id, hostRoot: workspaceDir });
    await store("workspace-files").register(
      key(newKey, "MEMORY.md"),
      row(newKey, "MEMORY.md", "new"),
    );
    const history = await listHistoricalMemoryArtifactWrites({ workspaceDir: logical });
    expect(
      history
        .map((entry) => [entry.relativePath, entry.provenance.sessionId])
        .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
    ).toEqual([
      ["MEMORY.md", "new"],
      ["memory/old/MEMORY.md", "old"],
    ]);
  }));

it.each(["replace", "retire"] as const)(
  "retains a persisted physical root after restart and %s",
  (mode) =>
    withStateDirEnv("memory-history-", async ({ stateDir }) => {
      const workspaceDir = path.join(stateDir, "workspace");
      const oldRoot = path.join(workspaceDir, "memory", "old");
      const logical = path.join(stateDir, "logical");
      const id = `persisted-remap-${stateDir}`;
      const resourceKey = resourceWorkspaceKey("", id);
      const oldKey = resourceWorkspaceKey(oldRoot, null);
      const aliasKey = resourceWorkspaceKey(path.join(stateDir, "old-logical"), null);
      await store("workspace-resource-identities").register(resourceKey, {
        version: 1,
        id,
        hostRoot: oldRoot,
      });
      await store("workspace-files").register(
        key(oldKey, "MEMORY.md"),
        row(oldKey, "MEMORY.md", "persisted"),
      );
      await store(`workspace-resource-${resourceKey}`).register(
        key(resourceKey, "USER.md"),
        row(resourceKey, "USER.md", "persisted-resource"),
      );
      await store("workspace-resources").register(`${resourceKey}:${aliasKey}`, { version: 1 });
      await store(`workspace-legacy-${aliasKey}`).register(
        key(aliasKey, "MEMORY.md"),
        row(aliasKey, "MEMORY.md", "imported-alias"),
      );
      declareAgentWorkspaceAccess(logical, {
        version: 1,
        id,
        hostRoot: mode === "replace" ? workspaceDir : null,
      });
      const history = await listHistoricalMemoryArtifactWrites({ workspaceDir, resourceId: null });
      expect(history).toEqual(
        expect.arrayContaining([
          { relativePath: "memory/old/MEMORY.md", provenance: observation("persisted") },
          { relativePath: "memory/old/USER.md", provenance: observation("persisted-resource") },
          { relativePath: "memory/old/MEMORY.md", provenance: observation("imported-alias") },
        ]),
      );
      expect(history).toHaveLength(3);
      if (mode === "replace") {
        expect(await listHistoricalMemoryArtifactWrites({ workspaceDir: logical })).toEqual(
          expect.arrayContaining(history),
        );
      }
      expect(await store("workspace-resource-identities").lookup(resourceKey)).toEqual({
        version: 1,
        id,
        hostRoot: oldRoot,
      });
    }),
);
