import path from "node:path";
import {
  readFileWindowFully,
  root as openSafeFilesystemRoot,
} from "openclaw/plugin-sdk/file-access-runtime";
import { resolveCodexAppServerVerifiedLocalHomeDir } from "./auth-start-options.js";
import { isJsonObject } from "./protocol.js";
import { canResumeCodexRollout } from "./rollout-file-version.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";

const MAX_LIVE_INPUT_BYTES = 256 * 1024;

// These are native history positions, not item ordinals. A sibling yield's watermark
// precedes the wait output even when the app-server delivered that output first.
export function sampledNativeWaitCalls(
  appended: string,
  turnId: string,
  yieldId: string,
  waits: ReadonlySet<string>,
): string[] {
  const outputs = new Map<string, number>();
  let sampled: number | undefined;
  if (!appended.endsWith("\n")) {
    return [];
  }
  for (const line of appended.split("\n").slice(0, -1)) {
    const row: unknown = JSON.parse(line);
    if (!isJsonObject(row)) {
      return [];
    }
    const item = row.payload;
    if (
      row.type === "compacted" ||
      (row.type === "event_msg" && isJsonObject(item) && item.type === "thread_rolled_back")
    ) {
      return [];
    }
    if (row.type !== "response_item" || !isJsonObject(item)) {
      continue;
    }
    const stamp = item.internal_chat_message_metadata_passthrough;
    if (!isJsonObject(stamp) || stamp.turn_id !== turnId || !isJsonObject(row.metadata)) {
      continue;
    }
    const id = item.call_id;
    if (typeof id !== "string") {
      continue;
    }
    if (item.type === "function_call_output" && waits.has(id)) {
      const seq = row.metadata.history_sequence;
      if (outputs.has(id) || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) {
        return [];
      }
      outputs.set(id, seq);
    } else if (
      id === yieldId &&
      item.type === "function_call" &&
      (item.name === "sessions_yield" || item.name === "openclaw_sessions_yield")
    ) {
      const seq = row.metadata.sampled_through_sequence;
      if (sampled !== undefined || typeof seq !== "number" || !Number.isSafeInteger(seq)) {
        return [];
      }
      sampled = seq;
    }
  }
  return [...outputs]
    .filter(([, seq]) => sampled !== undefined && seq <= sampled)
    .map(([id]) => id);
}

// Pin EOF before this turn starts. Never search for a file, read a prior turn, or
// use a remote path. Missing, rewritten, over-budget or unflushed evidence is unknown.
export async function openNativeWaitInputWindow(resources: StartedCodexAttemptResources) {
  const { client, thread } = resources.state;
  if (!thread.rolloutPath || thread.lifecycle?.action !== "resumed") {
    return;
  }
  const { appServer, agentDir } = resources.prompt.context.runtime.connection;
  const home = resolveCodexAppServerVerifiedLocalHomeDir(
    appServer,
    agentDir,
    client.getRuntimeIdentity()?.codexHome,
  );
  if (
    !home ||
    !path.isAbsolute(thread.rolloutPath) ||
    !path.basename(thread.rolloutPath).endsWith(`-${thread.threadId}.jsonl`)
  ) {
    return;
  }
  const root = path.join(home, "sessions");
  const relative = path.relative(root, thread.rolloutPath);
  const safe = await openSafeFilesystemRoot(root, {
    hardlinks: "reject",
    symlinks: "reject",
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
  const start = await safe.open(relative);
  await start.handle.close();
  return async (turnId: string, yieldId: string, waits: ReadonlySet<string>) => {
    const now = await safe.open(relative);
    try {
      const bytes = now.stat.size - start.stat.size;
      if (
        !canResumeCodexRollout(start.stat, now.stat) ||
        bytes <= 0 ||
        bytes > MAX_LIVE_INPUT_BYTES
      ) {
        return [];
      }
      const buffer = Buffer.allocUnsafe(bytes);
      if ((await readFileWindowFully(now.handle, buffer, start.stat.size)) !== bytes) {
        return [];
      }
      return sampledNativeWaitCalls(buffer.toString("utf8"), turnId, yieldId, waits);
    } finally {
      await now.handle.close();
    }
  };
}
