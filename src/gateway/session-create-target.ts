import { isDeepStrictEqual } from "node:util";
import type { Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ErrorShape } from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { withSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
import {
  readSessionEntriesFromStoreInWorker,
  withSessionEntriesFromStoresInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import { sessionEntryCommitGuardOptions } from "../config/sessions/session-source-authority.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import {
  beginSessionEffect,
  isSessionControllerWorkActive,
} from "../sessions/session-controller.lifecycle.js";
import { authorizeGatewaySessionCreation } from "./operator-role-policy.js";
import { buildDashboardSessionKey, resolveSessionCreateTargetKey } from "./session-create-key.js";
import type {
  CreatedGatewaySession,
  CreateGatewaySessionParams,
  CreateGatewaySessionResult,
} from "./session-create-service.types.js";
import { authorizeSessionSourceCreation } from "./session-create-source-access.js";
import { resolvePluginSessionOwnershipError } from "./session-plugin-ownership.js";
import { resolveSessionCreateAgentId } from "./session-request-agent.js";
import { invalidSessionRequest, unavailableSessionRequest } from "./session-request-error.js";
import { captureSessionMutationRouting } from "./session-sharing-preparation.js";
import { findCanonicalStoreMatch } from "./session-utils-store-selection.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import { loadIncognitoGatewaySessionEntryReadOnly } from "./session-utils-store.js";
import type { GatewaySessionStoreTarget } from "./session-utils-store.types.js";

/** Select and retain the agent's admission through creation, finalization, and rollback. */
export async function withSessionCreateAdmission(
  params: CreateGatewaySessionParams,
  create: (
    params: CreateGatewaySessionParams,
    agentId: string,
    generatedKey?: string,
  ) => Promise<CreateGatewaySessionResult>,
): Promise<CreateGatewaySessionResult> {
  const selectedAgent = resolveSessionCreateAgentId(params.cfg, {
    key: normalizeOptionalString(params.key),
    agentId: params.agentId,
    parentSessionKey: normalizeOptionalString(params.parentSessionKey),
  });
  if (!selectedAgent.ok) {
    return selectedAgent;
  }
  const interrupted = new AbortController();
  const assertCurrent = () => {
    interrupted.signal.throwIfAborted();
    params.commitGuard?.();
  };
  const admission = await beginSessionEffect({
    producer: "session-create",
    agentId: selectedAgent.agentId,
    scope: `agent:${selectedAgent.agentId}`,
    identities: [params.key ?? selectedAgent.agentId],
    assertAllowed: assertCurrent,
    onInterrupt: (reason) => interrupted.abort(reason),
  });
  try {
    return await admission.run(() =>
      createAdmittedGatewaySession(
        { ...params, commitGuard: assertCurrent },
        selectedAgent.agentId,
        create,
      ),
    );
  } finally {
    admission.release();
  }
}

async function createAdmittedGatewaySession(
  params: CreateGatewaySessionParams,
  agentId: string,
  create: (
    params: CreateGatewaySessionParams,
    agentId: string,
    generatedKey?: string,
  ) => Promise<CreateGatewaySessionResult>,
): Promise<CreateGatewaySessionResult> {
  const incognito = params.incognito === true || isIncognitoSessionKey(params.parentSessionKey);
  const generatedKey =
    !params.key?.trim() && incognito
      ? buildDashboardSessionKey(agentId, { incognito: true })
      : undefined;
  const sessionKey =
    generatedKey ??
    resolveSessionCreateTargetKey({
      cfg: params.cfg,
      agentId,
      requestedKey: normalizeOptionalString(params.key),
    });
  const assertCurrent = () => params.commitGuard?.();
  const created = await withSessionActorStorage(
    { sessionKey, agentId },
    {
      create: true,
      lifetime: { assertCurrent, assertReadable: assertCurrent },
      authority: { assertCurrent, authorize() {} },
    },
    async (memory) => {
      try {
        return await create(params, agentId, generatedKey);
      } finally {
        const captured = captureSessionActorStorageOwner({ sessionActor: memory });
        // Failed creation may outlive its caller's authority; only empty state is discarded.
        const entry = captured?.owner?.readSession(memory.actor.target.sessionKey, {
          assertCurrent() {},
          authorize() {},
        })?.entry;
        if (!entry) {
          captured?.owner?.closeSession(memory.actor.target.sessionKey);
        }
      }
    },
  );
  return created ?? create(params, agentId, generatedKey);
}

export async function validateSessionCreateIncognitoTarget(
  params: CreateGatewaySessionParams,
  agentId: string,
  explicitTargetKey: string | undefined,
  commitGuard: CreateGatewaySessionParams["commitGuard"],
): Promise<Result<void, ErrorShape>> {
  const explicitTargetParts = parseAgentSessionKey(explicitTargetKey);
  const explicitIncognito = isIncognitoSessionKey(explicitTargetKey);
  const explicitDashboardIncognito =
    explicitIncognito &&
    explicitTargetParts?.agentId === agentId &&
    explicitTargetParts.rest.startsWith("dashboard:");
  if (explicitIncognito && params.incognito !== true) {
    return invalidSessionRequest("incognito-shaped session keys require incognito: true");
  }
  if (params.incognito === true && explicitTargetKey) {
    if (!explicitDashboardIncognito) {
      return invalidSessionRequest("incognito sessions are web-only");
    }
    const durableStorePath = resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
    // A legacy durable collision contains user data and must still block creation.
    const durableEntry = await withSessionEntriesFromStoresInWorker(
      [
        {
          agentId,
          storePath: durableStorePath,
          sessionKeys: [explicitTargetKey],
          projection: "list",
        },
      ],
      ([read]) => read!.result.entries[0]?.entry,
    );
    commitGuard?.();
    if (
      durableEntry ||
      (
        await loadGatewaySessionEntryReadOnlyInWorker({
          cfg: params.cfg,
          key: explicitTargetKey,
          agentId,
          assertActive: commitGuard,
        })
      ).entry
    ) {
      return invalidSessionRequest("incognito is immutable and requires a new session key");
    }
  }
  return { ok: true, value: undefined };
}

export async function readRequestedSessionCreateTarget(
  params: CreateGatewaySessionParams,
  agentId: string,
  key: string | undefined,
) {
  return key
    ? await loadGatewaySessionEntryReadOnlyInWorker({ cfg: params.cfg, key, agentId })
    : undefined;
}

// The caller holds target lifecycle custody from this reread through commit and rollback.
export async function readSessionCreateTarget(
  params: CreateGatewaySessionParams,
  target: GatewaySessionStoreTarget,
  expectedSessionId: string | undefined,
  lifecycleIdentities: readonly string[],
  operatorAuthority?: AdmittedRunOperatorAuthority,
): Promise<Result<InternalSessionEntry | undefined, ErrorShape>> {
  const assertRoutingCurrent = captureSessionMutationRouting(params.cfg, undefined, [
    { agentId: target.agentId, sessionKey: target.canonicalKey },
  ]);
  const assertCurrent = () => {
    params.commitGuard?.();
    assertRoutingCurrent(params.getCurrentConfig?.() ?? params.cfg);
  };
  const validate = (
    currentTargetEntry: InternalSessionEntry | undefined,
  ): Result<InternalSessionEntry | undefined, ErrorShape> => {
    assertCurrent();
    // Lifecycle custody keeps this owner stable through naming and filesystem preparation.
    const existingOwnershipError = resolvePluginSessionOwnershipError({
      action: "adopt",
      entry: currentTargetEntry,
      key: target.canonicalKey,
      pluginOwnerId: params.authorizedPluginId,
    });
    if (existingOwnershipError) {
      return { ok: false, error: existingOwnershipError };
    }
    if (currentTargetEntry) {
      const requestedCwd = normalizeOptionalString(params.spawnedCwd);
      const requestedRoot = normalizeOptionalString(
        params.sessionRoot ?? params.defaultSessionRoot,
      );
      const requestedNode = normalizeOptionalString(params.execNode);
      const requestedExecCwd = normalizeOptionalString(params.execCwd);
      const changesFilesystemBinding =
        params.prepareLifecycle !== undefined ||
        (requestedCwd !== undefined && requestedCwd !== currentTargetEntry.spawnedCwd) ||
        (requestedRoot !== undefined && requestedRoot !== currentTargetEntry.sessionRoot) ||
        (requestedNode !== undefined &&
          (currentTargetEntry.execHost !== "node" ||
            requestedNode !== currentTargetEntry.execNode ||
            (requestedExecCwd !== undefined && requestedExecCwd !== currentTargetEntry.execCwd)));
      if (changesFilesystemBinding) {
        // The fence queues new work; it cannot move a checkout underneath an admitted turn.
        // Preparation can allocate before returning, so reject before invoking it.
        if (currentTargetEntry.sessionId !== expectedSessionId) {
          return unavailableSessionRequest(
            `Session ${target.canonicalKey} changed before workspace preparation; retry.`,
          );
        }
        if (isSessionControllerWorkActive(target.storePath, lifecycleIdentities, target.agentId)) {
          return unavailableSessionRequest(
            `Session ${target.canonicalKey} is still active; retry workspace preparation after its work finishes.`,
          );
        }
      }
    }
    if (!currentTargetEntry) {
      const sourceError = authorizeSessionSourceCreation(params, target.canonicalKey);
      if (sourceError) {
        return { ok: false, error: sourceError };
      }
      const creationError = authorizeGatewaySessionCreation({
        cfg: params.cfg,
        agentId: target.agentId,
        ...(operatorAuthority
          ? { authority: operatorAuthority }
          : params.operatorRoleActor
            ? { actor: params.operatorRoleActor }
            : { profileId: params.requestingOperatorProfileId }),
      });
      if (creationError) {
        return { ok: false, error: creationError };
      }
    }
    return { ok: true, value: currentTargetEntry };
  };
  assertCurrent();
  if (isIncognitoSessionKey(target.canonicalKey)) {
    return validate(
      loadIncognitoGatewaySessionEntryReadOnly(
        target.canonicalKey,
        { agentId: target.agentId },
        params.cfg,
      ).entry,
    );
  }
  const read = await readSessionEntriesFromStoreInWorker({
    agentId: target.agentId,
    storePath: target.storePath,
    sessionKeys: target.storeKeys,
    projection: "exact",
  });
  const store = Object.fromEntries(
    read.entries.map(({ sessionKey, entry }) => [sessionKey, entry]),
  );
  return validate(findCanonicalStoreMatch(store, target.storeKeys)?.entry);
}

export async function finalizeSessionCreateTarget(
  target: Pick<CreatedGatewaySession, "key" | "storePath">,
  expectedEntry: InternalSessionEntry,
  commitGuard: CreateGatewaySessionParams["commitGuard"],
  templateSetup?: InternalSessionEntry["templateSetup"],
): Promise<InternalSessionEntry> {
  const finalized = await patchSessionEntryCore(
    { sessionKey: target.key, storePath: target.storePath },
    (current) => {
      if (!isDeepStrictEqual(current, expectedEntry)) {
        throw new Error(`created session ${target.key} changed before finalization`);
      }
      return {
        initializationPending: undefined,
        templateInitialization: undefined,
        ...(templateSetup ? { templateSetup } : {}),
      };
    },
    {
      preserveActivity: true,
      requireWriteSuccess: true,
      ...sessionEntryCommitGuardOptions(commitGuard),
    },
  );
  if (!finalized) {
    throw new Error(`created session ${target.key} disappeared before finalization`);
  }
  return finalized;
}

/** Persist a verified continuation without releasing this exact pending incarnation. */
export async function checkpointSessionCreateTarget(
  target: Pick<CreatedGatewaySession, "key" | "storePath">,
  expectedEntry: InternalSessionEntry,
  initialization: NonNullable<InternalSessionEntry["templateInitialization"]>,
  commitGuard: CreateGatewaySessionParams["commitGuard"],
): Promise<InternalSessionEntry> {
  const updated = await patchSessionEntryCore(
    { sessionKey: target.key, storePath: target.storePath },
    (current) => {
      if (!current?.initializationPending || !isDeepStrictEqual(current, expectedEntry)) {
        throw new Error("The pending Template session changed before its configured checkpoint");
      }
      return { templateInitialization: structuredClone(initialization) };
    },
    {
      preserveActivity: true,
      requireWriteSuccess: true,
      ...sessionEntryCommitGuardOptions(commitGuard),
    },
  );
  if (!updated) {
    throw new Error("The pending Template session changed before its configured checkpoint");
  }
  return updated;
}
