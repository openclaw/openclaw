import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it } from "vitest";
import {
  admitAgentWorkspaceMemoryResource,
  declareAgentWorkspaceAccess,
  registerAgentWorkspaceAccess,
} from "../agents/workspace-access.js";
import { withAgentWorkspaceMemoryCopy } from "../agents/workspace-memory-copy.js";
import { isMissingPathError } from "../infra/errors.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  readMemoryArtifactProvenance,
  recordMemoryArtifactWriteProvenance,
} from "./memory-artifact-provenance.js";

it("preserves quarantine owned by a nested source workspace", async () =>
  withStateDirEnv("memory-artifact-copy-source-", async ({ tempRoot }) => {
    const parent = path.join(tempRoot, "parent");
    const child = path.join(parent, "child");
    const logical = path.join(tempRoot, "logical");
    await fs.mkdir(child, { recursive: true });
    const content = Buffer.from("nested source quarantine");
    await fs.writeFile(path.join(child, "MEMORY.md"), content);
    await recordMemoryArtifactWriteProvenance({
      workspaceDir: child,
      resourceId: null,
      relativePath: "MEMORY.md",
      contentBefore: "",
      contentAfter: content,
      originClass: "untrusted",
      observedAt: 3,
    });
    const id = `copy-nested-source:${randomUUID()}`;
    declareAgentWorkspaceAccess(logical, { version: 1, id });
    await admitAgentWorkspaceMemoryResource(id);
    let destination: Uint8Array | undefined;
    await withAgentWorkspaceMemoryCopy({
      version: 1,
      copies: [
        {
          sourceWorkspaceDir: parent,
          sourceRelativePath: "child/MEMORY.md",
          content,
          destination: { version: 1, id, relativePath: "MEMORY.md" },
          readDestination: async () => destination,
        },
      ],
      publish: async () => {
        destination = content;
        expect(
          (
            await readMemoryArtifactProvenance({
              workspaceDir: logical,
              resourceId: id,
              relativePath: "MEMORY.md",
              fileHash: sha256Hex(content),
            })
          )?.originClass,
        ).toBe("untrusted");
      },
    });
    expect(
      (
        await readMemoryArtifactProvenance({
          workspaceDir: logical,
          resourceId: id,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(content),
        })
      )?.originClass,
    ).toBe("untrusted");
  }));

it.each(["fresh", "unchanged", "unchanged-offline", "partial", "unpublished"])(
  "preserves known quarantine through a %s canonical workspace copy",
  async (outcome) =>
    withStateDirEnv("memory-artifact-copy-", async ({ tempRoot }) => {
      const sourceWorkspaceDir = path.join(tempRoot, "source");
      const logical = path.join(tempRoot, "logical");
      await fs.mkdir(sourceWorkspaceDir);
      const content = Buffer.from("quarantined source");
      let destination: Uint8Array | undefined = outcome.startsWith("unchanged")
        ? content
        : undefined;
      let reads = 0;
      const id = `copy:${randomUUID()}`;
      const release = registerAgentWorkspaceAccess(logical, {
        memoryResource: { version: 1, id },
        bridge: {
          readFile: async () => {
            if (destination === undefined) {
              throw Object.assign(new Error("missing"), { code: "ENOENT" });
            }
            return Buffer.from(destination);
          },
          writeFile: async () => {},
          stat: async () => null,
        },
      });
      try {
        await recordMemoryArtifactWriteProvenance({
          workspaceDir: sourceWorkspaceDir,
          resourceId: null,
          relativePath: "MEMORY.md",
          contentBefore: "",
          contentAfter: content,
          originClass: "untrusted",
          observedAt: 7,
        });
        const operation = withAgentWorkspaceMemoryCopy({
          version: 1,
          copies: [
            {
              sourceWorkspaceDir,
              sourceRelativePath: "MEMORY.md",
              content,
              destination: { version: 1, id, relativePath: "memory/import.md" },
              readDestination: async () => {
                if (++reads > 1 && outcome === "unchanged-offline") {
                  throw new Error("destination offline");
                }
                return destination;
              },
            },
          ],
          publish: async () => {
            if (outcome.startsWith("unchanged")) {
              expect(
                (
                  await readMemoryArtifactProvenance({
                    workspaceDir: logical,
                    relativePath: "memory/import.md",
                  })
                )?.originClass,
              ).toBe("untrusted");
            }
            if (outcome === "unpublished") {
              throw new Error("upload failed");
            }
            destination = outcome === "partial" ? Buffer.from("quarantined") : content;
            if (outcome === "partial") {
              throw new Error("upload interrupted");
            }
          },
        });
        if (outcome === "partial" || outcome === "unpublished") {
          await expect(operation).rejects.toThrow(/upload/);
        } else if (outcome === "unchanged-offline") {
          await expect(operation).rejects.toThrow("provenance settlement failed");
        } else {
          await operation;
        }
        const observed = await readMemoryArtifactProvenance({
          workspaceDir: logical,
          relativePath: "memory/import.md",
        });
        if (outcome === "unpublished") {
          expect(observed).toBeUndefined();
        } else {
          expect(observed).toMatchObject({
            originClass: "untrusted",
            observedAt: 7,
            fileHash: sha256Hex(destination!),
          });
          if (outcome === "unchanged-offline") {
            return;
          }
          destination = Buffer.from("unrelated owner replacement");
          expect(
            await readMemoryArtifactProvenance({
              workspaceDir: logical,
              relativePath: "memory/import.md",
            }),
          ).toBeUndefined();
        }
      } finally {
        release();
      }
    }),
);

it("reserves a copied quarantine in every admitted physical view", async () =>
  withStateDirEnv("memory-artifact-copy-shared-", async ({ tempRoot }) => {
    const source = path.join(tempRoot, "source");
    const host = path.join(tempRoot, "host");
    const logical = path.join(tempRoot, "logical");
    const peer = path.join(tempRoot, "peer");
    await Promise.all([source, host].map((directory) => fs.mkdir(directory)));
    const id = `copy-shared:${randomUUID()}`;
    const peerId = `copy-peer:${randomUUID()}`;
    const target = path.join(host, "MEMORY.md");
    const bridge = {
      readFile: ({ filePath }: { filePath: string }) => fs.readFile(path.join(host, filePath)),
      writeFile: async () => {},
      stat: async () => null,
    };
    const releases = [
      registerAgentWorkspaceAccess(logical, {
        memoryResource: { version: 1, id, hostRoot: host },
        bridge,
      }),
      registerAgentWorkspaceAccess(peer, {
        memoryResource: { version: 1, id: peerId, hostRoot: host },
        bridge,
      }),
    ];
    const content = Buffer.from("known source quarantine");
    const classes = () =>
      Promise.all(
        [host, logical, peer].map(
          async (workspaceDir) =>
            (await readMemoryArtifactProvenance({ workspaceDir, relativePath: "MEMORY.md" }))
              ?.originClass,
        ),
      );
    try {
      await recordMemoryArtifactWriteProvenance({
        workspaceDir: source,
        resourceId: null,
        relativePath: "MEMORY.md",
        contentBefore: "",
        contentAfter: content,
        originClass: "untrusted",
        observedAt: 4,
      });
      await withAgentWorkspaceMemoryCopy({
        version: 1,
        copies: [
          {
            sourceWorkspaceDir: source,
            sourceRelativePath: "MEMORY.md",
            content,
            destination: { version: 1, id, relativePath: "MEMORY.md" },
            readDestination: () =>
              fs.readFile(target).catch((error: unknown) => {
                if (isMissingPathError(error)) {
                  return undefined;
                }
                throw error;
              }),
          },
        ],
        publish: async () => {
          await fs.writeFile(target, content);
          expect(await classes()).toEqual(["untrusted", "untrusted", "untrusted"]);
        },
      });
      expect(await classes()).toEqual(["untrusted", "untrusted", "untrusted"]);
    } finally {
      for (const release of releases) {
        release();
      }
    }
  }));

it("retires stale canonical path quarantine when a clean copy observes absence", async () =>
  withStateDirEnv("memory-artifact-copy-absent-", async ({ tempRoot }) => {
    const logical = path.join(tempRoot, "logical");
    const id = `copy-absent:${randomUUID()}`;
    let destination: Uint8Array | undefined;
    const release = registerAgentWorkspaceAccess(logical, {
      memoryResource: { version: 1, id },
      bridge: {
        readFile: async () => {
          if (!destination) {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          }
          return Buffer.from(destination);
        },
        writeFile: async () => {},
        stat: async () => null,
      },
    });
    try {
      await recordMemoryArtifactWriteProvenance({
        workspaceDir: logical,
        relativePath: "memory/daily.md",
        contentBefore: "",
        contentAfter: "old quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      const content = Buffer.from("new clean copy");
      await withAgentWorkspaceMemoryCopy({
        version: 1,
        copies: [
          {
            sourceWorkspaceDir: tempRoot,
            sourceRelativePath: "memory/daily.md",
            content,
            destination: { version: 1, id, relativePath: "memory/daily.md" },
            readDestination: async () => destination,
          },
        ],
        publish: async () => {
          destination = content;
        },
      });
      expect(
        await readMemoryArtifactProvenance({
          workspaceDir: logical,
          relativePath: "memory/daily.md",
        }),
      ).toBeUndefined();
    } finally {
      release();
    }
  }));
