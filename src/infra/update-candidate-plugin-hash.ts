import { hashFileMutationSnapshotSync, type FileMutationMetadata } from "./file-descriptor.js";
import type { UpdateCandidatePluginFileReply } from "./update-candidate-plugin-file.js";
import { createUpdateCandidatePluginPool } from "./update-candidate-plugin-tasks.js";
import { resolveUpdateHashWorkerCount } from "./worker-pool-sizing.js";
import type { WorkerTaskPool } from "./worker-task-pool.js";

export type UpdateCandidatePluginHashRequest = {
  type: "snapshot-hash";
  filePath: string;
  expected: FileMutationMetadata;
};

export type UpdateCandidatePluginHashReply =
  | { type: "hashed"; sha256: string }
  | Extract<UpdateCandidatePluginFileReply, { type: "failed" }>;

export type UpdateCandidatePluginFileHasher = (
  filePath: string,
  expected: FileMutationMetadata,
) => Promise<string>;

export async function withUpdateCandidatePluginFileHashing<T>(
  operation: (hashFile: UpdateCandidatePluginFileHasher) => Promise<T>,
): Promise<T> {
  let files = 0;
  let workers: number | undefined;
  let pool:
    | Promise<WorkerTaskPool<UpdateCandidatePluginHashRequest, UpdateCandidatePluginHashReply>>
    | undefined;
  try {
    return await operation(async (filePath, expected) => {
      if (++files < 1024) {
        return hashFileMutationSnapshotSync(filePath, expected);
      }
      workers ??= resolveUpdateHashWorkerCount();
      if (workers === 0) {
        return hashFileMutationSnapshotSync(filePath, expected);
      }
      pool ??= createUpdateCandidatePluginPool<
        UpdateCandidatePluginHashRequest,
        UpdateCandidatePluginHashReply
      >(workers);
      const reply = await (
        await pool
      ).run(
        {
          type: "snapshot-hash",
          filePath,
          expected: {
            dev: expected.dev,
            ino: expected.ino,
            size: expected.size,
            birthtimeNs: expected.birthtimeNs,
            mtimeNs: expected.mtimeNs,
            ctimeNs: expected.ctimeNs,
            mode: expected.mode,
            uid: expected.uid,
            gid: expected.gid,
          },
        },
        {},
      );
      switch (reply.type) {
        case "failed":
          throw Object.assign(reply.error, {
            ...(reply.code === undefined ? {} : { code: reply.code }),
            ...(reply.details === undefined ? {} : { details: reply.details }),
          });
        case "hashed":
          return reply.sha256;
        default:
          throw new Error("Unexpected update inventory hash worker reply");
      }
    });
  } finally {
    await (await pool)?.close();
  }
}
