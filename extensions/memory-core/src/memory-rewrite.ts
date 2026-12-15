import { recordCuratedMemoryArtifactRewrite } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  commitMemoryContent,
  MemoryAtomicPublicationError,
} from "./short-term-promotion-memory-write.js";

export async function commitMemoryRewrite(
  params: Parameters<typeof commitMemoryContent>[0] & {
    workspaceDir: string;
    relativePath: string;
  },
): Promise<void> {
  const { relativePath, ...commit } = params;
  const rollback =
    params.content === null
      ? undefined
      : await recordCuratedMemoryArtifactRewrite({
          workspaceDir: params.workspaceDir,
          relativePath,
          contentAfter: params.content,
          observedAt: Date.now(),
        });
  try {
    await commitMemoryContent(commit);
  } catch (error) {
    if (!(error instanceof MemoryAtomicPublicationError)) {
      await rollback?.();
    }
    throw error;
  }
}
