import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import path from "node:path";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { root as openSafeFilesystemRoot } from "openclaw/plugin-sdk/file-access-runtime";
import { readCodexSessionMetaRecord } from "../session-catalog-provenance.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { canResumeCodexRollout } from "./rollout-file-version.js";

export type CodexAgentsMdSnapshot = { directory: string | null; text: string | null };

export type CodexNativeModelContext = {
  baseInstructions?: string;
  baseInstructionsEstimated?: true;
  agentsMd?: CodexAgentsMdSnapshot;
};

type CodexModelContextScan = {
  sessionsRoot: string;
  rolloutPath: string;
  stat?: Stats;
  offset: number;
  baseline: boolean;
  agentsMd?: CodexAgentsMdSnapshot;
};

type CodexWorkspaceSessionMeta = {
  sessionsRoot: string;
  rolloutPath: string;
  metadata: JsonObject;
  bytes: number;
};

export type CodexClientWorkspaceState = {
  closed: boolean;
  sessionMetadata: Map<string, CodexWorkspaceSessionMeta>;
  modelContextScans: Map<string, CodexModelContextScan>;
  workspaceReferences: Map<string, { digest?: string; needsReintroduction: boolean }>;
};

const MODEL_CONTEXT_READ_CHUNK_BYTES = 1024 * 1024;
const MAX_WORKSPACE_SESSION_META_BYTES = 4 * 1024 * 1024;

export function prepareCodexWorkspaceReferenceState(
  state: CodexClientWorkspaceState | undefined,
  threadId: string,
  reference: string | undefined,
) {
  const digest = createHash("sha256")
    .update(reference ?? "")
    .digest("hex");
  const previous = state?.workspaceReferences.get(threadId) ?? { needsReintroduction: true };
  if (state && !state.closed) {
    state.workspaceReferences.set(threadId, previous);
  }
  return {
    include: previous.needsReintroduction || previous.digest !== digest,
    accepted: () => {
      if (!state || state.closed || state.workspaceReferences.get(threadId) !== previous) {
        return;
      }
      state.workspaceReferences.set(threadId, { digest, needsReintroduction: false });
    },
  };
}

async function readCodexWorkspaceSessionMetaRecord(
  client: CodexAppServerClient,
  state: CodexClientWorkspaceState | undefined,
  sessionsRoot: string,
  boundRolloutPath: string | undefined,
  threadId: string,
  maxCachedSessions: number,
): Promise<CodexWorkspaceSessionMeta> {
  let rolloutPath = boundRolloutPath;
  if (!state || state.closed) {
    throw new Error("Codex native metadata requires a live selected client");
  }
  const cachedRecord = state.sessionMetadata.get(threadId);
  if (
    cachedRecord &&
    cachedRecord.sessionsRoot === sessionsRoot &&
    (!rolloutPath || cachedRecord.rolloutPath === rolloutPath)
  ) {
    return cachedRecord;
  }
  if (!rolloutPath) {
    const { thread } = await client.request("thread/read", { threadId, includeTurns: false });
    if (thread.id !== threadId || !thread.path) {
      throw new Error("Codex native metadata has no verified thread path");
    }
    rolloutPath = thread.path;
  }
  const record = await readCodexSessionMetaRecord(sessionsRoot, rolloutPath, threadId);
  if (state.closed || !record) {
    throw new Error("Codex native metadata is unavailable on the selected client");
  }
  const entry = { sessionsRoot, rolloutPath, ...record };
  const cache = state.sessionMetadata;
  cache.delete(threadId);
  cache.set(threadId, entry);
  pruneMapToMaxSize(cache, maxCachedSessions);
  let bytes = 0;
  for (const cached of cache.values()) {
    bytes += cached.bytes;
  }
  for (const [id, cached] of cache) {
    if (bytes <= MAX_WORKSPACE_SESSION_META_BYTES) {
      break;
    }
    cache.delete(id);
    bytes -= cached.bytes;
  }
  return entry;
}

export async function readCodexWorkspaceSessionMeta(
  client: CodexAppServerClient,
  state: CodexClientWorkspaceState | undefined,
  sessionsRoot: string,
  boundRolloutPath: string | undefined,
  threadId: string,
  maxCachedSessions: number,
): Promise<JsonObject> {
  const { metadata } = await readCodexWorkspaceSessionMetaRecord(
    client,
    state,
    sessionsRoot,
    boundRolloutPath,
    threadId,
    maxCachedSessions,
  );
  return metadata;
}

function readAgentsMdSnapshot(value: JsonValue | undefined): CodexAgentsMdSnapshot | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  return {
    directory: typeof value.directory === "string" ? value.directory : null,
    text: typeof value.text === "string" ? value.text : null,
  };
}

function applyModelContextRolloutLine(scan: CodexModelContextScan, line: Buffer): void {
  if (
    !line.includes('"type":"world_state"') &&
    !line.includes('"type":"compacted"') &&
    !line.includes('"type":"thread_rolled_back"')
  ) {
    return;
  }
  let record: unknown;
  try {
    record = JSON.parse(line.toString("utf8"));
  } catch {
    return;
  }
  if (!isJsonObject(record)) {
    return;
  }
  if (
    record.type === "compacted" ||
    (record.type === "event_msg" &&
      isJsonObject(record.payload) &&
      record.payload.type === "thread_rolled_back")
  ) {
    scan.baseline = false;
    scan.agentsMd = undefined;
    return;
  }
  const payload = record.payload;
  if (record.type !== "world_state" || !isJsonObject(payload) || !isJsonObject(payload.state)) {
    return;
  }
  if (payload.full === true) {
    scan.baseline = true;
    scan.agentsMd = readAgentsMdSnapshot(payload.state.agents_md);
    return;
  }
  if (!scan.baseline || !("agents_md" in payload.state)) {
    return;
  }
  const patch = payload.state.agents_md;
  scan.agentsMd = isJsonObject(patch)
    ? readAgentsMdSnapshot({
        directory: scan.agentsMd?.directory ?? null,
        text: scan.agentsMd?.text ?? null,
        ...patch,
      })
    : undefined;
}

async function scanCodexModelContextRollout(
  scan: CodexModelContextScan,
  signal: AbortSignal | undefined,
): Promise<void> {
  const safeRoot = await openSafeFilesystemRoot(scan.sessionsRoot, {
    hardlinks: "reject",
    maxBytes: Number.MAX_SAFE_INTEGER,
    symlinks: "reject",
  });
  const opened = await safeRoot.open(path.relative(scan.sessionsRoot, scan.rolloutPath));
  try {
    const size = opened.stat.size;
    if (scan.stat && !canResumeCodexRollout(scan.stat, opened.stat)) {
      scan.offset = 0;
      scan.baseline = false;
      scan.agentsMd = undefined;
    }
    scan.stat = opened.stat;
    const fragments: Buffer[] = [];
    let position = scan.offset;
    while (position < size) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(MODEL_CONTEXT_READ_CHUNK_BYTES, size - position));
      const { bytesRead } = await opened.handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      const read = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end; (end = read.indexOf(0x0a, start)) !== -1; start = end + 1) {
        let line = read.subarray(start, end);
        if (fragments.length > 0) {
          fragments.push(line);
          line = Buffer.concat(fragments);
          fragments.length = 0;
        }
        applyModelContextRolloutLine(scan, line);
        scan.offset = position - read.length + end + 1;
      }
      if (start < read.length) {
        fragments.push(read.subarray(start));
      }
    }
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

export async function readCodexWorkspaceModelContext(
  client: CodexAppServerClient,
  state: CodexClientWorkspaceState | undefined,
  sessionsRoot: string,
  boundRolloutPath: string | undefined,
  threadId: string,
  maxCachedSessions: number,
  signal?: AbortSignal,
): Promise<CodexNativeModelContext> {
  const { metadata, rolloutPath } = await readCodexWorkspaceSessionMetaRecord(
    client,
    state,
    sessionsRoot,
    boundRolloutPath,
    threadId,
    maxCachedSessions,
  );
  if (!state || state.closed) {
    throw new Error("Codex native model context is unavailable on the selected client");
  }
  const previous = state.modelContextScans.get(threadId);
  const scan: CodexModelContextScan =
    previous?.sessionsRoot === sessionsRoot && previous.rolloutPath === rolloutPath
      ? { ...previous }
      : { sessionsRoot, rolloutPath, offset: 0, baseline: false };
  try {
    await scanCodexModelContextRollout(scan, signal);
  } finally {
    if (!state.closed && state.modelContextScans.get(threadId) === previous) {
      state.modelContextScans.delete(threadId);
      state.modelContextScans.set(threadId, scan);
      pruneMapToMaxSize(state.modelContextScans, maxCachedSessions);
    }
  }
  const baseInstructions = isJsonObject(metadata.base_instructions)
    ? metadata.base_instructions.text
    : undefined;
  return {
    ...(typeof baseInstructions === "string" ? { baseInstructions } : {}),
    ...(scan.agentsMd ? { agentsMd: { ...scan.agentsMd } } : {}),
  };
}
