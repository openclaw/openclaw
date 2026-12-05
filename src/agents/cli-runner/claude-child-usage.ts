import path from "node:path";
import { root } from "@openclaw/fs-safe";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliOutput, CliUsage } from "../cli-output-contracts.js";
import { readCliUsage } from "../cli-output-records.js";
import { resolveClaudeCliProjectDirForWorkspace } from "../command/claude-cli-project-dir.js";
import { resolveCliChildEnv } from "./execution-env.js";
import type { PreparedCliRunContext } from "./types.js";

export type ClaudeChildUsage = { model: string; usage: CliUsage };

const MAX_CHILD_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_CHILD_TRANSCRIPTS = 32;
const MAX_CHILD_READ_BYTES = 16 * 1024 * 1024;
const NATIVE_ID = /^[a-z0-9-]{1,128}$/i;

/** Native transcripts hold finalized child counters. Stream snapshots carry provisional output. */
export async function readClaudeChildUsage(
  context: PreparedCliRunContext,
  output: CliOutput,
): Promise<ClaudeChildUsage[]> {
  const { claudeChildCallRefs: refs, sessionId } = output;
  if (
    !refs ||
    !sessionId ||
    !NATIVE_ID.test(sessionId) ||
    context.executionTarget.kind === "node"
  ) {
    return [];
  }
  const { env } = resolveCliChildEnv(context.preparedBackend, context.params);
  const workspaceDir = context.cwd ?? context.workspaceDir;
  const project = resolveClaudeCliProjectDirForWorkspace({
    workspaceDir,
    configDir: env.CLAUDE_CONFIG_DIR?.trim()
      ? path.resolve(workspaceDir, env.CLAUDE_CONFIG_DIR.trim())
      : undefined,
    homeDir: env.HOME ?? env.USERPROFILE,
  });
  const calls = new Map<string, ClaudeChildUsage>();
  try {
    const directory = await root(path.dirname(project));
    let remainingBytes = MAX_CHILD_READ_BYTES;
    for (const { taskId, messageIds, startId, endTime } of refs.slice(0, MAX_CHILD_TRANSCRIPTS)) {
      if (remainingBytes === 0) {
        break;
      }
      if (!NATIVE_ID.test(taskId)) {
        continue;
      }
      const file = await directory
        .read(path.join(path.basename(project), sessionId, "subagents", `agent-${taskId}.jsonl`), {
          maxBytes: Math.min(MAX_CHILD_TRANSCRIPT_BYTES, remainingBytes),
          symlinks: "reject",
          hardlinks: "reject",
        })
        .catch(() => undefined);
      if (!file) {
        continue;
      }
      remainingBytes -= file.buffer.length;
      let afterStart = false;
      for (const line of file.buffer.toString("utf8").split("\n")) {
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          !isRecord(row) ||
          row.sessionId !== sessionId ||
          row.agentId !== taskId ||
          row.isSidechain !== true
        ) {
          continue;
        }
        if (row.type === "user" && startId && row.uuid === startId) {
          afterStart = true;
        }
        if (row.type !== "assistant" || !isRecord(row.message)) {
          continue;
        }
        const { id, model, stop_reason: stopReason } = row.message;
        const insideTask =
          afterStart &&
          endTime !== undefined &&
          typeof row.timestamp === "string" &&
          Date.parse(row.timestamp) <= endTime;
        if (
          typeof id === "string" &&
          (messageIds.has(id) || insideTask) &&
          typeof model === "string" &&
          model !== "<synthetic>" &&
          typeof stopReason === "string" &&
          !calls.has(id)
        ) {
          const usage = readCliUsage(row);
          if (usage) {
            calls.set(id, { model, usage });
          }
        }
      }
    }
  } catch {
    // Native logs are optional. A missing transcript must not fail an otherwise successful turn.
  }
  return [...calls.values()];
}
