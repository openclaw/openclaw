import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isSqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import {
  readDatabasePathIdentity,
  readDatabasePathIdentitySync,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { assertAgentSessionWriteAdmission } from "../sessions/session-agent-work-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import * as creationClaims from "./agent-creation-claim.js";
import {
  captureAgentDatabaseAdmission,
  isAgentDatabaseStartupReadReady,
} from "./agent-database-admission.js";
import {
  assertAgentDeletionCleanupAliases,
  assertAgentDeletionExecutionCleanupAccess,
  getAgentDeletionDatabaseCleanup,
} from "./agent-deletion-cleanup.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "./openclaw-agent-db-resources.js";
import {
  isSameOpenClawAgentDatabasePath,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseExecutionState,
  OpenClawAgentDatabaseExecution,
} from "./openclaw-agent-execution-contract.js";
import { createAgentDatabaseExecution } from "./openclaw-agent-execution-owner.js";
import {
  assertAgentDatabaseExecutionCreationIdentity,
  assertAgentDatabaseExecutionSharedState,
  toAgentExecutionConstraints,
  type AgentDatabaseExecutionCaptureConstraints,
  supportsOpenClawAgentDatabaseExecution,
} from "./openclaw-agent-execution-scope.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { captureOpenClawStateReadContext } from "./openclaw-state-worker-context.js";

export { supportsOpenClawAgentDatabaseExecution } from "./openclaw-agent-execution-scope.js";

const executionState = resolveGlobalSingleton<AgentDatabaseExecutionState>(
  Symbol.for("openclaw.agentDatabaseExecutionOwners"),
  () => ({ owners: new Map(), idle: new Set() }),
);
const executions = executionState.owners;

export function getPendingOpenClawAgentDatabasePreparation(
  physicalPath: string,
  admission: "read" | "write" = "write",
): Promise<void> | undefined {
  const pending = executions.get(physicalPath)?.getPendingPreparation();
  return pending && admission === "read" && isAgentDatabaseStartupReadReady(physicalPath)
    ? undefined
    : pending;
}

export function readPendingOpenClawAgentDatabaseIdentity(pathname: string) {
  const owner = executions.get(pathname);
  const identity = owner?.getOpeningIdentity();
  return owner && identity ? { agentId: owner.agentId, identity } : undefined;
}

export async function captureAgentDeletionDatabaseExecution(
  options: OpenClawAgentDatabaseOptions,
): Promise<OpenClawAgentDatabaseExecution> {
  const cleanup = getAgentDeletionDatabaseCleanup(options);
  if (cleanup?.worker && cleanup.ownsDatabase) {
    cleanup.assertCurrentHost();
    const pathname = resolveOpenClawAgentSqlitePath(options);
    const previous =
      executions.get(pathname) ??
      executions.get((await readDatabasePathIdentity(pathname)).canonicalPath);
    if (previous) {
      assertAgentDatabaseExecutionSharedState(options, previous.sharedDatabaseKey);
      assertAgentDeletionExecutionCleanupAccess(previous, options);
      await previous.retireForCleanup();
      cleanup.assertCurrentHost();
    }
  }
  return captureOpenClawAgentDatabaseExecutionAsync(options);
}

const AGENT_DATABASE_TARGET_CHANGED_BEFORE_CREATE_ERROR =
  "Agent database target changed before creating open";

export async function prepareOpenClawAgentDatabaseIdentity(
  options: OpenClawAgentDatabaseOptions,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onRegistryChange?: AgentDatabaseRequestExecutionSource["onRegistryChange"],
): Promise<AgentDatabaseExecutionFileIdentity | undefined> {
  const assertPrepared = () => {
    signal?.throwIfAborted();
    assertCurrent();
  };
  assertPrepared();
  let execution: OpenClawAgentDatabaseExecution | undefined;
  try {
    return await runOpenClawAgentWorkerWrite(
      options,
      async () => {
        const pathname = resolveOpenClawAgentSqlitePath(options);
        const prepareOnce = async (allowConcurrentCreateRetry: boolean) => {
          assertPrepared();
          const hadExistingCreationWitness =
            executions.get(pathname)?.creationIdentity !== undefined ||
            creationClaims.captureAgentCreationClaim(options) !== undefined;
          const captured = await captureOpenClawAgentDatabaseExecutionAsync(options, {}, "inherit");
          execution = captured;
          assertPrepared();
          const source = createSessionWorkerExecutionSource(
            assertPrepared,
            `Agent ${options.agentId} database preparation admission expired`,
          );
          try {
            await captured.prepare(
              onRegistryChange ? { ...source, onRegistryChange } : source,
              signal,
            );
          } catch (error) {
            if (
              allowConcurrentCreateRetry &&
              !hadExistingCreationWitness &&
              captured.capturedIdentity.key.startsWith("path:") &&
              error instanceof Error &&
              !isSqliteWorkerError(error, "outcome-unknown") &&
              formatErrorMessage(error).includes(AGENT_DATABASE_TARGET_CHANGED_BEFORE_CREATE_ERROR)
            ) {
              await captured.release();
              execution = undefined;
              return undefined;
            }
            throw error;
          }
          assertPrepared();
          return captured.fileIdentity;
        };
        const prepared = await prepareOnce(true);
        if (prepared !== undefined) {
          return prepared;
        }
        return await prepareOnce(false);
      },
      undefined,
      signal,
    );
  } finally {
    await execution?.release();
  }
}

export async function prepareOpenClawAgentDatabaseExecution(
  options: OpenClawAgentDatabaseOptions,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<void> {
  await prepareOpenClawAgentDatabaseIdentity(options, assertCurrent, signal);
}

export function captureOpenClawAgentDatabaseExecution(
  options: OpenClawAgentDatabaseOptions,
  constraints: AgentDatabaseExecutionCaptureConstraints = {},
  inheritCreationIdentity = false,
): OpenClawAgentDatabaseExecution {
  return captureAgentDatabaseExecution(options, constraints, inheritCreationIdentity);
}

export async function captureOpenClawAgentDatabaseExecutionAsync(
  options: OpenClawAgentDatabaseOptions,
  constraints: AgentDatabaseExecutionCaptureConstraints = {},
  creation?: "inherit" | "observed-absence",
): Promise<OpenClawAgentDatabaseExecution & { readonly capturedIdentity: DatabasePathIdentity }> {
  const capture = (identity: DatabasePathIdentity) => {
    const observed = Object.freeze({ ...identity });
    return Object.assign(
      captureAgentDatabaseExecution(
        options,
        {
          ...constraints,
          ...(!constraints.expectedCreationIdentity &&
          !constraints.expectedIdentity &&
          (observed.key.startsWith("file:") || creation === "observed-absence")
            ? toAgentExecutionConstraints(observed)
            : {}),
        },
        creation === "inherit",
        observed,
      ),
      { capturedIdentity: observed },
    );
  };
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const previous = executions.get(pathname);
  const published = previous?.fileIdentity;
  if (constraints.expectedCreationIdentity?.canonicalPath === pathname) {
    return capture(constraints.expectedCreationIdentity);
  }
  if (published?.nativeLocation === pathname) {
    return capture({
      key: `file:${published.physicalIdentity}`,
      canonicalPath: published.nativeLocation,
      birthtime: published.birthtime,
    });
  }
  assertAgentSessionWriteAdmission(options);
  const statePath = resolveOpenClawStateSqlitePath(options.env);
  const state = captureOpenClawStateReadContext(
    statePath,
    openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(statePath),
  );
  const assertAgentCurrent = captureAgentDatabaseAdmission(options.agentId, { env: options.env });
  const creationClaim = creationClaims.captureAgentCreationClaim(options);
  const cleanup = getAgentDeletionDatabaseCleanup(options);
  const cleanupOwner = cleanup?.ownsDatabase ? cleanup : undefined;
  let releaseRetained: (() => Promise<void>) | undefined;
  let retired = false;
  const unregister = registerOpenClawAgentDatabaseAsyncResource(
    {
      agentId: options.agentId,
      path: pathname,
      revoke: () => {
        retired = true;
      },
      close: async () => {},
    },
    options,
  );
  try {
    releaseRetained = previous?.retain();
    const observed = await readDatabasePathIdentity(pathname);
    state.admission.assertCurrent();
    (cleanupOwner?.assertCurrentHost ?? assertAgentCurrent)();
    creationClaim?.assertCurrent();
    cleanup?.assertCurrentHost();
    if (retired || (previous && executions.get(pathname) !== previous)) {
      throw new Error("Agent database execution owner retired during capture");
    }
    if (
      published &&
      (observed.key !== `file:${published.physicalIdentity}` ||
        (published.birthtime !== undefined && observed.birthtime !== published.birthtime))
    ) {
      throw new Error("Agent database borrower belongs to another physical file");
    }
    return capture(observed);
  } finally {
    unregister();
    await releaseRetained?.();
  }
}

function captureAgentDatabaseExecution(
  options: OpenClawAgentDatabaseOptions,
  constraints: AgentDatabaseExecutionCaptureConstraints,
  inheritCreationIdentity: boolean,
  observed?: DatabasePathIdentity,
): OpenClawAgentDatabaseExecution {
  assertAgentSessionWriteAdmission(options);
  assertAgentDeletionCleanupAliases(options, isSameOpenClawAgentDatabasePath);
  const agentId = normalizeAgentId(options.agentId);
  const pathname = resolveOpenClawAgentSqlitePath(options);
  creationClaims.assertAgentCreationClaimAliases(options);
  if (!supportsOpenClawAgentDatabaseExecution(options)) {
    throw new Error("This agent database scope still requires its existing native owner");
  }
  let existing = executions.get(pathname);
  const expectedCreationIdentity = constraints.expectedCreationIdentity
    ? Object.freeze({ ...constraints.expectedCreationIdentity })
    : undefined;
  if (!existing || expectedCreationIdentity) {
    const identity = observed ?? readDatabasePathIdentitySync(pathname);
    existing ??= executions.get(identity.canonicalPath);
    if (expectedCreationIdentity) {
      assertAgentDatabaseExecutionCreationIdentity(
        pathname,
        expectedCreationIdentity,
        expectedCreationIdentity.key.startsWith("path:") && existing
          ? (existing.creationIdentity ?? identity)
          : identity,
        constraints.expectedIdentity,
      );
    }
    if (!existing) {
      return createAgentDatabaseExecution(
        options,
        {
          agentId,
          pathname,
          identity,
          initialIdentity: constraints.expectedIdentity,
          expectedCreationIdentity:
            expectedCreationIdentity ??
            (inheritCreationIdentity && identity.key.startsWith("path:") ? identity : undefined),
          requestedPath: constraints.requestedPath,
          observedIdentity: observed,
        },
        executionState,
      );
    }
  }
  if (existing.agentId !== agentId) {
    throw new Error(
      `OpenClaw agent database ${pathname} is already open for agent ${existing.agentId}; requested agent ${agentId}.`,
    );
  }
  assertAgentDatabaseExecutionSharedState(options, existing.sharedDatabaseKey);
  assertAgentDeletionExecutionCleanupAccess(existing, options);
  return existing.borrow(
    pathname,
    constraints.expectedIdentity,
    expectedCreationIdentity ??
      (inheritCreationIdentity && !constraints.expectedIdentity
        ? existing.creationIdentity
        : undefined),
    constraints.requestedPath,
    observed,
  );
}
