import fsSync from "node:fs";
import path from "node:path";
import { assertDirectoryIdentitySync, type DirectoryIdentity } from "@openclaw/fs-safe/advanced";
import type { Root } from "./fs-safe.js";
import {
  createUpdateCandidatePluginPool,
  runUpdateCandidatePluginTasks,
} from "./update-candidate-plugin-tasks.js";
import { assertUpdateCandidatePluginEntryStat } from "./update-candidate-plugin-tree-links.js";
import type { UpdateCandidatePluginEntry } from "./update-candidate-plugin-tree-schema.js";

export type UpdateCandidatePluginFileRequest = {
  privateRoot: string;
  rootIdentity: DirectoryIdentity;
  destination: string;
  entry: Extract<UpdateCandidatePluginEntry, { kind: "file" }>;
};

export type UpdateCandidatePluginFileReply =
  | { type: "copied" }
  | { type: "failed"; error: Error; code?: string; details?: unknown };

export async function copyUpdateCandidatePluginFile(
  request: UpdateCandidatePluginFileRequest,
  destinationRoot: Root,
): Promise<void> {
  const { privateRoot, rootIdentity } = request;
  await copyUpdateCandidatePluginFileBytes(request, destinationRoot, () => {
    assertDirectoryIdentitySync(privateRoot, rootIdentity);
  });
}

export async function copyUpdateCandidatePluginFileBytes(
  { entry, privateRoot, destination }: Omit<UpdateCandidatePluginFileRequest, "rootIdentity">,
  destinationRoot: Root,
  assertBeforeMutation: () => void,
): Promise<void> {
  await destinationRoot.copyIn(path.relative(privateRoot, destination), entry.path, {
    overwrite: false,
    mkdir: false,
    durable: false,
    clone: "auto",
    maxBytes: entry.size,
    mode: entry.mode | 0o600,
    sourceHardlinks: "allow",
    assertBeforeMutation: () => {
      assertBeforeMutation();
      assertUpdateCandidatePluginEntryStat(entry, fsSync.lstatSync(entry.path, { bigint: true }));
    },
  });
}

export async function copyUpdateCandidatePluginFiles(
  files: readonly UpdateCandidatePluginFileRequest["entry"][],
  params: {
    privateRoot: string;
    rootIdentity: DirectoryIdentity;
    destinationRoot: Root;
    destinationFor: (source: string) => string;
  },
): Promise<void> {
  const { privateRoot, rootIdentity, destinationRoot, destinationFor } = params;
  const pool =
    files.length >= 1024
      ? await createUpdateCandidatePluginPool<
          UpdateCandidatePluginFileRequest,
          UpdateCandidatePluginFileReply
        >()
      : undefined;
  try {
    await runUpdateCandidatePluginTasks(
      files.map((entry) => async () => {
        const request = {
          entry,
          privateRoot,
          rootIdentity,
          destination: destinationFor(entry.path),
        };
        if (!pool) {
          await copyUpdateCandidatePluginFile(request, destinationRoot);
        } else {
          const reply = await pool.run(request, {});
          if (reply.type === "failed") {
            throw Object.assign(reply.error, {
              ...(reply.code === undefined ? {} : { code: reply.code }),
              ...(reply.details === undefined ? {} : { details: reply.details }),
            });
          }
        }
      }),
    );
  } finally {
    await pool?.close();
  }
}
