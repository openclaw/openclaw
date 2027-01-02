import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import type { ErrorShape } from "../../packages/gateway-protocol/src/schema/frames.js";
import { listGatewayOwnedAgentIds } from "../agents/agent-roster.js";
import {
  listAgentIds,
  tryResolveAmbientOwnerAgentId,
  tryResolveLegacyCompatibilityAgentId,
} from "../agents/agent-scope-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { runWithSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import { isSqliteCorruptionError, isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
} from "../infra/sqlite-worker-error.js";
import {
  formatAgentDatabaseCorruptionRepairHint,
  formatAgentDatabaseOwnershipRepairHint,
} from "../infra/state-migrations.agent-owner-guidance.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../routing/session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import { resolveAgentCreationClaimAgentId } from "./agent-creation-claim.js";
import { AgentDatabaseStartupPublicationError } from "./agent-database-admission-error.js";
import { agentDatabaseTerminalOpens } from "./openclaw-agent-db-terminal.js";
import { isSameOpenClawAgentDatabasePath } from "./openclaw-agent-db.paths.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export type AgentDatabaseAdmissionRefusal = {
  agentId: string;
  paths: string[];
  reason: string;
  repairHint: string;
} & (
  | { code: "agent-database-ownership-mismatch"; embeddedOwnerId: string }
  | {
      code:
        | "agent-database-inspection-pending"
        | "agent-database-inspection-failed"
        | "agent-database-held"
        | "agent-deletion";
      embeddedOwnerId?: undefined;
    }
);

type AdmissionOptions = { env?: NodeJS.ProcessEnv };

export function createAgentDatabaseAdmissionErrorShape(
  refusal: AgentDatabaseAdmissionRefusal,
): ErrorShape {
  const retryable = refusal.code === "agent-database-inspection-pending";
  return {
    code: "UNAVAILABLE",
    message: `${refusal.reason}\n${refusal.repairHint}`,
    details: refusal,
    retryable,
    ...(retryable ? { retryAfterMs: 250 } : {}),
  };
}

const log = createSubsystemLogger("state/agent-database");
const reportedKept = new Set<string>();
const refusalCauses = new WeakMap<AgentDatabaseAdmissionRefusal, unknown>();
const corruptRefusalStates = new WeakMap<AgentDatabaseAdmissionRefusal, string>();
const corruptByAgent = new Map<string, Set<AgentDatabaseAdmissionError>>();
const readAdmissions = new Map<
  AgentDatabaseAdmissionRefusal,
  { key: string; paths: readonly string[]; assertCurrent: () => void }
>();

const refusalsByState = new Map<
  string,
  {
    source: "startup" | "diagnostic";
    refusals: Map<string, AgentDatabaseAdmissionRefusal>;
  }
>();

const preparation = new AsyncLocalStorage<{
  refusal: AgentDatabaseAdmissionRefusal;
  key: string;
  access: "read" | "write";
  active: boolean;
  assertCurrent: () => void;
  signal?: AbortSignal;
  workers: AsyncDisposableStack;
}>();

export function runOutsideAgentDatabasePreparation<T>(run: () => T): T {
  return preparation.exit(run);
}

export function retainAgentDatabaseStartupWorker(
  agentId: string,
  options: AdmissionOptions,
  close: () => Promise<void>,
): boolean {
  const scope = preparation.getStore();
  if (
    scope?.access !== "write" ||
    scope.refusal.agentId !== agentId ||
    scope.key !== stateKey(options)
  ) {
    return false;
  }
  scope.assertCurrent();
  scope.workers.defer(() => racePromiseWithAbortSignal(close(), scope.signal));
  return true;
}

export function isAgentDatabasePreparationRetryable(error: unknown): boolean {
  return (
    !hasSqliteWorkerOutcomeUnknown(error) &&
    (isSqliteLockError(error) ||
      isSqliteWorkerError(error, "overloaded") ||
      (error instanceof WorkerTaskError && error.code === "overloaded"))
  );
}

export function createAgentDatabaseInspectionRefusal(params: {
  agentId: string;
  paths: string[];
  reason: string;
  pending?: boolean;
  cause?: unknown;
}): AgentDatabaseAdmissionRefusal {
  const candidateSnapshotCapacity =
    resolveUpdateRehearsalRoot(process.env) &&
    params.reason.includes("creating its private snapshot:") &&
    /(?:code=(?:ENOSPC|EDQUOT)\b|errcode=13\b)/u.test(params.reason);
  const serializationFailure = collectNestedErrorCandidates(params.cause).some(
    (error) => error instanceof Error && error.name === "DataCloneError",
  );
  const locked = !params.pending && isSqliteLockError(params.cause);
  const publicationFailure = params.cause instanceof AgentDatabaseStartupPublicationError;
  const refusal: AgentDatabaseAdmissionRefusal = {
    agentId: params.agentId,
    paths: params.paths,
    code: params.pending ? "agent-database-inspection-pending" : "agent-database-inspection-failed",
    reason: locked ? "database locked by another process" : params.reason,
    repairHint:
      !params.pending && isAgentDatabasePreparationRetryable(params.cause)
        ? "Wait for competing database work to finish, then restart the Gateway to retry admission. Lock or worker capacity contention does not require database repair."
        : candidateSnapshotCapacity
          ? "Free space in the reported snapshot cache, then retry the update. This candidate snapshot failure does not require repairing the serving database."
          : serializationFailure
            ? "A worker request could not be serialized. Update OpenClaw and restart the Gateway; repeating database migration will not repair this request."
            : publicationFailure
              ? "Sessions remain unavailable because newer config or plugin changes kept replacing this agent's runtime preparation. Restart the Gateway to retry admission. This failure does not require database repair."
              : params.pending
                ? "Startup preparation is in progress or waiting for capacity. Retry the request after startup preparation finishes. Pending startup does not indicate a database failure."
                : `Sessions remain unavailable. ${formatAgentDatabaseCorruptionRepairHint(params.agentId, params.cause) ?? 'Stop the Gateway, run "openclaw doctor --fix" to inspect and repair this agent database, and restart.'}`,
  };
  refusalCauses.set(refusal, params.cause);
  return refusal;
}

export function readAgentDatabaseCorruption(
  pathname: string,
): AgentDatabaseAdmissionError | undefined {
  const known = agentDatabaseTerminalOpens.peek(pathname);
  return known instanceof AgentDatabaseAdmissionError ? known : undefined;
}

export function isAgentDatabaseCorruptionRefusal(refusal: AgentDatabaseAdmissionRefusal): boolean {
  return admissionRefusalParts(refusal).some((part) => corruptRefusalStates.has(part));
}

const UNOWNED_CORRUPTION = "UnownedAgentDatabaseCorruptionError";

export function isAgentDatabaseCorruptionLatched(pathname: string): boolean {
  const known = agentDatabaseTerminalOpens.peek(pathname);
  return known instanceof AgentDatabaseAdmissionError || known?.name === UNOWNED_CORRUPTION;
}

export function skipUnownedAgentDatabaseCorruption(
  pathname: string,
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const message = `Skipped corrupt database ${pathname}: no single configured agent uses it. Move it out of ${resolveStateDir(env)} or run openclaw doctor to inspect retained data.`;
  if (!agentDatabaseTerminalOpens.peek(pathname)) {
    agentDatabaseTerminalOpens.record(
      pathname,
      Object.assign(new Error(message, { cause: error }), { name: UNOWNED_CORRUPTION }),
    );
  }
  log.warn(message);
}

export function classifyAgentDatabaseFailure(
  agentId: string,
  pathname: string,
  error: unknown,
  options: AdmissionOptions = {},
): unknown {
  const known = readAgentDatabaseCorruption(pathname);
  if (known || error instanceof AgentDatabaseAdmissionError || !isSqliteCorruptionError(error)) {
    return known ?? error;
  }
  const resolved = path.resolve(pathname);
  const refusal = createAgentDatabaseInspectionRefusal({
    agentId: normalizeAgentId(agentId),
    paths: [resolved],
    reason: `database ${resolved} is corrupt: ${formatErrorMessage(error)}`,
    cause: error,
  });
  const refused = new AgentDatabaseAdmissionError(refusal);
  const key = stateKey(options);
  corruptRefusalStates.set(refusal, key);
  const indexKey = `${key}\0${refusal.agentId}`;
  corruptByAgent.set(indexKey, (corruptByAgent.get(indexKey) ?? new Set()).add(refused));
  agentDatabaseTerminalOpens.record(resolved, refused);
  log.error(`Agent ${refusal.agentId} ${refusal.reason}. ${refusal.repairHint}`);
  return refused;
}

function currentAdmissionRefusal(
  key: string,
  agentId: string,
): AgentDatabaseAdmissionRefusal | undefined {
  let refusal = refusalsByState.get(key)?.refusals.get(agentId);
  const indexed = corruptByAgent.get(`${key}\0${agentId}`);
  for (const known of indexed ?? []) {
    const corrupt = known.refusal;
    if (agentDatabaseTerminalOpens.peek(corrupt.paths[0]!) !== known) {
      indexed!.delete(known);
    } else if (!(refusal && admissionRefusalParts(refusal).includes(corrupt))) {
      refusal = refusal
        ? mergeAdmissionRefusals([...admissionRefusalParts(refusal), corrupt])
        : corrupt;
    }
  }
  return refusal;
}

function stateKey(options: AdmissionOptions): string {
  return resolveOpenClawStateSqlitePath(options.env ?? process.env);
}

function sameKnownState(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  const leftIdentity = openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(left);
  const rightIdentity = openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(right);
  return Boolean(leftIdentity && rightIdentity && leftIdentity.key === rightIdentity.key);
}

export function createAgentDatabaseDeletionRefusal(
  refusal: AgentDatabaseAdmissionRefusal,
): AgentDatabaseAdmissionRefusal {
  return {
    agentId: refusal.agentId,
    paths: refusal.paths,
    code: "agent-deletion",
    reason: `Agent ${refusal.agentId} was deleted during startup inspection`,
    repairHint:
      "Deletion has closed this agent's admission. If cleanup remains pending, resolve its reported failure and retry agents.delete. Database repair is not required.",
  };
}

export function createAgentDatabaseHeldRefusal(
  agentId: string,
  paths: string[],
): AgentDatabaseAdmissionRefusal {
  return {
    agentId,
    paths,
    code: "agent-database-held",
    reason: `Agent ${agentId} database is held for explicit restoration.`,
    repairHint:
      "Run openclaw doctor --fix for restoration guidance, then restore the preserved store with agents add. Held databases are not live agents.",
  };
}

export function releaseAgentDatabaseHeldAdmission(
  paths: readonly string[],
  options: AdmissionOptions = {},
): void {
  const owner = refusalsByState.get(stateKey(options));
  if (!owner) {
    return;
  }
  for (const [id, refusal] of owner.refusals) {
    let changed = false;
    const remaining = admissionRefusalParts(refusal).flatMap((part) => {
      if (part.code !== "agent-database-held") {
        return [part];
      }
      const kept = part.paths.filter(
        (pathname) =>
          !paths.some((released) => isSameOpenClawAgentDatabasePath(pathname, released)),
      );
      if (kept.length === part.paths.length) {
        return [part];
      }
      changed = true;
      return kept.length ? [{ ...part, paths: kept }] : [];
    });
    if (!changed) {
      continue;
    }
    const merged = mergeAdmissionRefusals(remaining);
    if (merged) {
      owner.refusals.set(id, merged);
    } else {
      owner.refusals.delete(id);
    }
    sessionChanges.emit({ all: true, scope: { agentId: id, topology: true } });
  }
}

export function captureAgentDatabasePreparationDeletionForIdentity(
  agentId: string,
  { identityKey, databasePath }: { identityKey: string; databasePath: string },
): () => void {
  const id = normalizeAgentId(agentId);
  const captured = [...refusalsByState].flatMap(([key, owner]) => {
    const known = openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(key);
    const refusal = owner.refusals.get(id);
    return (key === databasePath || known?.key === identityKey) &&
      refusal?.code === "agent-database-inspection-pending"
      ? [{ key, owner, refusal }]
      : [];
  });
  return () => {
    if (
      openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(databasePath)?.key !==
      identityKey
    ) {
      return;
    }
    for (const { key, owner, refusal } of captured) {
      if (
        refusalsByState.get(key) !== owner ||
        owner.refusals.get(id) !== refusal ||
        !sameKnownState(key, databasePath)
      ) {
        continue;
      }
      const refusals = new Map(owner.refusals);
      refusals.set(id, createAgentDatabaseDeletionRefusal(refusal));
      owner.refusals = refusals;
    }
  };
}

export function captureAgentDatabasePreparationJournal(
  agentId: string,
  options: AdmissionOptions = {},
): ((present: unknown) => void) | undefined {
  const scope = preparation.getStore();
  if (
    !scope ||
    scope.refusal.agentId !== normalizeAgentId(agentId) ||
    !sameKnownState(scope.key, stateKey(options))
  ) {
    return undefined;
  }
  const assertCurrent = () => {
    if (!scope.active) {
      throw new Error(`Agent database preparation has ended: ${agentId}`);
    }
    scope.assertCurrent();
  };
  assertCurrent();
  return (present) => {
    assertCurrent();
    if (present !== false) {
      throw new AgentDatabaseAdmissionError(createAgentDatabaseDeletionRefusal(scope.refusal));
    }
  };
}

export function inspectAgentDatabaseAdmission(params: {
  agentId: string;
  path: string;
  metadata: { role: string | null; agentId: string | null } | null;
}): AgentDatabaseAdmissionRefusal | undefined {
  const agentId = normalizeAgentId(params.agentId);
  const owner = params.metadata;
  if (owner?.role !== "agent" || !owner.agentId || owner.agentId === agentId) {
    return undefined;
  }
  return {
    agentId,
    paths: [params.path],
    embeddedOwnerId: owner.agentId,
    code: "agent-database-ownership-mismatch",
    reason: `Refused agent ${agentId}: database ${params.path} belongs to agent ${owner.agentId}; requested agent ${agentId}.`,
    repairHint: formatAgentDatabaseOwnershipRepairHint(params.path),
  };
}

export function failsAgentDatabaseReadiness(
  config: OpenClawConfig,
  refusal: AgentDatabaseAdmissionRefusal,
): boolean {
  return (
    refusal.code === "agent-deletion" ||
    (!canIsolateAgentDatabase(config, refusal.agentId) &&
      (!isAgentDatabaseCorruptionRefusal(refusal) ||
        listGatewayOwnedAgentIds(config).includes(refusal.agentId)))
  );
}

export function canIsolateAgentDatabase(config: OpenClawConfig, agentId: string): boolean {
  return (
    listAgentIds(config).includes(agentId) &&
    !isReservedSystemAgentId(agentId) &&
    agentId !== tryResolveAmbientOwnerAgentId(config) &&
    agentId !== tryResolveLegacyCompatibilityAgentId(config)
  );
}

function admissionRefusalParts(
  refusal: AgentDatabaseAdmissionRefusal,
): AgentDatabaseAdmissionRefusal[] {
  const cause = refusalCauses.get(refusal);
  return cause instanceof AggregateError &&
    cause.errors.length > 0 &&
    cause.errors.every(
      (error) =>
        error instanceof AgentDatabaseAdmissionError && error.refusal.agentId === refusal.agentId,
    )
    ? cause.errors.flatMap((error: AgentDatabaseAdmissionError) =>
        admissionRefusalParts(error.refusal),
      )
    : [refusal];
}

function mergeAdmissionRefusals(
  parts: readonly AgentDatabaseAdmissionRefusal[],
): AgentDatabaseAdmissionRefusal | undefined {
  if (parts.length < 2) {
    return parts[0];
  }
  const primary =
    parts.find((part) => part.code === "agent-database-ownership-mismatch") ??
    parts.find(
      (part) =>
        part.code !== "agent-database-held" && part.code !== "agent-database-inspection-pending",
    ) ??
    parts.find((part) => part.code === "agent-database-held") ??
    parts[0]!;
  const merged = {
    ...primary,
    paths: [...new Set(parts.flatMap((part) => part.paths))],
    reason: parts.map((part) => part.reason).join("\n"),
    repairHint: parts.map((part) => part.repairHint).join("\n"),
  };
  refusalCauses.set(
    merged,
    new AggregateError(parts.map((part) => new AgentDatabaseAdmissionError(part))),
  );
  return merged;
}

export function recordAgentDatabaseAdmissions(
  refusals: readonly AgentDatabaseAdmissionRefusal[],
  options: AdmissionOptions & { source?: "startup" | "diagnostic" } = {},
): void {
  const key = stateKey(options);
  const source = options.source ?? "diagnostic";
  if (source === "diagnostic" && refusalsByState.get(key)?.source === "startup") {
    return;
  }
  const byAgent = new Map<string, AgentDatabaseAdmissionRefusal>();
  for (const refusal of refusals) {
    const previous = byAgent.get(refusal.agentId);
    if (previous === refusal) {
      continue;
    }
    const merged = previous
      ? mergeAdmissionRefusals([
          ...admissionRefusalParts(previous),
          ...admissionRefusalParts(refusal),
        ])!
      : refusal;
    byAgent.set(refusal.agentId, merged);
  }
  refusalsByState.set(key, { source, refusals: byAgent });
}

export function hasAgentDatabaseAdmissions(
  options: AdmissionOptions & { source?: "startup" | "diagnostic" } = {},
): boolean {
  const admission = refusalsByState.get(stateKey(options));
  return (
    admission !== undefined && (options.source === undefined || admission.source === options.source)
  );
}

export function readAgentDatabaseAdmissionRefusal(
  agentId: string,
  options: AdmissionOptions = {},
): AgentDatabaseAdmissionRefusal | undefined {
  return readAgentDatabaseAdmissionRefusalForState(stateKey(options), agentId);
}

export function bindAgentDatabaseAdmissionRefusalReader(options: AdmissionOptions) {
  const key = stateKey(options);
  return (agentId: string) => readAgentDatabaseAdmissionRefusalForState(key, agentId);
}

function readAgentDatabaseAdmissionRefusalForState(key: string, agentId: string) {
  return readSelectedAgentDatabaseAdmissionRefusal(key, normalizeAgentId(agentId), agentId);
}

export function readAgentDatabaseReadAdmissionRefusal(
  agentId: string,
  options: AdmissionOptions = {},
): AgentDatabaseAdmissionRefusal | undefined {
  return readSelectedAgentDatabaseReadAdmissionRefusal(
    stateKey(options),
    normalizeAgentId(agentId),
    agentId,
  );
}

export function prepareAgentDatabaseReadAdmissions(options: AdmissionOptions = {}) {
  let key: string | undefined;
  const refusals = new Map<string, AgentDatabaseAdmissionRefusal | undefined>();
  return (agentId: string) => {
    const normalized = normalizeAgentId(agentId);
    if (!refusals.has(normalized)) {
      refusals.set(
        normalized,
        readSelectedAgentDatabaseReadAdmissionRefusal(
          (key ??= stateKey(options)),
          normalized,
          agentId,
        ),
      );
    }
    return refusals.get(normalized);
  };
}

function readSelectedAgentDatabaseReadAdmissionRefusal(
  key: string,
  normalizedAgentId: string,
  agentId: string,
): AgentDatabaseAdmissionRefusal | undefined {
  const refusal = readSelectedAgentDatabaseAdmissionRefusal(
    key,
    normalizedAgentId,
    agentId,
    "read",
  );
  const admitted = refusal && readAdmissions.get(refusal);
  if (refusal?.code === "agent-database-inspection-pending" && admitted?.key === key) {
    try {
      admitted.assertCurrent();
      return undefined;
    } catch {}
  }
  return refusal;
}

export function publishPendingAgentDatabaseReadAdmission(
  refusal: AgentDatabaseAdmissionRefusal,
  options: AdmissionOptions & { paths: readonly string[]; assertCurrent: () => void },
): () => void {
  options.assertCurrent();
  const key = stateKey(options);
  if (
    refusal.code !== "agent-database-inspection-pending" ||
    refusalsByState.get(key)?.refusals.get(refusal.agentId) !== refusal
  ) {
    throw new Error(`Agent database admission changed before read preparation: ${refusal.agentId}`);
  }
  const admission = { key, paths: options.paths, assertCurrent: options.assertCurrent };
  readAdmissions.set(refusal, admission);
  runWithAgentDatabaseReadAdmissionTurn = runWithInspectionReadAdmissionTurn;
  isAgentDatabaseStartupReadReady = inspectAgentDatabaseStartupReadReady;
  return () => {
    if (readAdmissions.get(refusal) === admission) {
      readAdmissions.delete(refusal);
      if (readAdmissions.size === 0) {
        runWithAgentDatabaseReadAdmissionTurn = runWithSqliteDatabaseAdmissionTurn;
        isAgentDatabaseStartupReadReady = noStartupReadAdmission;
      }
      if (refusalsByState.get(key)?.refusals.has(refusal.agentId)) {
        sessionChanges.invalidate({
          all: true,
          scope: { agentId: refusal.agentId, topology: true },
        });
      }
    }
  };
}

const noStartupReadAdmission = () => false;
export let isAgentDatabaseStartupReadReady: typeof inspectAgentDatabaseStartupReadReady =
  noStartupReadAdmission;

function inspectAgentDatabaseStartupReadReady(
  pathname: string,
  options: AdmissionOptions = {},
): boolean {
  for (const refusal of refusalsByState.get(stateKey(options))?.refusals.values() ?? []) {
    if (
      readAdmissions.get(refusal)?.paths.includes(pathname) &&
      !readAgentDatabaseReadAdmissionRefusal(refusal.agentId, options)
    ) {
      return true;
    }
  }
  return false;
}

export let runWithAgentDatabaseReadAdmissionTurn: typeof runWithInspectionReadAdmissionTurn =
  runWithSqliteDatabaseAdmissionTurn;

function runWithInspectionReadAdmissionTurn<T>(
  paths: readonly string[],
  operation: () => Promise<T>,
  families: readonly string[] = [],
  signal?: AbortSignal,
  options: AdmissionOptions &
    import("../infra/sqlite-database-admission-turn.js").PreparedSqliteReadAdmission = {},
): Promise<T> {
  const pendingPaths = refusalsByState.get(stateKey(options))?.refusals.size
    ? paths.filter((pathname) => !isAgentDatabaseStartupReadReady(pathname, options))
    : paths;
  return runWithSqliteDatabaseAdmissionTurn(pendingPaths, operation, families, signal, options);
}

export function assertAgentDatabaseReadAdmitted(
  agentId: string,
  options: AdmissionOptions = {},
): void {
  const refusal = readAgentDatabaseReadAdmissionRefusal(agentId, options);
  if (refusal) {
    throw new AgentDatabaseAdmissionError(refusal);
  }
}

function readSelectedAgentDatabaseAdmissionRefusal(
  key: string,
  agentId: string,
  requestedAgentId: string,
  access: "read" | "write" = "write",
): AgentDatabaseAdmissionRefusal | undefined {
  const refusal = currentAdmissionRefusal(key, agentId);
  if (
    refusal?.code === "agent-database-held" &&
    admissionRefusalParts(refusal).every((part) => part.code === "agent-database-held") &&
    resolveAgentCreationClaimAgentId(agentId, key) === agentId
  ) {
    return undefined;
  }
  const scope = preparation.getStore();
  if (scope && scope.key === key && scope.refusal.agentId === agentId) {
    if (scope.access === "read" && (access === "write" || !scope.active)) {
      return refusal;
    }
    if (!scope.active) {
      throw new Error(`Agent database preparation has ended: ${requestedAgentId}`);
    }
    scope.assertCurrent();
    if (scope.refusal === refusal) {
      return undefined;
    }
  }
  return refusal;
}

export async function preparePendingAgentDatabase(
  refusal: AgentDatabaseAdmissionRefusal,
  options: AdmissionOptions & { assertCurrent: () => void; signal?: AbortSignal },
  run: () => Promise<void>,
): Promise<void> {
  await withPendingAgentDatabasePreparation(refusal, options, "write", run);
  sessionChanges.emit({ all: true, scope: { agentId: refusal.agentId, topology: true } });
}

export async function preparePendingAgentDatabaseRead(
  refusal: AgentDatabaseAdmissionRefusal,
  options: AdmissionOptions & { assertCurrent: () => void },
  run: () => Promise<void>,
): Promise<void> {
  await withPendingAgentDatabasePreparation(refusal, options, "read", run);
}

async function withPendingAgentDatabasePreparation(
  refusal: AgentDatabaseAdmissionRefusal,
  options: AdmissionOptions & { assertCurrent: () => void; signal?: AbortSignal },
  access: "read" | "write",
  run: () => Promise<void>,
): Promise<void> {
  const key = stateKey(options);
  const assertCurrent = () => {
    options.assertCurrent();
    if (
      refusal.code !== "agent-database-inspection-pending" ||
      refusalsByState.get(key)?.refusals.get(refusal.agentId) !== refusal
    ) {
      throw new Error(`Agent database admission changed during preparation: ${refusal.agentId}`);
    }
  };
  assertCurrent();
  const scope = {
    key,
    refusal,
    assertCurrent,
    access,
    active: true,
    signal: options.signal,
    workers: new AsyncDisposableStack(),
  };
  try {
    await preparation.run(scope, async () => {
      await using _ = scope.workers;
      await run();
    });
    scope.assertCurrent();
    if (access === "write") {
      const current = refusalsByState.get(key)!;
      const refusals = new Map(current.refusals);
      refusals.delete(refusal.agentId);
      current.refusals = refusals;
    }
  } finally {
    scope.active = false;
  }
}

export function failPendingAgentDatabase(
  refusal: AgentDatabaseAdmissionRefusal,
  cause: unknown,
  options: AdmissionOptions,
): void {
  const key = stateKey(options);
  const current = refusalsByState.get(key);
  if (current?.refusals.get(refusal.agentId) !== refusal) {
    return;
  }
  const refusals = new Map(current.refusals);
  refusals.set(
    refusal.agentId,
    cause instanceof AgentDatabaseAdmissionError &&
      cause.refusal.agentId === refusal.agentId &&
      cause.refusal.code !== "agent-database-inspection-pending"
      ? cause.refusal
      : createAgentDatabaseInspectionRefusal({
          ...refusal,
          reason: formatErrorMessage(cause),
          cause,
        }),
  );
  current.refusals = refusals;
  runOutsideAgentDatabasePreparation(() =>
    sessionChanges.emit({ all: true, scope: { agentId: refusal.agentId, topology: true } }),
  );
}

export function listAgentDatabaseAdmissionRefusals(
  options: AdmissionOptions = {},
): AgentDatabaseAdmissionRefusal[] {
  const key = stateKey(options);
  const agentIds = new Set(refusalsByState.get(key)?.refusals.keys());
  for (const indexKey of corruptByAgent.keys()) {
    if (indexKey.startsWith(`${key}\0`)) {
      agentIds.add(indexKey.slice(key.length + 1));
    }
  }
  return [...agentIds].flatMap((agentId) => currentAdmissionRefusal(key, agentId) ?? []);
}

export function findRefusalHidingSessions(cfg: OpenClawConfig) {
  const configured = new Set(listAgentIds(cfg));
  return listAgentDatabaseAdmissionRefusals().find(({ agentId, code }) =>
    code === "agent-database-held" ? configured.has(agentId) : code !== "agent-deletion",
  );
}

export function keepForHiddenSession(cfg: OpenClawConfig, kept: string, sessionKey: string) {
  const refused = isIncognitoSessionKey(sessionKey) ? undefined : findRefusalHidingSessions(cfg);
  if (refused && !reportedKept.has(`${kept}:${refused.agentId}`)) {
    reportedKept.add(`${kept}:${refused.agentId}`);
    log.warn(
      `Kept ${kept} whose chats were not found: the database of agent ${refused.agentId} is unavailable (${refused.reason}). Run openclaw doctor.`,
    );
  }
  return refused !== undefined;
}

export class AgentDatabaseAdmissionError extends Error {
  constructor(readonly refusal: AgentDatabaseAdmissionRefusal) {
    super(
      `Agent ${refusal.agentId} (${refusal.paths.join(", ")}): ${refusal.reason}\n${refusal.repairHint}`,
      { cause: refusalCauses.get(refusal) },
    );
    this.name = "AgentDatabaseAdmissionError";
  }
}

export function isAgentDatabaseOwnershipMismatchError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(
    (candidate) =>
      candidate instanceof AgentDatabaseAdmissionError &&
      candidate.refusal.code === "agent-database-ownership-mismatch",
  );
}

export function isAgentDatabaseInspectionPendingError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(
    (candidate) =>
      candidate instanceof AgentDatabaseAdmissionError &&
      candidate.refusal.code === "agent-database-inspection-pending",
  );
}

export function assertAgentDatabaseAdmitted(agentId: string, options: AdmissionOptions = {}): void {
  const refusal = readAgentDatabaseAdmissionRefusal(agentId, options);
  if (refusal) {
    throw new AgentDatabaseAdmissionError(refusal);
  }
}

export function captureAgentDatabaseAdmission(
  agentId: string,
  options: AdmissionOptions & { access?: "read" | "write" } = {},
): () => void {
  const key = stateKey(options);
  const normalizedAgentId = normalizeAgentId(agentId);
  const readOnly = options.access === "read";
  return () => {
    const refusal = readOnly
      ? readSelectedAgentDatabaseReadAdmissionRefusal(key, normalizedAgentId, agentId)
      : readSelectedAgentDatabaseAdmissionRefusal(key, normalizedAgentId, agentId);
    if (refusal) {
      throw new AgentDatabaseAdmissionError(refusal);
    }
  };
}

export async function evaluateAgentDatabaseAdmissions(
  config: OpenClawConfig,
  options: AdmissionOptions = {},
): Promise<AgentDatabaseAdmissionRefusal[]> {
  const { preflightOpenClawDatabaseSchemas } = await import("./openclaw-database-preflight.js");
  const { resolveConfiguredAgentDatabaseCandidates } =
    await import("../config/sessions/targets.js");
  const env = options.env ?? process.env;
  const result = await preflightOpenClawDatabaseSchemas(
    {
      env,
      configuredAgentDatabaseTargets: [],
      ...resolveConfiguredAgentDatabaseCandidates(config, { env }),
      agentAdmissionConfig: config,
      skipCorruptAgentStores: true,
    },
    "runtime",
  );
  return result.agentRefusals ?? [];
}
