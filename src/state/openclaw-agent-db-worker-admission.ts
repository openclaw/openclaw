import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { getSqliteDatabaseAdmissionIdentityForPath } from "../infra/sqlite-database-admission.js";
import {
  readDatabasePathIdentity,
  resolveDatabasePathKeyAsync,
} from "../infra/sqlite-worker-identity.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  assertAgentCreationClaimAliases,
  assertAgentCreationClaimCurrent,
  captureAgentCreationClaim,
} from "./agent-creation-claim.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "./openclaw-agent-db-resources.js";
import {
  captureOpenClawAgentDatabaseAliasPublication,
  getOpenClawAgentDatabaseValidationForTransfer,
} from "./openclaw-agent-db-validation-cache.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import type {
  AgentDatabaseRequestExecutionSource,
  OpenClawAgentDatabaseAdmissionExecution,
} from "./openclaw-agent-execution-admission-contract.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";

export async function withWorkerAdmission<T>(
  options: OpenClawAgentDatabaseOptions,
  assertCurrent: (() => void) | undefined,
  signal: AbortSignal | undefined,
  run: (preparation: "native" | "worker") => Promise<T>,
  borrowedExecution?: OpenClawAgentDatabaseAdmissionExecution,
  onRegistryChange?: AgentDatabaseRequestExecutionSource["onRegistryChange"],
): Promise<T> {
  const pathname = resolveOpenClawAgentSqlitePath(options);
  assertAgentCreationClaimCurrent(options);
  assertAgentCreationClaimAliases(options);
  const creationClaim = captureAgentCreationClaim(options);
  const agentId = normalizeAgentId(options.agentId);
  const completion = createDeferredCore();
  let revoked = false;
  let releaseExecution: (() => Promise<void>) | undefined;
  const assertAdmission = () => {
    if (revoked) {
      throw new Error("Agent database admission closed during worker preparation");
    }
    assertCurrent?.();
    borrowedExecution?.assertCurrent();
    creationClaim?.assertCurrent();
    signal?.throwIfAborted();
  };
  const resource = {
    agentId,
    path: pathname,
    revoke: () => {
      revoked = true;
    },
    close: () => completion.promise,
  };
  const unregister = registerOpenClawAgentDatabaseAsyncResource(resource, options);
  try {
    const admittedIdentity = borrowedExecution
      ? getSqliteDatabaseAdmissionIdentityForPath(pathname)
      : undefined;
    const identity = admittedIdentity
      ? { ...admittedIdentity, canonicalPath: await resolveDatabasePathKeyAsync(pathname) }
      : await readDatabasePathIdentity(pathname);
    if (borrowedExecution) {
      borrowedExecution.assertCurrent();
      if (borrowedExecution.agentId !== agentId || borrowedExecution.path !== pathname) {
        throw new Error("Agent worker admission differs from its captured execution");
      }
    }
    assertAdmission();
    let publishAlias =
      identity.canonicalPath !== pathname
        ? captureOpenClawAgentDatabaseAliasPublication({
            agentId,
            path: pathname,
            canonicalPath: identity.canonicalPath,
          })
        : undefined;
    const owner = await import("./openclaw-agent-execution.js");
    assertAdmission();
    if (!owner.supportsOpenClawAgentDatabaseExecution(options)) {
      return await run("native");
    }
    let execution: OpenClawAgentDatabaseAdmissionExecution;
    if (borrowedExecution) {
      execution = borrowedExecution;
    } else {
      const captured = await owner.captureOpenClawAgentDatabaseExecutionAsync(
        options,
        identity.key.startsWith("file:")
          ? {
              expectedIdentity: {
                kind: "file",
                physicalIdentity: identity.key.slice("file:".length),
                nativeLocation: identity.canonicalPath,
                birthtime: identity.birthtime,
              },
            }
          : {},
      );
      execution = captured;
      releaseExecution = () => captured.release();
    }
    const source: Parameters<typeof execution.prepare>[0] = {
      assertCurrent: assertAdmission,
      onRegistryChange,
      createAdmission: (binding) => () => ({
        nativeLocations: binding.nativeLocations,
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          binding.authorize(request);
          assertAdmission();
          if (
            publishAlias &&
            request.stage === "prepare" &&
            isRecord(request.facts) &&
            request.facts.kind === "agent-validation-start"
          ) {
            publishAlias = captureOpenClawAgentDatabaseAliasPublication({
              agentId,
              path: pathname,
              canonicalPath: identity.canonicalPath,
            });
          }
          if (!grant()) {
            throw new Error("Agent database preparation lost its admission");
          }
        }, binding.attachment),
      }),
    };
    const alias = await runOpenClawAgentWorkerWrite(
      { admissionScope: { resource: "preparation" }, ...options },
      async () => {
        await execution.prepare(source, signal);
        return publishAlias ? execution.captureGenerationClaim().identity : undefined;
      },
      undefined,
      getDatabaseEngineInput("agent") ? signal : undefined,
    );
    assertAdmission();
    if (alias !== undefined) {
      publishAlias?.(
        alias,
        getOpenClawAgentDatabaseValidationForTransfer({
          agentId,
          path: identity.canonicalPath,
          canonicalPath: identity.canonicalPath,
        }),
      );
    }
    return await run("worker");
  } finally {
    try {
      await releaseExecution?.();
    } finally {
      unregister();
      completion.resolve();
    }
  }
}
