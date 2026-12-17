import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resourceWorkspaceKey } from "../memory/memory-artifact-identity.js";
import {
  listMemoryArtifactProvenance,
  readMemoryArtifactProvenance,
  reserveMemoryArtifactWriteProvenance,
} from "../memory/memory-artifact-provenance.js";
import {
  prepareCorePluginStateReplacement,
  resetPluginStateStoreForTests,
} from "../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { createApplyPatchTool } from "./apply-patch.js";
import {
  createMemoryWriteProvenanceObserver,
  withMemoryWriteProvenance,
} from "./memory-write-provenance.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import {
  listAgentWorkspaceMemoryResourceIds,
  registerAgentWorkspaceAccess,
} from "./workspace-access.js";

afterEach(() => resetPluginStateStoreForTests());

it("keeps a surviving memory target quarantined when apply_patch unlinks its alias", async () => {
  await withStateDirEnv("openclaw-memory-unlink-alias-", async ({ tempRoot }) => {
    const relativePath = "memory/daily.md";
    const target = path.join(tempRoot, relativePath);
    const alias = path.join(tempRoot, "alias.txt");
    const address = { workspaceDir: tempRoot, resourceId: null, relativePath };
    await fs.mkdir(path.dirname(target), { recursive: true });
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "untrusted",
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: "external note",
      commit: () => fs.writeFile(target, "external note"),
    });
    await fs.symlink(relativePath, alias);
    const tool = createApplyPatchTool({
      cwd: tempRoot,
      workspaceOnly: false,
      memoryWriteProvenance: observer,
    });
    await tool.execute("unlink-alias", {
      input: "*** Begin Patch\n*** Delete File: alias.txt\n*** End Patch",
    });
    await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(target, "utf8")).toBe("external note");
    expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
  });
});

it("classifies a non-Markdown alias through its canonical shared memory target", async () => {
  await withStateDirEnv("openclaw-memory-file-alias-", async ({ tempRoot }) => {
    const physical = path.join(tempRoot, "physical");
    const logical = path.join(tempRoot, "logical");
    const relativePath = "memory/daily.md";
    const target = path.join(physical, relativePath);
    const alias = path.join(tempRoot, "note.txt");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "owner note");
    await fs.symlink(target, alias);
    const release = registerAgentWorkspaceAccess(logical, {
      memoryResource: { version: 1, id: `test-node:file-alias:${tempRoot}`, hostRoot: physical },
      bridge: {
        readFile: () => fs.readFile(target),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    try {
      const observer = createMemoryWriteProvenanceObserver({
        mutationRoot: tempRoot,
        workspaceDir: tempRoot,
        resolveOriginClass: () => "untrusted",
      });
      expect(await observer.classifies(alias)).toBe(true);
      await observer.write({
        absolutePath: alias,
        contentBefore: "owner note",
        contentAfter: "untrusted alias write",
        commit: () => fs.writeFile(alias, "untrusted alias write"),
      });
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: physical,
            resourceId: null,
            relativePath,
          })
        )?.originClass,
      ).toBe("untrusted");
      expect(
        (await readMemoryArtifactProvenance({ workspaceDir: logical, relativePath }))?.originClass,
      ).toBe("untrusted");
    } finally {
      release();
    }
  });
});

it("preserves local quarantine while replacement publication is interrupted", async () => {
  await withStateDirEnv("openclaw-memory-local-interrupted-", async ({ tempRoot }) => {
    const absolutePath = path.join(tempRoot, "MEMORY.md");
    const address = { workspaceDir: tempRoot, relativePath: "MEMORY.md", resourceId: null };
    let originClass: "agent" | "untrusted" = "untrusted";
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => originClass,
    });
    await observer.write({
      absolutePath,
      contentBefore: "",
      contentAfter: "existing quarantine",
      commit: () => fs.writeFile(absolutePath, "existing quarantine"),
    });
    originClass = "agent";
    await expect(
      observer.write({
        absolutePath,
        contentBefore: "existing quarantine",
        contentAfter: "replacement",
        commit: async () => {
          resetPluginStateStoreForTests();
          expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
          throw new Error("interrupted before publication");
        },
      }),
    ).rejects.toThrow("interrupted before publication");
    expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
    await expect(
      observer.write({
        absolutePath,
        contentBefore: "existing quarantine",
        contentAfter: "replacement",
        commit: async () => {
          await fs.writeFile(absolutePath, "partial");
          resetPluginStateStoreForTests();
          expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
          throw new Error("interrupted during publication");
        },
      }),
    ).rejects.toThrow("interrupted during publication");
    expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
  });
});

it("refuses an identified canonical mutation until its provider admits the resource", async () => {
  await withStateDirEnv("openclaw-memory-resource-not-admitted-", async ({ tempRoot }) => {
    const commit = vi.fn(async () => {});
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: "/remote",
      workspaceDir: tempRoot,
      resolveHostPath: () => undefined,
      resolveMemoryResource: () => ({
        version: 1,
        id: "test-node:not-admitted",
        relativePath: "MEMORY.md",
      }),
      readMutationContent: async () => Buffer.from("owner note"),
      resolveOriginClass: () => "untrusted",
    });
    await expect(observer.classifies("/remote/MEMORY.md")).rejects.toThrow("not admitted");
    await expect(
      observer.write({
        absolutePath: "/remote/MEMORY.md",
        contentBefore: "owner note",
        contentAfter: "untracked note",
        commit,
      }),
    ).rejects.toThrow("not admitted");
    expect(commit).not.toHaveBeenCalled();
  });
});

it("refuses a new canonical mutation when the resource inventory is full", async () => {
  await withStateDirEnv("openclaw-memory-resource-capacity-", async ({ tempRoot }) => {
    const replacement = prepareCorePluginStateReplacement({
      ownerId: "core:memory-artifact-provenance",
      namespace: "workspace-resource-identities",
      maxEntries: 50_000,
      overflowPolicy: "reject-new",
    });
    await replacement.replace(
      new Map(
        Array.from({ length: 50_000 }, (_, index) => {
          const id = `capacity:${index}`;
          return [resourceWorkspaceKey("", id), { version: 1, id }] as const;
        }),
      ),
    );
    const target = path.join(tempRoot, "remote", "MEMORY.md");
    const localTarget = path.join(tempRoot, "MEMORY.md");
    await fs.mkdir(path.dirname(target));
    await Promise.all([target, localTarget].map((file) => fs.writeFile(file, "owner note")));
    const id = "test-node:inventory-full";
    const release = registerAgentWorkspaceAccess(tempRoot, {
      memoryResource: { version: 1, id },
      bridge: {
        readFile: () => fs.readFile(target),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    const commit = vi.fn(() => fs.writeFile(target, "untracked note"));
    try {
      const observer = createMemoryWriteProvenanceObserver({
        mutationRoot: "/remote",
        workspaceDir: tempRoot,
        resolveHostPath: () => undefined,
        resolveMemoryResource: () => ({ version: 1, id, relativePath: "MEMORY.md" }),
        readMutationContent: () => fs.readFile(target),
        resolveOriginClass: () => "untrusted",
      });
      await expect(
        observer.write({
          absolutePath: "/remote/MEMORY.md",
          contentBefore: "owner note",
          contentAfter: "untracked note",
          commit,
        }),
      ).rejects.toThrow();
      expect(commit).not.toHaveBeenCalled();
      expect(await fs.readFile(target, "utf8")).toBe("owner note");
      expect(await listAgentWorkspaceMemoryResourceIds()).toContain("capacity:0");
      await createMemoryWriteProvenanceObserver({
        mutationRoot: tempRoot,
        workspaceDir: tempRoot,
        resolveOriginClass: () => "untrusted",
      }).write({
        absolutePath: localTarget,
        contentBefore: "owner note",
        contentAfter: "local quarantine",
        commit: () => fs.writeFile(localTarget, "local quarantine"),
      });
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: tempRoot,
            relativePath: "MEMORY.md",
            resourceId: null,
          })
        )?.originClass,
      ).toBe("untrusted");
      expect(await fs.readFile(target, "utf8")).toBe("owner note");
    } finally {
      release();
    }
  });
});

it("tracks a retained host mount from a sandbox with a remote workspace root", async () => {
  await withStateDirEnv("openclaw-memory-remote-root-host-mount-", async ({ tempRoot }) => {
    const physical = path.join(tempRoot, "physical");
    const workspaceDir = path.join(tempRoot, "workspace");
    await Promise.all([physical, workspaceDir].map((root) => fs.mkdir(root)));
    const target = path.join(physical, "MEMORY.md");
    await fs.writeFile(target, "owner note");
    const release = registerAgentWorkspaceAccess(workspaceDir, {
      memoryResource: { version: 1, id: "test-node:remote-root-host-mount", hostRoot: physical },
      bridge: {
        readFile: ({ filePath }) => fs.readFile(path.join(physical, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: "/remote/workspace",
      workspaceDir,
      resolveHostPath: (filePath) => (filePath === "/remote/mount/MEMORY.md" ? target : undefined),
      resolveOriginClass: () => "untrusted",
    });
    try {
      await observer.write({
        absolutePath: "/remote/mount/MEMORY.md",
        contentBefore: "owner note",
        contentAfter: "mount quarantine",
        commit: () => fs.writeFile(target, "mount quarantine"),
      });
      expect(
        (await readMemoryArtifactProvenance({ workspaceDir, relativePath: "MEMORY.md" }))
          ?.originClass,
      ).toBe("untrusted");
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: physical,
            relativePath: "MEMORY.md",
            resourceId: null,
          })
        )?.originClass,
      ).toBe("untrusted");
    } finally {
      release();
    }
  });
});

it("retires a disconnected host mapping when the same resource moves", async () => {
  await withStateDirEnv("openclaw-memory-moved-host-", async ({ tempRoot }) => {
    const oldRoot = path.join(tempRoot, "old");
    const newRoot = path.join(tempRoot, "new");
    const alias = path.join(tempRoot, "alias");
    const remote = path.join(tempRoot, "remote");
    await Promise.all([oldRoot, newRoot, alias, remote].map((root) => fs.mkdir(root)));
    const id = "test-node:moved-host";
    const bind = (root: string) =>
      registerAgentWorkspaceAccess(root, {
        memoryResource: { version: 1, id, hostRoot: root },
        bridge: {
          readFile: ({ filePath }) => fs.readFile(path.join(root, filePath)),
          writeFile: async () => {},
          stat: async () => null,
        },
      });
    const mutate = (root: string, content: string) =>
      createMemoryWriteProvenanceObserver({
        mutationRoot: root,
        workspaceDir: root,
        resolveOriginClass: () => "untrusted",
      }).write({
        absolutePath: path.join(root, "MEMORY.md"),
        contentBefore: "",
        contentAfter: content,
        commit: () => fs.writeFile(path.join(root, "MEMORY.md"), content),
      });
    const releaseOld = bind(oldRoot);
    await mutate(oldRoot, "live quarantine");
    releaseOld();
    await fs.writeFile(path.join(remote, "MEMORY.md"), "other resource");
    const releaseOther = registerAgentWorkspaceAccess(oldRoot, {
      memoryResource: { version: 1, id: "test-node:other-selected" },
      bridge: {
        readFile: ({ filePath }) => fs.readFile(path.join(remote, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    await mutate(oldRoot, "temporarily unselected quarantine");
    releaseOther();
    const releaseReconnect = registerAgentWorkspaceAccess(oldRoot, {
      memoryResource: { version: 1, id },
      bridge: {
        readFile: ({ filePath }) => fs.readFile(path.join(oldRoot, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    expect(
      (await readMemoryArtifactProvenance({ workspaceDir: oldRoot, relativePath: "MEMORY.md" }))
        ?.originClass,
    ).toBe("untrusted");
    await mutate(oldRoot, "reconnected live quarantine");
    expect(
      (await readMemoryArtifactProvenance({ workspaceDir: oldRoot, relativePath: "MEMORY.md" }))
        ?.originClass,
    ).toBe("untrusted");
    releaseReconnect();
    const releaseAlias = registerAgentWorkspaceAccess(alias, {
      memoryResource: { version: 1, id },
      bridge: {
        readFile: ({ filePath }) => fs.readFile(path.join(oldRoot, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    expect(() => bind(newRoot)).toThrow("Conflicting physical host mappings");
    expect(() =>
      registerAgentWorkspaceAccess(newRoot, {
        memoryResource: { version: 1, id, hostRoot: null },
        bridge: {
          readFile: () => fs.readFile(path.join(remote, "MEMORY.md")),
          writeFile: async () => {},
          stat: async () => null,
        },
      }),
    ).toThrow("Conflicting physical host mappings");
    await mutate(oldRoot, "updated live quarantine");
    expect(
      (await readMemoryArtifactProvenance({ workspaceDir: alias, relativePath: "MEMORY.md" }))
        ?.originClass,
    ).toBe("untrusted");
    releaseAlias();
    await fs.copyFile(path.join(oldRoot, "MEMORY.md"), path.join(newRoot, "MEMORY.md"));
    let releaseNew = bind(newRoot);
    try {
      const address = { workspaceDir: newRoot, relativePath: "MEMORY.md" };
      const original = await readMemoryArtifactProvenance(address);
      expect(original?.originClass).toBe("untrusted");
      await mutate(oldRoot, "retired copy changed");
      expect(await readMemoryArtifactProvenance(address)).toEqual(original);
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: oldRoot,
            relativePath: "MEMORY.md",
            resourceId: null,
          })
        )?.originClass,
      ).toBe("untrusted");
      await fs.copyFile(path.join(newRoot, "MEMORY.md"), path.join(remote, "MEMORY.md"));
      releaseNew();
      releaseNew = registerAgentWorkspaceAccess(newRoot, {
        memoryResource: { version: 1, id, hostRoot: null },
        bridge: {
          readFile: ({ filePath }) => fs.readFile(path.join(remote, filePath)),
          writeFile: async () => {},
          stat: async () => null,
        },
      });
      await mutate(newRoot, "retired shared mount changed");
      expect(await readMemoryArtifactProvenance(address)).toEqual(original);
    } finally {
      releaseNew();
    }
  });
});

it.each(["MEMORY.md", "memory/daily.md"])(
  "clears a partial untrusted %s publication before trusted local recreation",
  async (relativePath) => {
    await withStateDirEnv("openclaw-memory-partial-delete-", async ({ tempRoot }) => {
      const target = path.join(tempRoot, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const address = { workspaceDir: tempRoot, relativePath };
      const observer = createMemoryWriteProvenanceObserver({
        mutationRoot: tempRoot,
        workspaceDir: tempRoot,
        resolveOriginClass: () => "agent",
      });
      await observer.write({
        absolutePath: target,
        contentBefore: "",
        contentAfter: "owner note",
        commit: () => fs.writeFile(target, "owner note"),
      });
      await reserveMemoryArtifactWriteProvenance({
        ...address,
        contentBefore: "owner note",
        contentAfter: "external note",
        originClass: "untrusted",
        observedAt: 2,
      });
      await fs.writeFile(target, "external");
      resetPluginStateStoreForTests();
      await observer.remove({
        absolutePath: target,
        contentBefore: "external",
        commit: () => fs.unlink(target),
      });
      expect(await readMemoryArtifactProvenance(address)).toBeUndefined();
      await observer.write({
        absolutePath: target,
        contentBefore: "",
        contentAfter: "owner recreation",
        commit: () => fs.writeFile(target, "owner recreation"),
      });
      expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("agent");
    });
  },
);

it("allows trusted recreation after a remote deletion loses its confirmation", async () => {
  await withStateDirEnv("openclaw-memory-delete-reconnect-", async ({ tempRoot }) => {
    const host = path.join(tempRoot, "host");
    const remote = path.join(tempRoot, "remote");
    await fs.mkdir(host);
    await fs.mkdir(path.join(remote, "memory"), { recursive: true });
    const relativePath = "memory/daily.md";
    const target = path.join(remote, relativePath);
    let offline = false;
    let originClass: "agent" | "untrusted" = "untrusted";
    const bind = () =>
      registerAgentWorkspaceAccess(host, {
        memoryResource: { version: 1, id: "test-node:delete-reconnect" },
        bridge: {
          readFile: async ({ filePath }) => {
            if (offline) {
              throw new Error("Node offline");
            }
            return await fs.readFile(path.join(remote, filePath));
          },
          writeFile: async () => {},
          stat: async () => null,
        },
      });
    let release = bind();
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: host,
      workspaceDir: host,
      resolveHostPath: () => undefined,
      resolveMemoryResource: (filePath) => ({
        version: 1,
        id: "test-node:delete-reconnect",
        relativePath: path.relative(host, filePath).split(path.sep).join("/"),
      }),
      readMutationContent: async (filePath) => {
        if (offline) {
          throw new Error("Sandbox offline");
        }
        return await fs.readFile(path.join(remote, path.relative(host, filePath)));
      },
      resolveOriginClass: () => originClass,
    });
    const absolutePath = path.join(host, relativePath);
    const write = (content: string) =>
      observer.write({
        absolutePath,
        contentBefore: "",
        contentAfter: content,
        commit: () => fs.writeFile(target, content),
      });
    const read = () => readMemoryArtifactProvenance({ workspaceDir: host, relativePath });
    try {
      await write("remote quarantine");
      await expect(
        observer.remove({
          absolutePath,
          contentBefore: "remote quarantine",
          commit: async () => {
            await fs.unlink(target);
            offline = true;
          },
        }),
      ).rejects.toThrow("Memory provenance settlement failed");
      release();
      resetPluginStateStoreForTests();
      offline = false;
      release = bind();
      originClass = "agent";
      await write("owner recreation");
      expect((await read())?.originClass).toBe("agent");
    } finally {
      release();
    }
  });
});

it("classifies pending host bytes while the workspace bridge still serves the old copy", async () => {
  await withStateDirEnv("openclaw-memory-provenance-pending-copy-", async ({ tempRoot }) => {
    const target = path.join(tempRoot, "MEMORY.md");
    const remote = path.join(tempRoot, "remote");
    await fs.mkdir(remote);
    await fs.writeFile(path.join(remote, "MEMORY.md"), "owner note");
    let originClass: "agent" | "untrusted" = "agent";
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveHostPath: (filePath) => filePath,
      resolveOriginClass: () => originClass,
    });
    const address = { workspaceDir: tempRoot, relativePath: "MEMORY.md", resourceId: null };
    const classes = async () => ({
      read: (await readMemoryArtifactProvenance(address))?.originClass,
      listed: (
        await listMemoryArtifactProvenance({ workspaceDir: tempRoot, resourceId: null })
      ).find((entry) => entry.relativePath === address.relativePath)?.provenance.originClass,
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: "owner note",
      commit: () => fs.writeFile(target, "owner note"),
    });
    const originalHash = (await readMemoryArtifactProvenance(address))?.fileHash;
    expect(originalHash).toBeDefined();
    const release = registerAgentWorkspaceAccess(tempRoot, {
      bridge: {
        readFile: ({ filePath }) => fs.readFile(path.join(remote, filePath)),
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    try {
      originClass = "untrusted";
      await observer.write({
        absolutePath: target,
        contentBefore: "owner note",
        contentAfter: "external note",
        commit: async () => {
          expect(await classes()).toEqual({ read: "agent", listed: "agent" });
          await fs.writeFile(target, "external note");
          expect(await classes()).toEqual({ read: "untrusted", listed: "untrusted" });
          expect(
            (await readMemoryArtifactProvenance({ ...address, fileHash: originalHash }))
              ?.originClass,
          ).toBe("agent");
        },
      });
      expect(await fs.readFile(path.join(remote, "MEMORY.md"), "utf8")).toBe("owner note");
    } finally {
      release();
    }
  });
});

it("does not publish host bytes when the provenance namespace rejects a new path", async () => {
  await withStateDirEnv("openclaw-memory-provenance-capacity-", async ({ tempRoot }) => {
    await prepareCorePluginStateReplacement({
      ownerId: "core:memory-artifact-provenance",
      namespace: "workspace-files",
      maxEntries: 50_000,
      overflowPolicy: "reject-new",
    }).replace(new Map(Array.from({ length: 50_000 }, (_, index) => [`seed-${index}`, {}])));
    const target = path.join(tempRoot, "MEMORY.md");
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveHostPath: (filePath) => filePath,
      resolveOriginClass: () => "untrusted",
    });
    await expect(
      observer.write({
        absolutePath: target,
        contentBefore: "",
        contentAfter: "external memory",
        commit: () => fs.writeFile(target, "external memory"),
      }),
    ).rejects.toMatchObject({ code: "PLUGIN_STATE_LIMIT_EXCEEDED" });
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readMemoryArtifactProvenance({ workspaceDir: tempRoot, relativePath: "MEMORY.md" }),
    ).resolves.toBeUndefined();
  });
});

it("keeps absent and unchanged host content classified while a sandbox write is pending", async () => {
  await withStateDirEnv("openclaw-memory-provenance-pending-", async ({ tempRoot }) => {
    const target = path.join(tempRoot, "MEMORY.md");
    const address = { workspaceDir: tempRoot, relativePath: "MEMORY.md" };
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveHostPath: (filePath) => filePath,
      resolveOriginClass: () => "untrusted",
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: "before",
      commit: async () => {
        expect(await readMemoryArtifactProvenance(address)).toBeUndefined();
        expect(await listMemoryArtifactProvenance({ workspaceDir: tempRoot })).toEqual([]);
        await fs.writeFile(target, "before");
        expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
      },
    });
    const original = await readMemoryArtifactProvenance(address);
    const originalList = await listMemoryArtifactProvenance({ workspaceDir: tempRoot });
    await observer.write({
      absolutePath: target,
      contentBefore: "before",
      contentAfter: "remote-only",
      commit: async () => {
        expect(await readMemoryArtifactProvenance(address)).toEqual(original);
        expect(await listMemoryArtifactProvenance({ workspaceDir: tempRoot })).toEqual(
          originalList,
        );
      },
    });
    expect(await readMemoryArtifactProvenance(address)).toEqual(original);
    await observer.write({
      absolutePath: target,
      contentBefore: "before",
      contentAfter: "after",
      commit: async () => {
        expect(await readMemoryArtifactProvenance(address)).toEqual(original);
        await fs.writeFile(target, "after");
        expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
      },
    });
    expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
  });
});

it("classifies a memory directory alias without synchronous host lookups", async () => {
  await withStateDirEnv("openclaw-memory-provenance-alias-", async ({ tempRoot }) => {
    const memoryDir = path.join(tempRoot, "memory");
    const alias = path.join(tempRoot, "notes");
    await fs.mkdir(memoryDir);
    await fs.symlink(memoryDir, alias, process.platform === "win32" ? "junction" : "dir");
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "agent",
    });
    using lookup = vi.spyOn(syncFs, "lstatSync");
    expect(await observer.classifies(path.join(alias, "note.md"))).toBe(true);
    expect(lookup.mock.calls.some(([target]) => target === tempRoot || target === alias)).toBe(
      false,
    );
  });
});

function wrappedReadFailure(code: string, message: string) {
  const writeFile = vi.fn(async (_absolutePath: string, _content: string) => {});
  const write = vi.fn(async ({ commit }: { commit: () => Promise<void> }) => commit());
  const operations = withMemoryWriteProvenance(
    {
      readFile: async () => {
        throw new Error(message, { cause: Object.assign(new Error(code), { code }) });
      },
      writeFile,
    },
    { classifies: async () => true, write, remove: async ({ commit }) => commit() },
  );
  const run = (target: string, content: string) =>
    withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:memory-read-cause" },
      () => operations.writeFile(target, content),
    );
  return { writeFile, write, run };
}

it.each(["write", "remove"] as const)(
  "commits a %s through its provenance observer",
  async (operation) => {
    await withStateDirEnv("openclaw-memory-provenance-", async ({ tempRoot }) => {
      const target = `${tempRoot}/MEMORY.md`;
      await fs.writeFile(target, "before");
      const operations = withMemoryWriteProvenance(
        {
          readFile: (file, signal?: AbortSignal) => fs.readFile(file, { signal }),
          writeFile: (file, content, signal?: AbortSignal) =>
            fs.writeFile(file, content, { signal }),
          remove: fs.rm,
        },
        {
          classifies: async () => true,
          write: async ({ commit }) => commit(),
          remove: async ({ commit }) => commit(),
        },
      );
      if (operation === "remove") {
        await operations.remove(target);
        await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await operations.writeFile(target, "after");
        expect(await fs.readFile(target, "utf8")).toBe("after");
      }
    });
  },
);

it("rolls provenance back when the filesystem write fails", async () => {
  await withStateDirEnv("openclaw-memory-provenance-", async ({ tempRoot }) => {
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "untrusted",
      now: () => 1,
    });
    const commit = vi.fn(async () => {
      throw new Error("disk full");
    });

    await expect(
      observer.write({
        absolutePath: `${tempRoot}/MEMORY.md`,
        contentBefore: "before",
        contentAfter: "after",
        commit,
      }),
    ).rejects.toThrow("disk full");
    await expect(
      readMemoryArtifactProvenance({ workspaceDir: tempRoot, relativePath: "MEMORY.md" }),
    ).resolves.toBeUndefined();
    expect(commit).toHaveBeenCalledOnce();
  });
});

it("treats a wrapped missing-path read as empty prior content", async () => {
  const { writeFile, write, run } = wrappedReadFailure("not-found", "sandbox bridge read failed");
  await run("/workspace/memory/new.md", "new memory file");
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ contentBefore: "" }));
  expect(writeFile).toHaveBeenCalledOnce();
});

it("does not treat a wrapped boundary read error as a missing path", async () => {
  const message = "sandbox boundary checks failed";
  const { writeFile, write, run } = wrappedReadFailure("EACCES", message);
  await expect(run("/outside/new.md", "must not write")).rejects.toThrow(message);
  expect(write).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
});

it.each(["write", "remove"] as const)(
  "records the actual local %s when later synchronization fails",
  async (operation) => {
    await withStateDirEnv("openclaw-memory-provenance-sync-", async ({ tempRoot }) => {
      const target = path.join(tempRoot, "MEMORY.md");
      const observer = createMemoryWriteProvenanceObserver({
        mutationRoot: tempRoot,
        workspaceDir: tempRoot,
        resolveHostPath: (filePath) => filePath,
        resolveOriginClass: () => "untrusted",
      });
      await observer.write({
        absolutePath: target,
        contentBefore: "",
        contentAfter: "before",
        commit: () => fs.writeFile(target, "before"),
      });
      const failure = new Error("remote synchronization failed");
      const operations = withMemoryWriteProvenance(
        {
          readFile: (file: string) => fs.readFile(file),
          writeFile: async (file: string, content: string) => {
            await fs.writeFile(file, content);
            throw failure;
          },
          remove: async (file: string) => {
            await fs.rm(file);
            throw failure;
          },
        },
        observer,
      );
      await expect(
        operation === "write" ? operations.writeFile(target, "after") : operations.remove(target),
      ).rejects.toBe(failure);
      const provenance = await readMemoryArtifactProvenance({
        workspaceDir: tempRoot,
        relativePath: "MEMORY.md",
      });
      if (operation === "write") {
        expect(await fs.readFile(target, "utf8")).toBe("after");
        expect(provenance?.originClass).toBe("untrusted");
      } else {
        await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
        expect(provenance).toBeUndefined();
      }
    });
  },
);

it("admits the workspace owner before resolving and publishing memory mutations", async () => {
  await withStateDirEnv("openclaw-memory-owner-order-", async ({ tempRoot }) => {
    const target = path.join(tempRoot, "MEMORY.md");
    let admitted = false;
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      withMutation: async (operation) => {
        expect(admitted).toBe(false);
        admitted = true;
        try {
          await operation();
        } finally {
          admitted = false;
        }
      },
      resolveHostPath: (filePath) => {
        expect(admitted).toBe(true);
        return filePath;
      },
      resolveOriginClass: () => "agent",
    });
    await observer.write({
      absolutePath: target,
      contentBefore: "",
      contentAfter: "note",
      commit: async () => {
        expect(admitted).toBe(true);
        await fs.writeFile(target, "note");
      },
    });
    await observer.remove({
      absolutePath: target,
      contentBefore: "note",
      commit: async () => {
        expect(admitted).toBe(true);
        await fs.unlink(target);
      },
    });
    expect(admitted).toBe(false);
  });
});
