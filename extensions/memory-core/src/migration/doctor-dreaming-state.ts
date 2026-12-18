import { existsSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  configureMemoryCoreState,
  DREAMING_MEMORY_BACKUP_NAMESPACE,
  memoryCoreWorkspaceEntryKey,
  memoryCoreWorkspaceStateKey,
  SESSION_BACKFILL_FILES_NAMESPACE,
  SHORT_TERM_LOCK_MAX_ENTRIES,
  SHORT_TERM_LOCK_NAMESPACE,
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE,
} from "../dreaming-state.js";
import { memoryHostWorkspacePrefix } from "./doctor-host-event-sources.js";
import { reportReview } from "./doctor-memory-reports.js";
import {
  memoryNoteReader,
  openWorkspace,
  retiredMemoryFiles,
} from "./doctor-retired-memory-files.js";
import { retiredMemoryEvents } from "./retired-memory-events.js";

const workspaceNamespaces = [
  "dreaming-daily-ingestion",
  "dreaming-session-ingestion-files",
  "dreaming-session-ingestion-seen",
  "legacy-dreaming-source-acknowledgements",
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE,
  DREAMING_MEMORY_BACKUP_NAMESPACE,
];

type Input = Pick<
  Parameters<PluginDoctorStateMigration["detectLegacyState"]>[0],
  "config" | "env" | "context"
>;

async function scopedEntries(store: PluginStateKeyedStore<unknown>, prefix: string) {
  const entries = store.entriesInKeyRange
    ? await store.entriesInKeyRange({
        keyStartInclusive: prefix + ":",
        keyEndExclusive: prefix + ";",
        limit: 50000,
        order: "asc",
      })
    : await store.entries();
  return entries.filter(({ key }) => key.startsWith(prefix + ":"));
}

async function removeUnchanged(
  store: PluginStateKeyedStore<unknown>,
  key: string,
  expected: unknown,
) {
  if (!store.observe || !store.compareAndApply) {
    throw new Error("Memory retirement requires conditional state deletion");
  }
  const current = await store.observe(key);
  if (current.value === undefined) {
    return;
  }
  if (
    !isDeepStrictEqual(current.value, expected) ||
    (
      await store.compareAndApply(key, current.comparison, {
        operation: "delete",
        action: "delete",
      })
    ).status !== "applied"
  ) {
    throw new Error("Memory state changed during retirement. Retry Doctor.");
  }
}

async function workspaces({ config, env }: Pick<Input, "config" | "env">) {
  const { resolveMemoryWorkspaces } = await import("openclaw/plugin-sdk/memory-core-host-status");
  return resolveMemoryWorkspaces(config, { env });
}
async function agentTargets(agentIds: string[], env: NodeJS.ProcessEnv) {
  const { captureMemoryAgentDatabaseOptions } = await import("../memory-agent-database.js");
  return agentIds
    .map((id) => captureMemoryAgentDatabaseOptions(id, env))
    .filter((owner) => existsSync(owner.path));
}
async function workspacePlan(workspaceDir: string, agentIds: string[], { context, env }: Input) {
  const claims = new Map<string, Record<string, unknown>>();
  const files = await openWorkspace(workspaceDir);
  const notes = files ? memoryNoteReader(files) : undefined;
  const unreadable: unknown[] = [];
  const sources = files ? await retiredMemoryFiles(files, (error) => unreadable.push(error)) : [];
  const corpusPaths = new Set(sources.filter((file) => file.corpus).map((file) => file.relative));
  const checkpoints = new Map<string, () => Promise<void>>();
  const rows: Array<() => Promise<void>> = [];
  const report = reportReview(workspaceDir, context, files?.rootReal);
  const roots = new Set([workspaceDir, files?.rootReal ?? workspaceDir]);
  const open = (namespace: string, maxEntries = 50000) =>
    context.openPluginStateKeyedStore<unknown>({ namespace, maxEntries });
  for (const dir of roots) {
    const scope = memoryCoreWorkspaceStateKey(dir);
    for (const namespace of workspaceNamespaces) {
      const store = open(namespace);
      for (const { key, value } of await scopedEntries(store, scope)) {
        if (
          !isRecord(value) ||
          value.workspaceKey !== scope ||
          typeof value.key !== "string" ||
          key !== memoryCoreWorkspaceEntryKey(dir, value.key) ||
          typeof value.workspaceDir !== "string" ||
          memoryCoreWorkspaceStateKey(value.workspaceDir) !== scope
        ) {
          continue;
        }
        if (
          namespace === SHORT_TERM_META_NAMESPACE &&
          value.key !== "recall" &&
          value.key !== "phase"
        ) {
          continue;
        }
        if (
          namespace === "legacy-dreaming-source-acknowledgements" &&
          !/^legacy-source:(?:daily ingestion|session ingestion|short-term recall|phase signals)$/u.test(
            value.key,
          )
        ) {
          continue;
        }
        if (
          namespace === SHORT_TERM_RECALL_NAMESPACE &&
          isRecord(value.value) &&
          value.value.key === value.key &&
          typeof value.value.path === "string" &&
          corpusPaths.has(value.value.path) &&
          (/^memory:claim:[a-f0-9]{12}$/u.test(value.key) ||
            (value.key.startsWith(`memory:${value.value.path}:`) &&
              /^\d+:\d+:[a-f0-9]{12}$/u.test(value.key.slice(value.value.path.length + 8))))
        ) {
          claims.set(value.key, value.value);
        }
        rows.push(async () => {
          if (
            namespace === "dreaming-session-ingestion-files" &&
            isRecord(value.value) &&
            value.value.markdown === true
          ) {
            await open(SESSION_BACKFILL_FILES_NAMESPACE).registerIfAbsent(key, value);
          }
          await removeUnchanged(store, key, value);
        });
      }
    }
    const locks = open(SHORT_TERM_LOCK_NAMESPACE, SHORT_TERM_LOCK_MAX_ENTRIES);
    const lock = await locks.lookup(scope);
    if (
      isRecord(lock) &&
      typeof lock.owner === "string" &&
      typeof lock.acquiredAt === "number" &&
      (await import("../memory-workspace-lock.js")).isShortTermLockStealable(
        {
          owner: lock.owner,
          acquiredAt: lock.acquiredAt,
          ...(typeof lock.ownerStartTime === "number"
            ? { ownerStartTime: lock.ownerStartTime }
            : {}),
        },
        Date.now(),
      )
    ) {
      rows.push(() => removeUnchanged(locks, scope, lock));
    }
    const prefix = memoryHostWorkspacePrefix(dir);
    for (const file of sources.slice()) {
      if (!file.archive) {
        continue;
      }
      const store = context.openPluginStateKeyedStore<unknown>({
        namespace: "memory-host.event-migration-checkpoints",
        maxEntries: 10000,
        overflowPolicy: "reject-new",
      });
      const key = `${prefix}:archive:${file.archive.generation}`;
      const checkpoint = await store.lookup(key);
      if (isRecord(checkpoint) && checkpoint.kind === "migration-checkpoint") {
        if (checkpoint.contentHash !== file.archive.hash) {
          sources.splice(sources.indexOf(file), 1);
          continue;
        }
        checkpoints.set(file.relative, () => removeUnchanged(store, key, checkpoint));
      }
    }
    const events = open("memory-host.events", 10000);
    const existing = await scopedEntries(events, `${prefix}:event`);
    const stored = existing.flatMap(({ key, value }) =>
      isRecord(value) && value.kind === "event" ? [{ key, value, event: value.event }] : [],
    );
    const retired = retiredMemoryEvents(stored.map((row) => row.event));
    const completions: Array<() => Promise<void>> = [];
    for (const { key, value, event } of stored) {
      if (!retired.has(event)) {
        continue;
      }
      if (isRecord(event) && event.type === "memory.dream.completed") {
        completions.push(async () => {
          if (notes && typeof value.recordedAt === "number") {
            await report.capture(
              event,
              typeof value.sequence === "number" && value.sequence < 0
                ? undefined
                : value.recordedAt,
            );
          }
          await removeUnchanged(events, key, value);
        });
      } else {
        rows.push(() => removeUnchanged(events, key, value));
      }
    }
    rows.push(...completions);
    if (retired.size && retired.size === existing.length) {
      const cursors = open("memory-host.event-cursors", 1000);
      const key = `${prefix}:cursor`;
      const cursor = await cursors.lookup(key);
      if (isRecord(cursor) && cursor.kind === "cursor") {
        rows.unshift(() => removeUnchanged(cursors, key, cursor));
      }
    }
  }
  const targets = corpusPaths.size ? await agentTargets(agentIds, env) : [];
  return {
    unreadable,
    databases: targets.map((owner) => owner.path),
    workspaceDir,
    rows,
    sources,
    async apply() {
      if (notes) {
        if (corpusPaths.size) {
          configureMemoryCoreState(context.openPluginStateKeyedStore);
          const { retainCorpusEvidence } = await import("./doctor-corpus-evidence.js");
          const retainedEntryKeys = await retainCorpusEvidence(
            workspaceDir,
            await notes(),
            sources,
            targets,
            claims,
          );
          if (targets.length && claims.size) {
            const { pruneMemoryEntryOrigins } = await import("../memory-entry-origins.js");
            for (const { agentId } of targets) {
              const prune = (assertCurrent?: () => void) =>
                pruneMemoryEntryOrigins({
                  assertCurrent,
                  workspaceDir,
                  agentIds: [agentId],
                  env,
                  entryKeys: claims.keys(),
                  retainedEntryKeys,
                });
              if (context.runAgentWorker) {
                await context.runAgentWorker(agentId, prune);
              } else {
                await prune();
              }
            }
          }
        }
        for (const source of sources) {
          if (source.corpus) {
            continue;
          }
          for (const event of source.events ?? []) {
            if (isRecord(event) && typeof event.timestamp === "string") {
              await report.capture(event);
            }
          }
          await checkpoints.get(source.relative)?.();
          await source.remove();
        }
      }
      for (const remove of rows) {
        await remove();
      }
      for (const source of sources) {
        if (source.corpus) {
          await source.remove();
        }
      }
    },
  };
}

export async function planRetiredMemoryState(input: Input) {
  const plans: Awaited<ReturnType<typeof workspacePlan>>[] = [];
  for (const { workspaceDir, agentIds } of await workspaces(input)) {
    const plan = await workspacePlan(workspaceDir, agentIds, input);
    if (plan.rows.length || plan.sources.length || plan.unreadable.length) {
      plans.push(plan);
    }
  }
  const files = plans.flatMap((plan) =>
    plan.sources.map(({ relative }) => path.join(plan.workspaceDir, relative)),
  );
  const rowCount = plans.reduce((sum, plan) => sum + plan.rows.length, 0);
  const unreadable = plans.flatMap((plan) => plan.unreadable);
  const summary = `${rowCount} retired Dreaming state rows and ${files.length} machine files`;
  return {
    files,
    databases: plans.flatMap((plan) => plan.databases),
    databaseWork:
      rowCount > 0 || plans.some((plan) => plan.sources.some((file) => file.events || file.corpus)),
    preview: unreadable.length
      ? ["- Retry unreadable retired Memory Core files"]
      : plans.length
        ? [`- Remove ${summary}`]
        : [],
    async apply() {
      if (unreadable.length) {
        throw unreadable[0];
      }
      for (const plan of plans) {
        await plan.apply();
      }
      return { changes: plans.length ? [`Removed ${summary}.`] : [], warnings: [] };
    },
  };
}

export const dreamingStateMigration: PluginDoctorStateMigration = {
  id: "memory-core-retired-dreaming-state",
  label: "Memory Core retired Dreaming state",
  async collectBackupResources(params) {
    const resources: Array<{ path: string; kind: "file" | "sqlite" }> = [];
    for (const { workspaceDir: dir, agentIds } of await workspaces(params)) {
      const files = await openWorkspace(dir);
      if (files) {
        const sources = await retiredMemoryFiles(files);
        if (sources.some((file) => file.corpus)) {
          for (const owner of await agentTargets(agentIds, params.env)) {
            resources.push({ path: owner.path, kind: "sqlite" });
          }
        }
        for (const { relative } of sources) {
          resources.push({ path: path.join(dir, relative), kind: "file" });
        }
      }
    }
    return resources;
  },
  async detectLegacyState(params) {
    if (params.invocationPurpose === "startup") {
      return null;
    }
    const { preview } = await planRetiredMemoryState(params);
    return preview.length ? { preview } : null;
  },
  async migrateLegacyState(params) {
    if (params.invocationPurpose === "startup") {
      return { changes: [], warnings: [] };
    }
    return (await planRetiredMemoryState(params)).apply();
  },
};
