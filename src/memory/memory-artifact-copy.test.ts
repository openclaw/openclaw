import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it } from "vitest";
import { registerAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { withAgentWorkspaceMemoryCopy } from "../agents/workspace-memory-copy.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  readMemoryArtifactProvenance,
  recordMemoryArtifactWriteProvenance,
} from "./memory-artifact-provenance.js";

it.each(["fresh", "unchanged", "partial", "unpublished"])(
  "preserves known quarantine through a %s canonical workspace copy",
  async (outcome) =>
    withStateDirEnv("memory-artifact-copy-", async ({ tempRoot }) => {
      const sourceWorkspaceDir = path.join(tempRoot, "source");
      const logical = path.join(tempRoot, "logical");
      await fs.mkdir(sourceWorkspaceDir);
      const content = Buffer.from("quarantined source");
      let destination: Uint8Array | undefined = outcome === "unchanged" ? content : undefined;
      const id = `copy:${randomUUID()}`;
      const release = registerAgentWorkspaceAccess(logical, {
        memoryResource: { version: 1, id },
        bridge: {
          readFile: async () => {
            if (destination === undefined)
              throw Object.assign(new Error("missing"), { code: "ENOENT" });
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
              readDestination: async () => destination,
            },
          ],
          publish: async () => {
            if (outcome === "unpublished") throw new Error("upload failed");
            destination = outcome === "partial" ? Buffer.from("quarantined") : content;
            if (outcome === "partial") throw new Error("upload interrupted");
          },
        });
        if (outcome === "partial" || outcome === "unpublished") {
          await expect(operation).rejects.toThrow(/upload/);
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
