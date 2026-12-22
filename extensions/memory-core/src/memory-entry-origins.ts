import path from "node:path";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { MemoryEntryOrigin } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { openOpenClawAgentSqliteWorkerStoreV2 } from "openclaw/plugin-sdk/sqlite-runtime";
import { DREAMS_FILENAMES, readDreamsFile } from "./dreaming-dreams-file.js";
import {
  captureMemoryAgentDatabaseOptions,
  captureMemoryAgentReadTarget,
} from "./memory-agent-database.js";
import {
  MEMORY_SESSION_TOMBSTONE_BATCH_SIZE,
  type MemoryEntryOriginOperations,
} from "./memory-entry-origins-task.js";
import { extractPromotionKeys } from "./short-term-promotion-memory-write.js";

export type { MemoryEntryOrigin };

const loadMemoryCpuProcessEntrypoints = createLazyRuntimeModule(
  () => import("./memory/manager-cpu-entrypoints.js"),
);
const loadMemoryCpuWorkerRuntime = createLazyRuntimeModule(
  () => import("./memory/manager-cpu-worker-runtime.js"),
);
type OriginDatabaseOptions = ReturnType<typeof captureMemoryAgentDatabaseOptions>;

async function pruneOriginRows(
  options: OriginDatabaseOptions,
  input: MemoryEntryOriginOperations["prune"]["input"],
  assertOriginal?: () => void,
): Promise<void> {
  const { memoryCpuProcessEntrypoints } = await loadMemoryCpuProcessEntrypoints();
  const moduleUrl = resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.entryOrigins);
  assertOriginal?.();
  const worker = await openOpenClawAgentSqliteWorkerStoreV2<MemoryEntryOriginOperations>(
    options,
    { version: 2, assertCurrent: () => assertOriginal?.() },
    { moduleUrl, input: { kind: "origin-existing" } },
  );
  try {
    await worker.executeExisting({ type: "prune", input }, () => assertOriginal?.());
  } finally {
    await worker.close();
  }
}

export async function listMemoryEntryOrigins(
  params: {
    agentId: string;
    sessionIds?: readonly string[];
    entryKeys?: readonly string[];
  },
  options?: OriginDatabaseOptions,
): Promise<MemoryEntryOrigin[]> {
  if (params.sessionIds?.length === 0 || params.entryKeys?.length === 0) {
    return [];
  }
  const target = captureMemoryAgentReadTarget(
    options ?? captureMemoryAgentDatabaseOptions(params.agentId),
  );
  const filters = {
    ...(params.sessionIds ? { sessionIds: [...params.sessionIds] } : {}),
    ...(params.entryKeys ? { entryKeys: [...params.entryKeys] } : {}),
  };
  const { runMemoryOriginRead } = await loadMemoryCpuWorkerRuntime();
  return (await runMemoryOriginRead({ ...target, ...filters, kind: "origin-rows" })).rows;
}

export async function findForgottenMemorySessionIds(params: {
  agentId: string;
  sessionIds: readonly string[];
}): Promise<Set<string>> {
  const forgotten = new Set<string>();
  if (params.sessionIds.length === 0) {
    return forgotten;
  }
  const target = captureMemoryAgentReadTarget(captureMemoryAgentDatabaseOptions(params.agentId));
  const sessionIds = [...params.sessionIds];
  const { runMemoryOriginRead } = await loadMemoryCpuWorkerRuntime();
  for (let start = 0; start < sessionIds.length; start += MEMORY_SESSION_TOMBSTONE_BATCH_SIZE) {
    const page = sessionIds.slice(start, start + MEMORY_SESSION_TOMBSTONE_BATCH_SIZE);
    const { indices } = await runMemoryOriginRead({
      ...target,
      sessionIds: page,
      kind: "session-tombstones",
    });
    for (const index of indices) {
      forgotten.add(page[index]!);
    }
  }
  return forgotten;
}

export async function pruneMemoryEntryOrigins(params: {
  workspaceDir: string;
  agentIds: readonly string[];
  entryKeys: Iterable<string>;
  retainedEntryKeys: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
}): Promise<void> {
  const entryKeys = [...new Set(params.entryKeys)].filter(
    (key) => !params.retainedEntryKeys.has(key),
  );
  if (entryKeys.length === 0) {
    return;
  }
  const owners = [...new Set(params.agentIds)].map((id) =>
    captureMemoryAgentDatabaseOptions(id, params.env),
  );
  const diaries = await Promise.all(
    DREAMS_FILENAMES.map((name) =>
      readDreamsFile(path.join(params.workspaceDir, name), params.workspaceDir),
    ),
  );
  const diaryKeys = new Set(diaries.flatMap(extractPromotionKeys));
  for (const options of owners) {
    await pruneOriginRows(
      options,
      {
        agentId: options.agentId,
        entryKeys: entryKeys.filter((key) => !diaryKeys.has(key)),
      },
      params.assertCurrent,
    );
  }
}
