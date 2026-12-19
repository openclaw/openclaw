import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type {
  AcpxRuntime as BaseAcpxRuntime,
  AcpSessionRecord,
  AcpSessionStore,
} from "acpx/runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AcpRuntime } from "../runtime-api.js";
import {
  renderAgentCommand,
  splitCommandParts,
  withNpmPackagePrefix,
  type AcpxAgentCommand,
} from "./command-line.js";
import {
  readAcpxProcessLeaseIdentity,
  type AcpxProcessLease,
  type AcpxProcessLeaseIdentity,
  type AcpxProcessLeaseStore,
} from "./process-lease.js";
import { isOpenClawLeaseAwareAcpxProcessCommand } from "./process-reaper.js";
type OpenClawRuntimeHandle = Awaited<ReturnType<AcpRuntime["ensureSession"]>>;
export type AcpLoadedSessionRecord =
  | (AcpSessionRecord & Partial<OpenClawLeaseSessionMetadata>)
  | undefined;
export type ResetAwareSessionStore = Omit<AcpSessionStore, "load"> & {
  load: (sessionKey: string) => Promise<AcpLoadedSessionRecord>;
  markFresh: (sessionKey: string, invalidatedAcpSessionId?: string) => void;
  isFresh: (sessionKey: string) => boolean;
  loadForClose: (sessionKey: string) => Promise<AcpLoadedSessionRecord>;
};

type OpenClawLeaseSessionMetadata = {
  openclawLeaseId: string;
  openclawGatewayInstanceId: string;
};

function withOpenClawLeaseSessionMetadata<T extends object>(
  record: T,
  lease: AcpxProcessLeaseIdentity,
): T & OpenClawLeaseSessionMetadata {
  return {
    ...record,
    openclawLeaseId: lease.leaseId,
    openclawGatewayInstanceId: lease.gatewayInstanceId,
  };
}

export type AcpxLaunchLeaseContext = {
  leaseId: string;
  gatewayInstanceId: string;
  sessionKey: string;
  wrapperRoot: string;
  resolvedCommand: AcpxAgentCommand;
  leasedCommand: AcpxAgentCommand;
};

export type AcpxGeneration = {
  id: number;
  owner: symbol;
  resource: string;
  ensureQueue: KeyedAsyncQueue;
  retired: boolean;
  activeOperations: number;
  pendingAdmissions: number;
  admitted: boolean;
  activeRecordOperations: Map<string, number>;
  closedRecordIds: Set<string>;
  afterReset: boolean;
  awaitPriorWrites: boolean;
  records: Map<string, NonNullable<AcpLoadedSessionRecord>>;
  closeCompleted: boolean;
  provisionalOwner?: object;
  delegate?: BaseAcpxRuntime;
  nativeTools?: boolean;
};
export function recordBelongsToBackendSession(
  record: AcpSessionRecord,
  backendSessionId: string | undefined,
): boolean {
  return record.acpSessionId === backendSessionId;
}

export function captureGenerationRecord(
  generation: AcpxGeneration,
  record: NonNullable<AcpLoadedSessionRecord>,
): void {
  if (record.closed || generation.closedRecordIds.has(record.acpxRecordId)) {
    generation.records.delete(record.acpxRecordId);
  } else {
    generation.records.set(record.acpxRecordId, record);
  }
}

export type PiLauncherMigration = Pick<AcpSessionRecord, "lastRequestId"> & {
  backendSessionId: string;
  sessionOrigin?: NonNullable<AcpSessionRecord["acpx"]>["session_origin"];
};

export const acpxGenerationKey = Symbol("openclaw.acpxGeneration");
export type GenerationHandle = OpenClawRuntimeHandle & { [acpxGenerationKey]?: AcpxGeneration };
export const acpxOperationScope = new AsyncLocalStorage<{
  generation: AcpxGeneration;
  closeRecord?: AcpLoadedSessionRecord;
  piLauncherMigration?: PiLauncherMigration;
  onRecordSaved?: (record: AcpSessionRecord) => void;
}>();

export function readRecordAgentCommand(
  record: AcpLoadedSessionRecord,
): AcpxAgentCommand | undefined {
  return record?.agentArgv ?? record?.agentCommand;
}

/**
 * Records saved before npm launches used the plugin prefix adopt it on load, so
 * restore checks, acpx reuse and the relaunch all see the command that will run.
 */
function withNpmPrefixedCommand(
  record: AcpLoadedSessionRecord,
  wrapperRoot: string | undefined,
): AcpLoadedSessionRecord {
  const command = readRecordAgentCommand(record);
  if (!record || !command || !wrapperRoot) {
    return record;
  }
  const prefixed = withNpmPackagePrefix(command, wrapperRoot);
  return prefixed === command
    ? record
    : {
        ...record,
        agentCommand: renderAgentCommand(prefixed),
        agentArgv: Array.isArray(prefixed) ? prefixed : undefined,
      };
}

export function extractGeneratedWrapperPath(command: AcpxAgentCommand | undefined): string {
  const parts = splitCommandParts(command ?? "");
  return (
    parts.find(
      (part) =>
        (part.split(/[\\/]/).pop() ?? "") === "codex-acp-wrapper.mjs" ||
        (part.split(/[\\/]/).pop() ?? "") === "claude-agent-acp-wrapper.mjs",
    ) ?? ""
  );
}

export function selectCurrentSessionLease(params: {
  leases: AcpxProcessLease[];
  sessionKeys: string[];
  rootPid?: number;
}): AcpxProcessLease | undefined {
  const sessionKeys = new Set(normalizeStringEntries(params.sessionKeys));
  const candidates = params.leases.filter((lease) => sessionKeys.has(lease.sessionKey));
  if (params.rootPid) {
    return candidates.find((lease) => lease.rootPid === params.rootPid);
  }
  let selected: AcpxProcessLease | undefined;
  for (const lease of candidates) {
    if (!selected || lease.startedAt > selected.startedAt) {
      selected = lease;
    }
  }
  return selected;
}

const MAX_RESET_MARKS = 1024;
const RESET_MARK_TTL_MS = 60 * 60_000;

export function createResetAwareSessionStore(
  baseStore: AcpSessionStore,
  params?: {
    gatewayInstanceId?: string;
    leaseStore?: AcpxProcessLeaseStore;
    launchScope?: AsyncLocalStorage<AcpxLaunchLeaseContext | undefined>;
    wrapperRoot?: string;
  },
): ResetAwareSessionStore {
  const freshSessionKeys = new Map<
    string,
    { markedAtMs: number; invalidatedAcpSessionId?: string }
  >();
  function freshMark(key: string) {
    const mark = freshSessionKeys.get(key);
    if (mark && Date.now() - mark.markedAtMs > RESET_MARK_TTL_MS) {
      freshSessionKeys.delete(key);
      return undefined;
    }
    return mark;
  }
  const stateQueue = new KeyedAsyncQueue();
  const pendingWrites = new Map<string, Set<Promise<void>>>();

  return {
    async load(sessionId: string): Promise<AcpLoadedSessionRecord> {
      const scope = acpxOperationScope.getStore();
      if (
        scope?.closeRecord &&
        (sessionId === scope.generation.resource || sessionId === scope.closeRecord.acpxRecordId)
      ) {
        return scope.closeRecord;
      }
      const normalized = sessionId.trim();
      const resource = scope?.generation.resource ?? normalized;
      const pending = pendingWrites.get(normalized);
      if (pending && (scope?.generation.awaitPriorWrites || freshMark(resource))) {
        await Promise.allSettled(pending);
      }
      if (scope?.generation.retired) {
        return undefined;
      }
      const freshSince = freshMark(normalized);
      const record = withNpmPrefixedCommand(await baseStore.load(sessionId), params?.wrapperRoot);
      const currentMark = freshMark(normalized);
      if (scope?.generation.retired || (currentMark && currentMark !== freshSince)) {
        return undefined;
      }
      if (freshSince) {
        if (
          !record ||
          record.closed !== false ||
          record.acpx?.reset_on_next_ensure === true ||
          record.acpxRecordId !== normalized ||
          (record.name !== undefined && record.name !== normalized) ||
          !record.acpSessionId ||
          recordBelongsToBackendSession(record, freshSince.invalidatedAcpSessionId)
        ) {
          return undefined;
        }
        const createdAtMs = Date.parse(record.createdAt);
        if (
          !(freshSince.invalidatedAcpSessionId
            ? createdAtMs >= freshSince.markedAtMs
            : createdAtMs > freshSince.markedAtMs)
        ) {
          return undefined;
        }
        if (currentMark === freshSince) {
          freshSessionKeys.delete(normalized);
        }
      }
      if (scope && record) {
        captureGenerationRecord(scope.generation, record);
      }
      if (!record || !params?.leaseStore || !params.gatewayInstanceId) {
        return record;
      }
      const sessionName = record.name || normalized;
      const lease = selectCurrentSessionLease({
        leases: await params.leaseStore.listOpen(params.gatewayInstanceId),
        sessionKeys: [sessionName, normalized],
        rootPid: record.pid,
      });
      if (!lease) {
        return record;
      }
      const leasedRecord = withOpenClawLeaseSessionMetadata(record, lease);
      if (scope) {
        captureGenerationRecord(scope.generation, leasedRecord);
      }
      return leasedRecord;
    },
    async save(record: AcpSessionRecord): Promise<void> {
      const scope = acpxOperationScope.getStore();
      const migration = scope?.piLauncherMigration;
      if (
        scope &&
        migration &&
        !scope.generation.retired &&
        !record.closed &&
        record.acpx?.reset_on_next_ensure !== true &&
        record.acpxRecordId === scope.generation.resource &&
        recordBelongsToBackendSession(record, migration.backendSessionId)
      ) {
        if (record.lastRequestId === undefined && migration.lastRequestId !== undefined) {
          record.lastRequestId = migration.lastRequestId;
        }
        if (migration.sessionOrigin === undefined) {
          delete record.acpx?.session_origin;
        } else {
          record.acpx = { ...record.acpx, session_origin: migration.sessionOrigin };
        }
        delete scope.piLauncherMigration;
      }
      if (scope) {
        captureGenerationRecord(scope.generation, record);
      }
      const resource = record.acpxRecordId;
      const sessionName = record.name;
      const freshSince = sessionName && freshMark(sessionName);
      const retiredCloseRecord =
        scope?.generation.retired && record.closed && record.acpx?.reset_on_next_ensure === true
          ? scope.closeRecord
          : undefined;
      const writeRecord = async () => {
        if (scope?.generation.retired) {
          if (!retiredCloseRecord) {
            return;
          }
          const persisted = await baseStore.load(record.acpxRecordId);
          if (
            !persisted ||
            persisted.acpxRecordId !== retiredCloseRecord.acpxRecordId ||
            !recordBelongsToBackendSession(persisted, retiredCloseRecord.acpSessionId) ||
            persisted.createdAt !== retiredCloseRecord.createdAt
          ) {
            return;
          }
          await baseStore.save(record);
          return;
        }
        let recordToSave = record;
        const launch = params?.launchScope?.getStore();
        const agentCommand = readRecordAgentCommand(record);
        const leasedCommand = launch?.leasedCommand ?? agentCommand;
        const leaseIdentity = launch ?? readAcpxProcessLeaseIdentity(leasedCommand);
        if (
          params?.leaseStore &&
          params.gatewayInstanceId &&
          params.wrapperRoot &&
          (!launch || sessionName === launch.sessionKey) &&
          leasedCommand &&
          leaseIdentity?.gatewayInstanceId === params.gatewayInstanceId &&
          isOpenClawLeaseAwareAcpxProcessCommand({
            command: leasedCommand,
            wrapperRoot: params.wrapperRoot,
          })
        ) {
          const existing = await params.leaseStore.load(leaseIdentity.leaseId);
          const ownsExisting =
            !existing ||
            (existing.gatewayInstanceId === leaseIdentity.gatewayInstanceId &&
              existing.sessionKey === sessionName &&
              existing.wrapperRoot === params.wrapperRoot);
          if (ownsExisting) {
            const adoptingLease = Boolean(
              launch &&
              !isDeepStrictEqual(
                splitCommandParts(launch.resolvedCommand),
                splitCommandParts(launch.leasedCommand),
              ),
            );
            const persistedCommand =
              launch && !adoptingLease ? launch.resolvedCommand : leasedCommand;
            const lifecycleRecord = adoptingLease
              ? {
                  ...record,
                  pid: undefined,
                  processId: undefined,
                  agentStartedAt: undefined,
                }
              : record;
            recordToSave = withOpenClawLeaseSessionMetadata(
              {
                ...lifecycleRecord,
                agentCommand: renderAgentCommand(persistedCommand),
                agentArgv: Array.isArray(persistedCommand) ? persistedCommand : undefined,
              },
              leaseIdentity,
            );
          }
        }
        if (scope?.generation.retired) {
          return;
        }
        await baseStore.save(recordToSave);
        if (scope && !scope.generation.retired) {
          scope.generation.awaitPriorWrites = false;
          scope.onRecordSaved?.(recordToSave);
        }
        if (
          sessionName &&
          freshSince &&
          !scope?.generation.retired &&
          freshSessionKeys.get(sessionName) === freshSince
        ) {
          freshSessionKeys.delete(sessionName);
        }
      };
      const writes = pendingWrites.get(resource) ?? new Set<Promise<void>>();
      const previous = [...writes];
      const write =
        scope?.generation.awaitPriorWrites || retiredCloseRecord
          ? Promise.allSettled(previous).then(() => stateQueue.enqueue(resource, writeRecord))
          : writeRecord();
      writes.add(write);
      pendingWrites.set(resource, writes);
      try {
        await write;
      } finally {
        writes.delete(write);
        if (writes.size === 0 && pendingWrites.get(resource) === writes) {
          pendingWrites.delete(resource);
        }
      }
    },
    loadForClose: (sessionKey) => baseStore.load(sessionKey),
    isFresh: (sessionKey) => Boolean(freshMark(sessionKey.trim())),
    markFresh(sessionKey, invalidatedAcpSessionId) {
      const normalized = sessionKey.trim();
      if (!normalized) {
        return;
      }
      const markedAtMs = Date.now();
      freshSessionKeys.delete(normalized);
      freshSessionKeys.set(normalized, { markedAtMs, invalidatedAcpSessionId });
      for (const [key, mark] of freshSessionKeys) {
        if (
          freshSessionKeys.size > MAX_RESET_MARKS ||
          markedAtMs - mark.markedAtMs > RESET_MARK_TTL_MS
        ) {
          freshSessionKeys.delete(key);
        }
      }
    },
  };
}
