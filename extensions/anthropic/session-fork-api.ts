import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { hasNodeErrorCode, pathEntryExists } from "openclaw/plugin-sdk/path-existence-runtime";

// The SDK's local source lookup reports the same "not found" for EACCES, an empty file,
// and ENOENT. Only confirm absence in this process's Claude store, without opening transcripts
// or guessing the SDK's project/worktree encoding. An inaccessible project is not absence.
async function isSourceAbsent(sessionId: string): Promise<boolean> {
  const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const root = path.join(home.normalize("NFC"), "projects");
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return true;
    }
    throw error;
  }
  for (const project of projects) {
    if (project.isSymbolicLink()) {
      return false;
    }
    if (
      project.isDirectory() &&
      (await pathEntryExists(path.join(root, project.name, `${sessionId}.jsonl`)))
    ) {
      return false;
    }
  }
  return true;
}

/** Private bundled operation. The caller must run in the owning Claude account and workspace. */
export async function forkClaudeSessionAtCheckpoint(params: {
  sessionId: string;
  checkpointId: string;
  workspaceDir: string;
}): Promise<{ sessionId: string; resumeCheckpointId: string } | undefined> {
  const { sessionId: sourceUuid, checkpointId, workspaceDir: dir } = params;
  if (!checkpointId.trim() || !path.isAbsolute(dir)) {
    throw new Error(
      "Claude session fork requires a checkpoint and an absolute workspace directory.",
    );
  }
  const { forkSession, importSessionToStore } = await import("@anthropic-ai/claude-agent-sdk");
  let childUuid: string;
  try {
    ({ sessionId: childUuid } = await forkSession(sourceUuid, {
      dir,
      upToMessageId: checkpointId,
    }));
  } catch (error) {
    if (error instanceof Error) {
      if (
        error.name === "TelemetrySafeError" &&
        error.message === `Message ${checkpointId} not found in session ${sourceUuid}`
      ) {
        return undefined;
      }
      if (
        error.message === `Session ${sourceUuid} not found in project directory for ${dir}` &&
        (await isSourceAbsent(sourceUuid))
      ) {
        return undefined;
      }
    }
    throw error;
  }

  if (!childUuid || childUuid === sourceUuid) {
    throw new Error("Claude did not create a distinct forked session.");
  }
  // getSessionMessages() projects the active chat chain: it drops raw rows and fork lineage.
  // Read the SDK's actual kept rows in order. Trailing title/metadata rows are not checkpoints.
  let terminal: SessionStoreEntry | undefined;
  await importSessionToStore(
    childUuid,
    {
      async append(_key, entries) {
        terminal = entries.findLast((row) => row.forkedFrom !== undefined) ?? terminal;
      },
      async load() {
        throw new Error("Unexpected read from Claude fork verification sink.");
      },
    },
    { dir, includeSubagents: false },
  );
  const childCheckpoint = terminal?.uuid;
  const transcriptUuid = terminal?.sessionId;
  if (
    !childCheckpoint ||
    childCheckpoint === checkpointId ||
    transcriptUuid !== childUuid ||
    !isDeepStrictEqual(terminal?.forkedFrom, { sessionId: sourceUuid, messageUuid: checkpointId })
  ) {
    throw new Error("Claude fork did not retain the requested terminal checkpoint.");
  }
  return { sessionId: childUuid, resumeCheckpointId: childCheckpoint };
}
