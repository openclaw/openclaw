import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryWriteProvenanceObserver } from "../agents/memory-write-provenance.js";
import {
  admitAgentWorkspaceMemoryResource,
  declareAgentWorkspaceAccess,
  registerAgentWorkspaceAccess,
} from "../agents/workspace-access.js";
import { createWorkspaceMemoryFileClient } from "../agents/workspace-memory-client.js";
import * as pluginState from "../plugin-state/plugin-state-store.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  hasMemoryArtifactResourceIdentity,
  listMemoryArtifactResourceDescriptors,
  retainMemoryArtifactResourceIdentity,
  resourceWorkspaceKey,
} from "./memory-artifact-provenance-store.js";
import {
  listMemoryArtifactProvenance as list,
  normalizeMemoryArtifactRelativePath as normalizePath,
  prepareMemoryArtifactProvenanceRemoval as prepareRemoval,
  prepareMemoryArtifactProvenanceAbsence as prepareAbsence,
  prepareMemoryArtifactMutation,
  readMemoryArtifactProvenance as read,
  recordCuratedMemoryArtifactRewrite as rewrite,
  recordMemoryArtifactWriteProvenance as recordWrite,
  reserveMemoryArtifactWriteProvenance as reserveWrite,
} from "./memory-artifact-provenance.js";
import { seedLegacyMemoryArtifactWrite } from "./memory-artifact-provenance.legacy.test-support.js";

type Address = Parameters<typeof read>[0];
const writeLegacy = (
  address: Address,
  contentBefore: string,
  contentAfter: string,
  observedAt: number,
  originClass: "agent" | "untrusted" = "agent",
) =>
  seedLegacyMemoryArtifactWrite({
    ...address,
    contentBefore,
    contentAfter,
    observedAt,
    originClass,
  });
const test = it.extend<{ tempRoot: string; address: Address }>({
  tempRoot: async ({ task }, use) =>
    withStateDirEnv(`openclaw-memory-artifact-${task.id}-`, ({ tempRoot }) => use(tempRoot)),
  address: async ({ tempRoot }, use) => use({ workspaceDir: tempRoot, relativePath: "MEMORY.md" }),
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginStateStoreForTests();
});

test("inspects shared quarantine without reconciling writable state", async ({ tempRoot }) => {
  const physical = path.join(tempRoot, "physical");
  const logical = path.join(tempRoot, "logical");
  const relativePath = "MEMORY.md";
  const target = path.join(physical, relativePath);
  const local = { workspaceDir: physical, resourceId: null, relativePath };
  const remote = { workspaceDir: logical, relativePath };
  const id = `test-node:readonly-shared:${tempRoot}`;
  await mkdir(physical);
  await writeFile(target, "owner note");
  await write(local, "", "owner note", 1);
  const release = registerAgentWorkspaceAccess(logical, {
    memoryResource: { version: 1, id, hostRoot: physical },
    bridge: {
      readFile: () => readFile(target),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await admitAgentWorkspaceMemoryResource(id);
    await write(remote, "owner note", "external note", 2, "untrusted");
    await writeFile(target, "external note");
    await withArtifactPreservingStateReads(async () => {
      await expect(read(local)).resolves.toMatchObject({ originClass: "untrusted", observedAt: 2 });
      await expect(list({ workspaceDir: physical, resourceId: null })).resolves.toEqual([
        { relativePath, provenance: expect.objectContaining({ originClass: "untrusted" }) },
      ]);
    });
  } finally {
    release();
  }
});

test("inspects an unadmitted remote resource without publishing its identity", async ({
  tempRoot,
  address,
}) => {
  const id = `test-node:readonly-unadmitted:${tempRoot}`;
  const content = "legacy remote quarantine";
  await writeLegacy(address, "", content, 1, "untrusted");
  const release = registerAgentWorkspaceAccess(address.workspaceDir, {
    memoryResource: { version: 1, id },
    bridge: {
      readFile: async () => Buffer.from(content),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await withArtifactPreservingStateReads(async () => {
      await expect(read(address)).resolves.toMatchObject({ originClass: "untrusted" });
      await expect(list({ workspaceDir: address.workspaceDir })).resolves.toHaveLength(1);
    });
    expect((await listMemoryArtifactResourceDescriptors()).some((entry) => entry.id === id)).toBe(
      false,
    );
    await admitAgentWorkspaceMemoryResource(id);
    await expect(read(address)).resolves.toMatchObject({ originClass: "untrusted" });
  } finally {
    release();
  }
});

test("inspects quarantine through a file alias outside its workspace", async ({ tempRoot }) => {
  const physical = path.join(tempRoot, "physical");
  const aliasRoot = path.join(tempRoot, "alias");
  const relativePath = "memory/daily.md";
  const target = path.join(physical, relativePath);
  const id = `test-node:readonly-file-alias:${tempRoot}`;
  await mkdir(path.dirname(target), { recursive: true });
  await mkdir(aliasRoot);
  await writeFile(target, "imported note");
  const release = registerAgentWorkspaceAccess(path.join(tempRoot, "logical"), {
    memoryResource: { version: 1, id, hostRoot: physical },
    bridge: { readFile: () => readFile(target), writeFile: async () => {}, stat: async () => null },
  });
  try {
    await admitAgentWorkspaceMemoryResource(id);
    await write(
      { workspaceDir: physical, resourceId: id, relativePath },
      "",
      "imported note",
      1,
      "untrusted",
    );
    await symlink(target, path.join(aliasRoot, "MEMORY.md"));
    await symlink("memory/daily.md", path.join(physical, "MEMORY.md"));
    await withArtifactPreservingStateReads(async () => {
      await expect(
        read({ workspaceDir: aliasRoot, resourceId: null, relativePath: "MEMORY.md" }),
      ).resolves.toMatchObject({ originClass: "untrusted" });
      await expect(
        read({ workspaceDir: physical, resourceId: id, relativePath: "MEMORY.md" }),
      ).resolves.toMatchObject({ originClass: "untrusted" });
    });
  } finally {
    release();
  }
});

test("inspects mapped quarantine recorded on a file alias", async ({ tempRoot }) => {
  const physical = path.join(tempRoot, "physical");
  const target = path.join(physical, "memory/daily.md");
  const id = `test-node:readonly-alias-record:${tempRoot}`;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "imported note");
  await symlink("memory/daily.md", path.join(physical, "MEMORY.md"));
  const release = registerAgentWorkspaceAccess(path.join(tempRoot, "logical"), {
    memoryResource: { version: 1, id, hostRoot: physical },
    bridge: { readFile: () => readFile(target), writeFile: async () => {}, stat: async () => null },
  });
  try {
    await admitAgentWorkspaceMemoryResource(id);
    await recordWrite({
      workspaceDir: physical,
      resourceId: id,
      relativePath: "MEMORY.md",
      contentBefore: "",
      contentAfter: "imported note",
      originClass: "untrusted",
      quarantineMatchScope: "path",
      observedAt: 1,
    });
    await writeFile(target, "later edit");
    await withArtifactPreservingStateReads(async () => {
      await expect(
        read({ workspaceDir: physical, resourceId: null, relativePath: "MEMORY.md" }),
      ).resolves.toMatchObject({ originClass: "untrusted" });
      await expect(list({ workspaceDir: physical, resourceId: null })).resolves.toContainEqual({
        relativePath: "MEMORY.md",
        provenance: expect.objectContaining({ originClass: "untrusted" }),
      });
    });
  } finally {
    release();
  }
});

test("does not restore a completed legacy import during read-only inspection", async ({
  address,
}) => {
  const id = `test-node:readonly-recovery:${address.workspaceDir}`;
  let content: string | undefined = "legacy quarantine";
  await writeLegacy(address, "", content, 1, "untrusted");
  const release = registerAgentWorkspaceAccess(address.workspaceDir, {
    memoryResource: { version: 1, id },
    bridge: {
      readFile: async () => {
        if (content === undefined) {
          throw Object.assign(new Error("absent"), { code: "ENOENT" });
        }
        return Buffer.from(content);
      },
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await admitAgentWorkspaceMemoryResource(id);
    const remove = await prepareRemoval({ ...address, contentBefore: content });
    content = undefined;
    await remove?.();
    await withArtifactPreservingStateReads(async () => {
      await expect(read(address)).resolves.toBeUndefined();
      await expect(list({ workspaceDir: address.workspaceDir })).resolves.toEqual([]);
    });
  } finally {
    release();
  }
});

test("keeps a first resource identity unpublished if migration settlement fails", async ({
  address,
}) => {
  const id = `test-node:interrupted-admission:${address.workspaceDir}`;
  await writeLegacy(address, "", "legacy quarantine", 1, "untrusted");
  declareAgentWorkspaceAccess(address.workspaceDir, { version: 1, id });
  const createStore = pluginState.createCorePluginStateKeyedStore;
  const failed = vi
    .spyOn(pluginState, "createCorePluginStateKeyedStore")
    .mockImplementation((options) => {
      const store = createStore(options);
      return options.namespace === "workspace-resources"
        ? {
            ...store,
            register: async () => {
              throw new Error("migration settlement unavailable");
            },
          }
        : store;
    });
  await expect(admitAgentWorkspaceMemoryResource(id)).rejects.toThrow(
    "migration settlement unavailable",
  );
  failed.mockRestore();
  await expect(hasMemoryArtifactResourceIdentity(id)).resolves.toBe(false);
  await admitAgentWorkspaceMemoryResource(id);
  await expect(hasMemoryArtifactResourceIdentity(id)).resolves.toBe(true);
});

test("defers legacy provenance snapshots until a local mutation", async ({ address }) => {
  const legacy = "legacy quarantine";
  const replacement = "later host-only quarantine";
  await writeLegacy(address, "", legacy, 1, "untrusted");
  await writeFile(path.join(address.workspaceDir, address.relativePath), legacy);
  const snapshots = pluginState.createCorePluginStateKeyedStore<{ version: 1 }>({
    ownerId: "core:memory-artifact-provenance",
    namespace: "workspace-legacy-snapshots",
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
  });
  const key = resourceWorkspaceKey(address.workspaceDir, null);
  await expect(read(address)).resolves.toMatchObject({ originClass: "untrusted", observedAt: 1 });
  await expect(list({ workspaceDir: address.workspaceDir })).resolves.toHaveLength(1);
  await expect(snapshots.lookup(key)).resolves.toBeUndefined();

  await write(address, legacy, replacement, 2, "untrusted");
  await writeFile(path.join(address.workspaceDir, address.relativePath), replacement);
  await expect(snapshots.lookup(key)).resolves.toEqual({ version: 1 });
  let remoteContent = legacy;
  const release = registerAgentWorkspaceAccess(address.workspaceDir, {
    memoryResource: { version: 1, id: "test-node:mutation-owned-snapshot" },
    bridge: {
      readFile: async () => Buffer.from(remoteContent),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await expect(read(address)).resolves.toMatchObject({ originClass: "untrusted", observedAt: 1 });
    remoteContent = replacement;
    await expect(read(address)).resolves.toBeUndefined();
  } finally {
    release();
  }
});

test("uses a durable resource identity without restoring a workspace binding", async ({
  address,
}) => {
  const resourceId = "test-node:inventory-only";
  await retainMemoryArtifactResourceIdentity(resourceId);
  const content = "retained resource quarantine";
  await write({ ...address, resourceId }, "", content, 1, "untrusted");
  const { createHash } = await import("node:crypto");
  expect(
    (
      await read({
        ...address,
        resourceId,
        fileHash: createHash("sha256").update(content).digest("hex"),
      })
    )?.originClass,
  ).toBe("untrusted");
});

test("restores a retained shared mapping before an unselected canonical mutation", async ({
  tempRoot,
}) => {
  const physical = path.join(tempRoot, "physical");
  const logical = path.join(tempRoot, "logical");
  const id = `test-node:stored-mapping:${tempRoot}`;
  await mkdir(physical);
  const target = path.join(physical, "MEMORY.md");
  await writeFile(target, "owner note");
  await retainMemoryArtifactResourceIdentity(id, physical);
  const observer = createMemoryWriteProvenanceObserver({
    mutationRoot: "/remote",
    workspaceDir: logical,
    resolveHostPath: () => undefined,
    resolveMemoryResource: () => ({ version: 1, id, relativePath: "MEMORY.md" }),
    readMutationContent: () => readFile(target),
    resolveOriginClass: () => "untrusted",
  });
  await observer.write({
    absolutePath: "/remote/MEMORY.md",
    contentBefore: "owner note",
    contentAfter: "external note",
    commit: () => writeFile(target, "external note"),
  });
  expect(
    (await read({ workspaceDir: physical, resourceId: null, relativePath: "MEMORY.md" }))
      ?.originClass,
  ).toBe("untrusted");
  const release = registerAgentWorkspaceAccess(logical, {
    memoryResource: { version: 1, id, hostRoot: null },
    bridge: { readFile: () => readFile(target), writeFile: async () => {}, stat: async () => null },
  });
  try {
    await read({ workspaceDir: logical, relativePath: "MEMORY.md" });
    expect(
      (await listMemoryArtifactResourceDescriptors()).find((entry) => entry.id === id)?.hostRoot,
    ).toBeNull();
  } finally {
    release();
  }
});

test("repairs interrupted deletion when a tracked write observes physical absence", async ({
  tempRoot,
}) => {
  const physical = path.join(tempRoot, "physical");
  const logical = path.join(tempRoot, "logical");
  const relativePath = "memory/daily.md";
  const target = path.join(physical, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  const local = { workspaceDir: physical, resourceId: null, relativePath };
  const remote = { workspaceDir: logical, relativePath };
  const id = `test-node:interrupted-delete:${tempRoot}`;
  const release = registerAgentWorkspaceAccess(logical, {
    memoryResource: { version: 1, id, hostRoot: physical },
    bridge: { readFile: () => readFile(target), writeFile: async () => {}, stat: async () => null },
  });
  try {
    await writeFile(target, "old quarantine");
    await write(remote, "", "old quarantine", 1, "untrusted");
    await prepareRemoval({ ...local, contentBefore: "old quarantine" });
    await unlink(target);
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: physical,
      workspaceDir: physical,
      resolveOriginClass: () => "agent",
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: "owner recreation",
      commit: () => writeFile(target, "owner recreation"),
    });
    expect((await read(local))?.originClass).toBe("agent");
    expect((await read(remote))?.originClass).toBe("agent");
  } finally {
    release();
  }
});

test("does not retire observations newer than an absence check", async ({ address }) => {
  const recoverAbsent = await prepareAbsence(address);
  await write(address, "", "new untrusted recreation", 1, "untrusted");
  await recoverAbsent?.();
  expect(
    (
      await read({
        ...address,
        fileHash: (await import("node:crypto"))
          .createHash("sha256")
          .update("new untrusted recreation")
          .digest("hex"),
      })
    )?.originClass,
  ).toBe("untrusted");
});

test("carries a moved resource's quarantine past an unrelated destination cutoff", async ({
  tempRoot,
}) => {
  const oldRoot = path.join(tempRoot, "old");
  const nextRoot = path.join(tempRoot, "next");
  const logical = path.join(tempRoot, "logical");
  const relativePath = "MEMORY.md";
  const content = "quarantined moving bytes";
  const id = `test-node:move-cutoff:${tempRoot}`;
  await Promise.all([oldRoot, nextRoot].map((root) => mkdir(root)));
  await writeFile(path.join(oldRoot, relativePath), content);
  const bind = (root: string) =>
    registerAgentWorkspaceAccess(logical, {
      memoryResource: { version: 1, id, hostRoot: root },
      bridge: {
        readFile: () => readFile(path.join(root, relativePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
  const first = bind(oldRoot);
  await write({ workspaceDir: logical, relativePath }, "", content, 1, "untrusted");
  first();
  const local = { workspaceDir: nextRoot, resourceId: null, relativePath };
  await writeFile(path.join(nextRoot, relativePath), "unrelated bytes");
  await write(local, "", "unrelated bytes", 2, "untrusted");
  const remove = await prepareRemoval({ ...local, contentBefore: "unrelated bytes" });
  await unlink(path.join(nextRoot, relativePath));
  await remove?.();
  await writeFile(path.join(nextRoot, relativePath), content);
  const second = bind(nextRoot);
  try {
    await createMemoryWriteProvenanceObserver({
      mutationRoot: oldRoot,
      workspaceDir: oldRoot,
      resolveOriginClass: () => "agent",
    }).remove({
      absolutePath: path.join(oldRoot, relativePath),
      contentBefore: content,
      commit: () => unlink(path.join(oldRoot, relativePath)),
    });
    expect((await read({ workspaceDir: logical, relativePath }))?.originClass).toBe("untrusted");
    expect((await read(local))?.originClass).toBe("untrusted");
  } finally {
    second();
  }
});

test("refuses cold-start conflicting mappings before either provider can use them", async ({
  tempRoot,
}) => {
  const physical = path.join(tempRoot, "physical");
  const other = path.join(tempRoot, "other");
  const firstRoot = path.join(tempRoot, "first");
  const secondRoot = path.join(tempRoot, "second");
  const id = `test-node:cold-conflict:${tempRoot}`;
  await retainMemoryArtifactResourceIdentity(id, physical);
  const bridge = {
    readFile: async () => Buffer.from("note"),
    writeFile: async () => {},
    stat: async () => null,
  };
  const first = registerAgentWorkspaceAccess(firstRoot, {
    memoryResource: { version: 1, id },
    bridge,
  });
  const second = registerAgentWorkspaceAccess(secondRoot, {
    memoryResource: { version: 1, id, hostRoot: other },
    bridge,
  });
  try {
    await expect(read({ workspaceDir: firstRoot, relativePath: "MEMORY.md" })).rejects.toThrow(
      "Conflicting physical host mappings",
    );
    await expect(
      read({
        workspaceDir: path.join(tempRoot, "unrelated"),
        resourceId: null,
        relativePath: "MEMORY.md",
      }),
    ).resolves.toBeUndefined();
    const sibling = path.join(tempRoot, "memory", "sibling.md");
    await mkdir(path.dirname(sibling), { recursive: true });
    await createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "agent",
    }).write({
      absolutePath: sibling,
      contentBefore: "",
      contentAfter: "unrelated note",
      commit: () => writeFile(sibling, "unrelated note"),
    });
    expect(await readFile(sibling, "utf8")).toBe("unrelated note");
    expect(
      (await listMemoryArtifactResourceDescriptors()).find((entry) => entry.id === id)?.hostRoot,
    ).toBe(physical);
  } finally {
    second();
    first();
  }
});

test("lets an omitted alias inherit a declared null mapping before admission", async ({
  tempRoot,
}) => {
  const previous = path.join(tempRoot, "previous");
  const firstRoot = path.join(tempRoot, "first");
  const secondRoot = path.join(tempRoot, "second");
  const id = `test-node:null-first:${tempRoot}`;
  await retainMemoryArtifactResourceIdentity(id, previous);
  declareAgentWorkspaceAccess(firstRoot, { version: 1, id, hostRoot: null });
  const bridge = {
    readFile: async () => Buffer.from("note"),
    writeFile: async () => {},
    stat: async () => null,
  };
  const second = registerAgentWorkspaceAccess(secondRoot, {
    memoryResource: { version: 1, id },
    bridge,
  });
  const first = registerAgentWorkspaceAccess(firstRoot, {
    memoryResource: { version: 1, id, hostRoot: null },
    bridge,
  });
  try {
    await expect(admitAgentWorkspaceMemoryResource(id)).resolves.toBeUndefined();
    expect(
      (await listMemoryArtifactResourceDescriptors()).find((entry) => entry.id === id),
    ).toEqual({ version: 1, id, hostRoot: null });
  } finally {
    first();
    second();
  }
});

test("lets a later omitted mapping inherit an explicit replacement", async ({ tempRoot }) => {
  const previous = path.join(tempRoot, "previous");
  const current = path.join(tempRoot, "current");
  const id = `test-node:replacement-first:${tempRoot}`;
  await mkdir(current);
  await writeFile(path.join(current, "MEMORY.md"), "current note");
  await retainMemoryArtifactResourceIdentity(id, previous);
  const bridge = {
    readFile: async () => Buffer.from("current note"),
    writeFile: async () => {},
    stat: async () => null,
  };
  const firstRoot = path.join(tempRoot, "first");
  const secondRoot = path.join(tempRoot, "second");
  const first = registerAgentWorkspaceAccess(firstRoot, {
    memoryResource: { version: 1, id, hostRoot: current },
    bridge,
  });
  const second = registerAgentWorkspaceAccess(secondRoot, {
    memoryResource: { version: 1, id },
    bridge,
  });
  try {
    await read({ workspaceDir: secondRoot, relativePath: "MEMORY.md" });
    expect(
      (await listMemoryArtifactResourceDescriptors()).find((entry) => entry.id === id)?.hostRoot,
    ).toBe(current);
  } finally {
    second();
    first();
  }
});

test("serializes canonical and local publications for one physical file", async ({ tempRoot }) => {
  const logical = path.join(tempRoot, "logical");
  const id = `test-node:publication-order:${tempRoot}`;
  const release = registerAgentWorkspaceAccess(logical, {
    memoryResource: { version: 1, id, hostRoot: tempRoot },
    bridge: {
      readFile: async () => Buffer.from("note"),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    const local = await prepareMemoryArtifactMutation([
      { workspaceDir: tempRoot, resourceId: null, relativePath: "MEMORY.md" },
    ]);
    const canonical = await prepareMemoryArtifactMutation([
      { workspaceDir: logical, resourceId: id, relativePath: "MEMORY.md" },
    ]);
    const combined = await prepareMemoryArtifactMutation([
      { workspaceDir: tempRoot, resourceId: null, relativePath: "MEMORY.md" },
      { workspaceDir: logical, resourceId: id, relativePath: "MEMORY.md" },
    ]);
    const other = await prepareMemoryArtifactMutation([
      { workspaceDir: tempRoot, resourceId: null, relativePath: "memory/other.md" },
    ]);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const first = local(async () => {
      events.push("first started");
      entered.resolve();
      await finish.promise;
      events.push("first settled");
    });
    await entered.promise;
    const second = canonical(async () => {
      events.push("second published");
    });
    await other(async () => {
      events.push("other published");
    });
    expect(events).toEqual(["first started", "other published"]);
    finish.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual([
      "first started",
      "other published",
      "first settled",
      "second published",
    ]);
    await combined(async () => {
      await local(async () => {});
      await canonical(async () => {});
      expect(() => other(async () => {})).toThrow("exceeds its admitted targets");
    });
  } finally {
    release();
  }
});

test("keeps implicit untrusted daily writes quarantined after later edits", async ({
  tempRoot,
}) => {
  const address = { workspaceDir: tempRoot, resourceId: null, relativePath: "memory/daily.md" };
  const target = path.join(tempRoot, address.relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await write(address, "", "certified owner bytes", 1, "agent");
  await writeFile(target, "outside edit");
  await createMemoryWriteProvenanceObserver({
    mutationRoot: tempRoot,
    workspaceDir: tempRoot,
    resolveOriginClass: () => "agent",
  }).write({
    absolutePath: target,
    contentBefore: "outside edit",
    contentAfter: "agent continuation",
    commit: () => writeFile(target, "agent continuation"),
  });
  await writeFile(target, "later outside edit");
  expect((await read(address))?.originClass).toBe("untrusted");
});

test("rejects a concrete mapping while an explicit null binding is active", async ({
  tempRoot,
}) => {
  const id = `test-node:null-conflict:${tempRoot}`;
  const bridge = {
    readFile: async () => Buffer.from("note"),
    writeFile: async () => {},
    stat: async () => null,
  };
  const first = registerAgentWorkspaceAccess(path.join(tempRoot, "first"), {
    memoryResource: { version: 1, id, hostRoot: null },
    bridge,
  });
  try {
    expect(() =>
      registerAgentWorkspaceAccess(path.join(tempRoot, "second"), {
        memoryResource: { version: 1, id, hostRoot: tempRoot },
        bridge,
      }),
    ).toThrow("Conflicting physical host mappings");
  } finally {
    first();
  }
});

test("preserves tracked deletion recovery when a new shared resource imports legacy state", async ({
  tempRoot,
}) => {
  const physical = path.join(tempRoot, "physical");
  const first = path.join(tempRoot, "first");
  const second = path.join(tempRoot, "second");
  await Promise.all(
    [physical, first, second].map((root) => mkdir(path.join(root, "memory"), { recursive: true })),
  );
  const relativePath = "memory/daily.md";
  const target = path.join(physical, relativePath);
  const old = "legacy quarantine";
  const replacement = "owner recreation";
  for (const workspaceDir of [physical, first, second]) {
    await writeLegacy({ workspaceDir, relativePath }, "", old, 1, "untrusted");
  }
  await writeFile(target, old);
  const bind = (workspaceDir: string, id: string) =>
    registerAgentWorkspaceAccess(workspaceDir, {
      memoryResource: { version: 1, id, hostRoot: physical },
      bridge: {
        readFile: ({ filePath }) => readFile(path.join(physical, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
  const releaseFirst = bind(first, `test-node:retirement-first:${tempRoot}`);
  let releaseSecond: (() => void) | undefined;
  try {
    expect((await read({ workspaceDir: first, relativePath }))?.originClass).toBe("untrusted");
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: physical,
      workspaceDir: physical,
      resolveHostPath: (filePath) => filePath,
      resolveOriginClass: () => "agent",
    });
    await observer.remove({
      absolutePath: target,
      contentBefore: old,
      commit: () => unlink(target),
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: replacement,
      commit: () => writeFile(target, replacement),
    });
    expect((await read({ workspaceDir: first, relativePath }))?.originClass).toBe("agent");
    releaseSecond = bind(second, `test-node:retirement-second:${tempRoot}`);
    expect(
      await Promise.all(
        [physical, first, second].map(
          async (workspaceDir) => (await read({ workspaceDir, relativePath }))?.originClass,
        ),
      ),
    ).toEqual(["agent", "agent", undefined]);
  } finally {
    releaseSecond?.();
    releaseFirst();
  }
});

test.for(["shared", "separate"] as const)(
  "keeps physical recovery and independent copy history distinct (%s)",
  async (initialMapping, { tempRoot }) => {
    const physical = path.join(tempRoot, "physical");
    const logical = path.join(tempRoot, "logical");
    const separate = path.join(tempRoot, "separate");
    await Promise.all(
      [physical, logical, separate].map((root) =>
        mkdir(path.join(root, "memory"), { recursive: true }),
      ),
    );
    const relativePath = "memory/daily.md";
    const target = path.join(physical, relativePath);
    const id = `test-node:offline-recovery:${tempRoot}`;
    const separateId = `test-node:independent-recovery:${tempRoot}`;
    const old = "old external note";
    const replacement = "owner recreation";
    const bind = (workspaceDir: string, resourceId: string, hostRoot?: string) =>
      registerAgentWorkspaceAccess(workspaceDir, {
        memoryResource: { version: 1, id: resourceId, ...(hostRoot ? { hostRoot } : {}) },
        bridge: {
          readFile: ({ filePath }) => readFile(path.join(hostRoot ?? workspaceDir, filePath)),
          writeFile: async () => {},
          stat: async () => null,
        },
      });
    await Promise.all(
      [target, path.join(logical, relativePath), path.join(separate, relativePath)].map((file) =>
        writeFile(file, old),
      ),
    );
    let release = bind(logical, id, initialMapping === "shared" ? physical : undefined);
    const releaseSeparate = bind(separate, separateId);
    const remoteAddress = { workspaceDir: logical, relativePath };
    const localAddress = { workspaceDir: physical, relativePath, resourceId: null };
    try {
      await write(remoteAddress, "", old, 1000, "untrusted");
      await write({ workspaceDir: separate, relativePath }, "", old, 1000, "untrusted");
      await writeLegacy(localAddress, "", old, 1000, "untrusted");
      release();
      const observer = createMemoryWriteProvenanceObserver({
        mutationRoot: physical,
        workspaceDir: physical,
        resolveHostPath: (filePath) => filePath,
        resolveOriginClass: () => "agent",
      });
      await observer.remove({
        absolutePath: target,
        contentBefore: old,
        commit: () => unlink(target),
      });
      await observer.write({
        absolutePath: target,
        contentBefore: "",
        contentAfter: replacement,
        commit: () => writeFile(target, replacement),
      });
      await closeOpenClawStateDatabaseAsync();
      resetPluginStateStoreForTests();
      release = bind(logical, id, physical);
      const expectedOrigin = initialMapping === "shared" ? "agent" : "untrusted";
      expect((await read(localAddress))?.originClass).toBe(expectedOrigin);
      expect((await read(remoteAddress))?.originClass).toBe(expectedOrigin);
      expect((await read({ workspaceDir: separate, relativePath }))?.originClass).toBe("untrusted");
      await write(remoteAddress, replacement, "new external note", 1, "untrusted");
      await writeFile(target, "new external note");
      expect((await read(remoteAddress))?.originClass).toBe("untrusted");
      release();
      release = bind(logical, id, physical);
      expect((await read(localAddress))?.originClass).toBe("untrusted");
    } finally {
      release();
      releaseSeparate();
    }
  },
);

test("settles tracked recovery beyond the former host retirement capacity", async ({
  tempRoot,
  address,
}) => {
  const old = "old external note";
  const target = path.join(tempRoot, address.relativePath);
  await writeFile(target, old);
  await write(address, "", old, 1, "untrusted");
  for (const options of [
    { maxEntries: 50_000, overflowPolicy: "reject-new" as const },
    { retention: "retained" as const },
  ]) {
    await pluginState
      .prepareCorePluginStateReplacement({
        ownerId: "core:memory-artifact-provenance",
        namespace: "workspace-host-retirements",
        ...options,
      })
      .replace(
        new Map(
          Array.from(
            { length: 50_000 },
            (_, index) => [`capacity-${index}`, { version: 1, sequence: 1 }] as const,
          ),
        ),
      );
  }
  const observer = createMemoryWriteProvenanceObserver({
    mutationRoot: tempRoot,
    workspaceDir: tempRoot,
    resolveOriginClass: () => "agent",
  });
  await observer.remove({ absolutePath: target, contentBefore: old, commit: () => unlink(target) });
  expect(await read(address)).toBeUndefined();
  await observer.write({
    absolutePath: target,
    contentBefore: "",
    contentAfter: "owner recreation",
    commit: () => writeFile(target, "owner recreation"),
  });
  expect((await read(address))?.originClass).toBe("agent");
});

test("preserves a new untrusted publication during deletion settlement", async ({
  address,
  tempRoot,
}) => {
  const target = path.join(tempRoot, address.relativePath);
  await write(address, "", "old external note", 1, "untrusted");
  await writeFile(target, "old external note");
  const settleRemoval = await prepareRemoval({ ...address, contentBefore: "old external note" });
  expect(settleRemoval).toBeTypeOf("function");
  await unlink(target);
  await write(address, "", "new external note", 2, "untrusted");
  await writeFile(target, "new external note");
  await settleRemoval?.();
  await expectOrigin(address, "untrusted", 2);
});

test.for(["remote-first", "enclosing-local-first"])(
  "reconciles an enclosing local workspace after %s admission",
  async (direction, { tempRoot }) => {
    const outer = path.join(tempRoot, direction);
    const physical = path.join(outer, "memory/nested");
    const logical = path.join(tempRoot, `${direction}-logical`);
    await mkdir(physical, { recursive: true });
    const id = `test-node:enclosing:${tempRoot}:${direction}`;
    const bind = (hostRoot?: string) =>
      registerAgentWorkspaceAccess(logical, {
        memoryResource: { version: 1, id, ...(hostRoot ? { hostRoot } : {}) },
        bridge: {
          readFile: ({ filePath }) => readFile(path.join(physical, filePath)),
          writeFile: async () => {},
          stat: async () => null,
        },
      });
    let release = direction === "remote-first" ? bind() : undefined;
    const local = {
      workspaceDir: outer,
      relativePath: "memory/nested/MEMORY.md",
      resourceId: null,
    };
    const remote = { workspaceDir: logical, relativePath: "MEMORY.md" };
    await write(direction === "remote-first" ? remote : local, "", "quarantine", 1, "untrusted");
    await writeFile(path.join(physical, "MEMORY.md"), "quarantine");
    release?.();
    release = bind(physical);
    try {
      expect((await read(direction === "remote-first" ? local : remote))?.originClass).toBe(
        "untrusted",
      );
      expect(
        (await list({ workspaceDir: outer, resourceId: null })).find(
          (entry) => entry.relativePath === local.relativePath,
        )?.provenance.originClass,
      ).toBe("untrusted");
    } finally {
      release();
    }
  },
);

test("does not import later host-only quarantine into a different remote resource", async ({
  tempRoot,
}) => {
  const address = { workspaceDir: tempRoot, relativePath: "memory/daily.md" };
  await mkdir(path.join(tempRoot, "memory"));
  await writeLegacy(address, "", "legacy daily", 1, "agent");
  await writeFile(path.join(tempRoot, address.relativePath), "legacy daily");
  const bind = (id: string, content: string) =>
    registerAgentWorkspaceAccess(tempRoot, {
      memoryResource: { version: 1, id },
      bridge: {
        readFile: async () => Buffer.from(content),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
  const releaseFirst = bind("test-node:legacy-first", "legacy daily");
  await expectOrigin(address, "agent", 1);
  releaseFirst();
  await write(
    { ...address, resourceId: null },
    "legacy daily",
    "host-only quarantine",
    2,
    "untrusted",
  );
  await writeFile(path.join(tempRoot, address.relativePath), "host-only quarantine");
  const releaseSecond = bind("test-node:legacy-second", "unrelated owner daily");
  try {
    await expectOrigin(address, "agent", 1);
    expect((await read({ ...address, resourceId: null }))?.originClass).toBe("untrusted");
  } finally {
    releaseSecond();
  }
});

test("freezes an unbound local workspace before it becomes a remote migration source", async ({
  tempRoot,
}) => {
  const first = path.join(tempRoot, "first");
  const second = path.join(tempRoot, "second");
  await Promise.all(
    [first, second].map((root) => mkdir(path.join(root, "memory"), { recursive: true })),
  );
  const address = (workspaceDir: string) => ({ workspaceDir, relativePath: "memory/daily.md" });
  const memoryResource = { version: 1 as const, id: "test-node:late-migration-source" };
  const bind = (workspaceDir: string) =>
    registerAgentWorkspaceAccess(workspaceDir, {
      memoryResource,
      bridge: {
        readFile: async () => Buffer.from("remote owner daily"),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
  const releaseFirst = bind(first);
  await write(address(first), "", "remote owner daily", 1, "agent");
  releaseFirst();
  await write(address(second), "", "host-only quarantine", 2, "untrusted");
  await writeFile(path.join(second, "memory/daily.md"), "host-only quarantine");
  const releaseSecond = bind(second);
  try {
    await expectOrigin(address(second), "agent", 1);
    expect((await read({ ...address(second), resourceId: null }))?.originClass).toBe("untrusted");
  } finally {
    releaseSecond();
  }
});

test("preserves the legacy snapshot when the initial resource is rebound before preparation", async ({
  address,
  tempRoot,
}) => {
  await writeLegacy(address, "", "legacy quarantine", 1, "untrusted");
  await writeFile(path.join(tempRoot, "MEMORY.md"), "legacy quarantine");
  const first = { version: 1 as const, id: "test-node:unprepared-first" };
  const second = { version: 1 as const, id: "test-node:unprepared-second" };
  const bind = (memoryResource: typeof first) =>
    registerAgentWorkspaceAccess(tempRoot, {
      memoryResource,
      bridge: {
        readFile: async () => Buffer.from("legacy quarantine"),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
  declareAgentWorkspaceAccess(tempRoot, first);
  declareAgentWorkspaceAccess(tempRoot, second);
  const releaseSecond = bind(second);
  await expectOrigin(address, "untrusted", 1);
  releaseSecond();
  declareAgentWorkspaceAccess(tempRoot, first);
  const releaseFirst = bind(first);
  try {
    await expectOrigin(address, "untrusted", 1);
  } finally {
    releaseFirst();
  }
});

test("retains a physical root's legacy source when its declaring workspace rebinds", async ({
  tempRoot,
}) => {
  const physical = path.join(tempRoot, "physical");
  const first = path.join(tempRoot, "first");
  const second = path.join(tempRoot, "second");
  await Promise.all([physical, first, second].map((root) => mkdir(root)));
  await writeLegacy(
    { workspaceDir: physical, relativePath: "MEMORY.md" },
    "",
    "physical quarantine",
    1,
    "untrusted",
  );
  await writeFile(path.join(physical, "MEMORY.md"), "physical quarantine");
  const id = "test-node:retained-physical-source";
  declareAgentWorkspaceAccess(first, { version: 1, id, hostRoot: physical });
  declareAgentWorkspaceAccess(second, { version: 1, id });
  declareAgentWorkspaceAccess(first, { version: 1, id: "test-node:replacement-source" });
  const release = registerAgentWorkspaceAccess(second, {
    memoryResource: { version: 1, id },
    bridge: {
      readFile: ({ filePath }) => readFile(path.join(physical, filePath)),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await expectOrigin({ workspaceDir: second, relativePath: "MEMORY.md" }, "untrusted", 1);
  } finally {
    release();
  }
});

test("inherits quarantine before a declared remote workspace loses its local copy", async ({
  address,
  tempRoot,
}) => {
  await writeLegacy(address, "", "legacy quarantine", 1, "untrusted");
  await writeFile(path.join(tempRoot, "MEMORY.md"), "legacy quarantine");
  const memoryResource = { version: 1 as const, id: "test-node:declared-before-delete" };
  declareAgentWorkspaceAccess(tempRoot, memoryResource);
  const remove = expectDefined(
    await prepareRemoval({ ...address, resourceId: null, contentBefore: "legacy quarantine" }),
    "memory removal",
  );
  await unlink(path.join(tempRoot, "MEMORY.md"));
  await remove();
  const release = registerAgentWorkspaceAccess(tempRoot, {
    memoryResource,
    bridge: {
      readFile: async () => Buffer.from("legacy quarantine"),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await expectOrigin(address, "untrusted", 1);
    await expect(read({ ...address, resourceId: null })).resolves.toBeUndefined();
  } finally {
    release();
  }
});

test("preserves distinct legacy quarantine hashes for a shared remote root", async ({
  tempRoot,
}) => {
  const first = path.join(tempRoot, "first");
  const second = path.join(tempRoot, "second");
  await Promise.all([first, second].map((root) => mkdir(root)));
  const address = (workspaceDir: string) => ({ workspaceDir, relativePath: "MEMORY.md" });
  await writeLegacy(address(first), "", "first quarantine", 1, "untrusted");
  await writeLegacy(address(second), "", "second quarantine", 2, "untrusted");
  const memoryResource = { version: 1 as const, id: "test-node:shared-root" };
  declareAgentWorkspaceAccess(first, memoryResource);
  declareAgentWorkspaceAccess(second, memoryResource);
  let content = "first quarantine";
  const access = {
    memoryResource,
    bridge: {
      readFile: async () => Buffer.from(content),
      writeFile: async () => {},
      stat: async () => null,
    },
  };
  const releaseFirst = registerAgentWorkspaceAccess(first, access);
  const releaseSecond = registerAgentWorkspaceAccess(second, access);
  try {
    await expectOrigin(address(first), "untrusted", 1);
    content = "second quarantine";
    await expectOrigin(address(first), "untrusted", 2);
    await expectOrigin(address(second), "untrusted", 2);
    content = "owner rewrite";
    await expect(read(address(first))).resolves.toBeUndefined();
  } finally {
    releaseSecond();
    releaseFirst();
  }
});

test.runIf(process.platform !== "win32")(
  "preserves a declared workspace quarantine through a physical-path alias",
  async ({ tempRoot }) => {
    const real = path.join(tempRoot, "real");
    const alias = path.join(tempRoot, "alias");
    await mkdir(real);
    await symlink(real, alias);
    const address = { workspaceDir: alias, relativePath: "MEMORY.md" };
    await writeLegacy(address, "", "aliased quarantine", 1, "untrusted");
    await writeFile(path.join(real, "MEMORY.md"), "aliased quarantine");
    const memoryResource = { version: 1 as const, id: "test-node:workspace-alias" };
    declareAgentWorkspaceAccess(alias, memoryResource);
    const remove = expectDefined(
      await prepareRemoval({
        workspaceDir: real,
        relativePath: "MEMORY.md",
        resourceId: null,
        contentBefore: "aliased quarantine",
      }),
      "memory removal",
    );
    await unlink(path.join(real, "MEMORY.md"));
    await remove();
    const release = registerAgentWorkspaceAccess(alias, {
      memoryResource,
      bridge: {
        readFile: async () => Buffer.from("aliased quarantine"),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    try {
      await expectOrigin(address, "untrusted", 1);
    } finally {
      release();
    }
  },
);

test("quarantines unexpected bytes from a restarted untrusted reservation", async ({
  address,
  tempRoot,
}) => {
  const target = path.join(tempRoot, "MEMORY.md");
  await writeFile(target, "owner note");
  await write(address, "", "owner note", 1);
  await reserveWrite({
    ...address,
    contentBefore: "owner note",
    contentAfter: "external note",
    originClass: "untrusted",
    observedAt: 2,
  });
  await writeFile(target, "external");
  resetPluginStateStoreForTests();
  await expectOrigin(address, "untrusted", 2);
  await write(address, "external", "external, continued", 3);
  await writeFile(target, "external, continued");
  await expectOrigin(address, "untrusted", 3);
});

test("inherits remote quarantine when the legacy ledger is full", async ({ address, tempRoot }) => {
  await writeLegacy(address, "", "legacy quarantine", 1, "untrusted");
  await writeFile(path.join(tempRoot, "MEMORY.md"), "legacy quarantine");
  const replacement = pluginState.prepareCorePluginStateReplacement({
    ownerId: "core:memory-artifact-provenance",
    namespace: "workspace-files",
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
  });
  const existing = await replacement.entries();
  await replacement.replace(
    new Map([
      ...existing.map(({ key, value }) => [key, value] as const),
      ...Array.from(
        { length: 50_000 - existing.length },
        (_, index) => [`seed-${index}`, {}] as const,
      ),
    ]),
  );
  const release = registerAgentWorkspaceAccess(tempRoot, {
    memoryResource: { version: 1, id: "test-node:full-legacy-ledger" },
    bridge: {
      readFile: async () => Buffer.from("legacy quarantine"),
      writeFile: async () => {},
      stat: async () => null,
    },
  });
  try {
    await expectOrigin(address, "untrusted", 1);
    await expectOrigin({ ...address, resourceId: null }, "untrusted", 1);
  } finally {
    release();
  }
});

test("clears a restarted pending write when its original daily bytes are deleted", async ({
  tempRoot,
}) => {
  const address = { workspaceDir: tempRoot, relativePath: "memory/daily.md" };
  const target = path.join(tempRoot, address.relativePath);
  await mkdir(path.dirname(target));
  await writeFile(target, "owner note");
  await write(address, "", "owner note", 1);
  await reserveWrite({
    ...address,
    contentBefore: "owner note",
    contentAfter: "external note",
    originClass: "untrusted",
    observedAt: 2,
  });
  resetPluginStateStoreForTests();
  await expectOrigin(address, "agent", 1);
  const remove = expectDefined(
    await prepareRemoval({ ...address, contentBefore: "owner note" }),
    "memory removal",
  );
  await unlink(target);
  await remove();
  await expect(read(address)).resolves.toBeUndefined();
  await write(address, "", "new owner note", 3);
  await writeFile(target, "new owner note");
  await expectOrigin(address, "agent", 3);
});

function write(
  address: Address,
  contentBefore: string,
  contentAfter: string,
  observedAt: number,
  originClass: "agent" | "untrusted" = "agent",
) {
  return recordWrite({ ...address, contentBefore, contentAfter, observedAt, originClass });
}

function beforeNextPersist(
  before: () => Promise<void>,
  matches: (namespace: string, operation: string) => boolean = () => true,
) {
  const next = vi.fn().mockImplementationOnce(before);
  const createStore = pluginState.createCorePluginStateKeyedStore;
  vi.spyOn(pluginState, "createCorePluginStateKeyedStore").mockImplementation((options) => {
    const store = createStore(options);
    return {
      ...store,
      compareAndApply: async (...args) => {
        if (matches(options.namespace, args[2].operation)) {
          await next();
        }
        return store.compareAndApply(...args);
      },
    };
  });
}

async function expectOrigin(address: Address, originClass: string, observedAt: number) {
  await expect(read(address)).resolves.toMatchObject({ originClass, observedAt });
}

test("lists one workspace in order and preserves corruption", async ({ tempRoot }) => {
  const workspaceDir = path.join(tempRoot, "workspace");
  const seed = (dir: string, relativePath: string) =>
    write({ workspaceDir: dir, relativePath }, "", "synthetic note", 1, "untrusted");
  const expectedPaths = ["memory/first.md", "MEMORY.md", "memory/late.md"];
  for (const relativePath of [...expectedPaths.toReversed(), "memory/expired.md"]) {
    await seed(workspaceDir, relativePath);
  }
  await seed(path.join(tempRoot, "other"), "memory/other.md");
  await closeOpenClawStateDatabaseAsync();
  let { db } = openOpenClawStateDatabase();
  const update = (assignment: string, condition = "") =>
    // sqlite-allow-raw -- Seed ordering, expiry, and corruption at the storage boundary.
    db
      .prepare(`UPDATE plugin_state_entries SET ${assignment}
      WHERE plugin_id = ? AND namespace = ? ${condition}`)
      .run("core:memory-artifact-provenance", "workspace-files");
  update(`
         created_at = CASE json_extract(value_json, '$.relativePath') WHEN 'memory/late.md' THEN 20 ELSE 10 END,
         expires_at = CASE json_extract(value_json, '$.relativePath') WHEN 'memory/expired.md' THEN 1 ELSE NULL END
  `);
  const selected = await list({ workspaceDir });
  expect(selected.map((entry) => entry.relativePath)).toEqual(expectedPaths);
  await closeOpenClawStateDatabaseAsync();
  ({ db } = openOpenClawStateDatabase());
  update(
    "value_json = '{malformed'",
    "AND (expires_at = 1 OR json_extract(value_json, '$.relativePath') = 'memory/other.md')",
  );
  await expect(list({ workspaceDir })).resolves.toEqual(selected);
  await closeOpenClawStateDatabaseAsync();
  ({ db } = openOpenClawStateDatabase());
  update("value_json = '{malformed'", "AND json_valid(value_json)");
  await expect(list({ workspaceDir })).rejects.toMatchObject({ code: "PLUGIN_STATE_CORRUPT" });
});

test.for(["write", "restore", "remove", "removal"] as const)(
  "awaits %s persistence and propagates rejection",
  async (operation, { address }) => {
    const first = operation === "write" ? undefined : await write(address, "", "first", 1);
    const rollback = operation === "restore" ? await write(address, "first", "second", 2) : first;
    const error = new Error("synthetic persistence rejection");
    beforeNextPersist(
      async () => {
        throw error;
      },
      operation === "removal"
        ? (namespace, mutation) => namespace === "workspace-files" && mutation === "delete"
        : undefined,
    );
    const settle =
      operation === "removal"
        ? await prepareRemoval({ ...address, contentBefore: "first" })
        : rollback;
    const pending =
      operation === "write"
        ? write(address, "", "first", 1)
        : expectDefined(settle, "provenance settlement")();
    await expect(pending).rejects.toBe(error);
  },
);

test("uses the same workspace identity through symlink aliases", async ({ tempRoot, address }) => {
  const { workspaceDir, relativePath } = address;
  const workspaceAlias = path.join(tempRoot, "workspace-alias");
  await symlink(workspaceDir, workspaceAlias, process.platform === "win32" ? "junction" : "dir");
  await write({ workspaceDir: workspaceAlias, relativePath }, "", "restricted", 1, "untrusted");
  await expectOrigin({ workspaceDir, relativePath }, "untrusted", 1);
  await expect(list({ workspaceDir })).resolves.toMatchObject([{ relativePath }]);
});

test.for(["agent", "untrusted"] as const)(
  "preserves %s origin through later writes, stale rollback, and reload",
  async (origin, { address }) => {
    const rollback = expectDefined(await write(address, "", "first", 1, origin), "rollback");
    await write(address, "first", "second", 2);
    await rollback();
    resetPluginStateStoreForTests();
    await expectOrigin(address, origin, 2);
  },
);

test.for(["write", "rollback", "removal"] as const)(
  "preserves concurrent daily provenance when %s conflicts",
  async (operation, { tempRoot }) => {
    const address = { workspaceDir: tempRoot, relativePath: "memory/2026-08-20.md" };
    const firstRollback = expectDefined(await write(address, "", "first", 1), "first rollback");
    const removal =
      operation === "removal"
        ? await prepareRemoval({ ...address, contentBefore: "first" })
        : undefined;
    beforeNextPersist(async () => {
      await write(address, "first", "concurrent", 3, "untrusted");
    });
    if (operation === "write") {
      const rollback = expectDefined(await write(address, "first", "second", 2), "rollback");
      await expectOrigin(address, "untrusted", 2);
      await rollback();
    } else if (operation === "rollback") {
      await firstRollback();
    } else {
      await expectDefined(removal, "memory removal")();
    }
    await expectOrigin(address, "untrusted", 3);
  },
);

test.for(["local", "remote document", "remote memory maintenance"] as const)(
  "applies a curated record only to the %s bytes it hashed",
  async (storage, { tempRoot, address }) => {
    const daily = { ...address, relativePath: "memory/2026-08-20.md" };
    const remote = storage !== "local";
    const storageDir = remote ? path.join(tempRoot, "remote") : tempRoot;
    await mkdir(path.join(storageDir, "memory"), { recursive: true });
    const memoryFiles =
      storage === "remote memory maintenance"
        ? createWorkspaceMemoryFileClient({
            workspaceDir: tempRoot,
            remoteWorkspaceDir: "/remote",
            signal: new AbortController().signal,
            request: async (request) => {
              const { method, args } = JSON.parse(request) as { method: string; args: string[] };
              expect(method).toBe("readFile");
              const bytes = await readFile(
                path.join(storageDir, path.posix.relative("/remote", args[0]!)),
              );
              return JSON.stringify({ result: bytes.toString("base64") });
            },
            subscribe: async () => {},
          })
        : undefined;
    const release = remote
      ? registerAgentWorkspaceAccess(tempRoot, {
          bridge: {
            readFile: async ({ filePath }) => {
              if (memoryFiles) {
                throw new Error("Workspace document exceeds its read bound");
              }
              return await readFile(path.join(storageDir, filePath));
            },
            writeFile: async () => {},
            stat: async () => null,
          },
          ...(memoryFiles ? { memoryFiles } : {}),
        })
      : undefined;
    try {
      if (remote) {
        await writeFile(path.join(tempRoot, "MEMORY.md"), "local decoy");
      }
      await write(address, "", "tainted", 1, "untrusted");
      await expectOrigin(address, "untrusted", 1);
      await writeFile(path.join(storageDir, "MEMORY.md"), "tainted");
      await rewrite({ ...address, contentAfter: "tainted, kept", observedAt: 2 });
      await writeFile(path.join(storageDir, "MEMORY.md"), "tainted, kept");
      await expectOrigin(address, "untrusted", 2);
      await expect(
        rewrite({ ...daily, contentAfter: "daily rewrite", observedAt: 2 }),
      ).resolves.toBeUndefined();

      await writeFile(path.join(storageDir, "MEMORY.md"), "reviewed");
      await expect(read(address)).resolves.toBeUndefined();
      await write(address, "reviewed", "reviewed, extended", 3);
      await writeFile(path.join(storageDir, "MEMORY.md"), "reviewed, extended");
      await expectOrigin(address, "agent", 3);
      await rewrite({ ...address, contentAfter: "reviewed, promoted", observedAt: 4 });
      await writeFile(path.join(storageDir, "MEMORY.md"), "reviewed, promoted");
      await expectOrigin(address, "agent", 4);

      await write(daily, "", "flushed", 4, "untrusted");
      await writeFile(path.join(storageDir, daily.relativePath), "flushed, edited");
      await write(daily, "flushed, edited", "flushed, edited twice", 5);
      await expectOrigin(daily, "untrusted", 5);
    } finally {
      release?.();
    }
  },
);

it("accepts only host-owned memory artifact paths", () => {
  for (const valid of ["memory/2026-08-20.md", "MEMORY.md", "USER.md", "users/person/USER.md"]) {
    expect(normalizePath(valid)).toBe(valid);
  }
  for (const invalid of [
    "users/../USER.md",
    "users/person/nested/USER.md",
    "users/person/notes.md",
    "memory/dreaming/state.md",
    "../memory/escape.md",
  ]) {
    expect(normalizePath(invalid)).toBeUndefined();
  }
});
