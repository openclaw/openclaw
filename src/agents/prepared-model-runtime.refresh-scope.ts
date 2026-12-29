import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { getResourceProfile } from "../infra/gateway-resource-profile.js";
import { hasPendingGatewayRestart } from "../infra/restart-pending.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { withAgentRosterFactsBatch } from "./agent-scope-config.js";
import { PreparedModelRuntimeRecoveryError } from "./prepared-model-runtime-admission-errors.js";
import { assertPreparedModelRuntimeAdmissionCanWait } from "./prepared-model-runtime-admission.js";
import { listConfiguredOwnerInputs } from "./prepared-model-runtime.configured.js";
import {
  capturePreparedModelRuntimeRefreshError,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import {
  getPreparedModelRuntimeHostThawEpoch,
  PreparedModelRuntimeClosedError,
  retirePreparedModelRuntimeGeneration,
} from "./prepared-model-runtime.lifecycle.js";
import {
  advancePreparedModelRuntimeOwnerConfig,
  normalizePreparedModelRuntimeInput,
  ownerKey,
  resolveConfiguredOwner,
} from "./prepared-model-runtime.owner.js";
import { releasePreparedPluginPublication } from "./prepared-model-runtime.plugin-lifetime.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeRefreshOptions,
  PreparedModelRuntimeReplacement,
} from "./prepared-model-runtime.types.js";

const CATALOG_RECOVERY_DEMAND_COOLDOWN_MS = 5_000;
const log = createSubsystemLogger("agents/prepared-model-runtime");

export function shouldDeferPreparedModelCatalogInventory(
  owner: PreparedModelRuntimeOwner,
): boolean {
  return (
    !owner.catalogInventory &&
    !owner.catalogAttempt &&
    (getResourceProfile() === "lean" || owner.input.config.gateway?.controlUi?.enabled === false)
  );
}

export function refreshCommittedProviderCatalogs(
  owners: Iterable<PreparedModelRuntimeOwner>,
): void {
  for (const owner of owners) {
    if (owner.provenance !== "configured" || owner.pending || owner.needsRefresh) {
      continue;
    }
    if (shouldDeferPreparedModelCatalogInventory(owner)) {
      continue;
    }
    owner.catalogRecovery = undefined;
    void owner.snapshot?.loadFullModelCatalog?.({ changedOnly: true }).catch((error: unknown) => {
      if (
        !(error instanceof PreparedModelRuntimePublicationSupersededError) &&
        !(error instanceof PreparedModelRuntimeClosedError)
      ) {
        log.warn(`provider catalog refresh failed: ${formatErrorMessage(error)}`);
      }
    });
  }
}

export function collectConfiguredRefreshOwners(
  owners: Iterable<PreparedModelRuntimeOwner>,
  agentIds: ReadonlySet<string> | undefined,
): Map<string, PreparedModelRuntimeOwner> {
  const configured = new Map<string, PreparedModelRuntimeOwner>();
  for (const owner of owners) {
    if (
      owner.provenance === "configured" &&
      isPreparedModelRuntimeOwnerInRefreshScope(owner, agentIds)
    ) {
      configured.set(ownerKey({ ...owner.input, runtimePluginSelections: undefined }), owner);
    }
  }
  return configured;
}

export function isPreparedModelRuntimeOwnerInRefreshScope(
  owner: PreparedModelRuntimeOwner,
  agentIds: ReadonlySet<string> | undefined,
): boolean {
  if (!agentIds) {
    return true;
  }
  if (owner.input.readOnly || (owner.provenance !== "configured" && owner.provenance !== "run")) {
    return true;
  }
  return !owner.input.agentId || agentIds.has(owner.input.agentId);
}

export function listConfiguredRefreshInputs(
  config: OpenClawConfig,
  options: PreparedModelRuntimeRefreshOptions,
  owners: Map<string, PreparedModelRuntimeOwner>,
): PreparedModelRuntimeInput[] {
  const preservedWorkspaceByAgentDir = new Map<string, Map<string, string>>();
  for (const owner of owners.values()) {
    const { agentDir, agentId, preserveWorkspaceDirOnRefresh, workspaceDir } = owner.input;
    if (
      owner.provenance !== "configured" ||
      !agentId ||
      !preserveWorkspaceDirOnRefresh ||
      !workspaceDir
    ) {
      continue;
    }
    let workspacesByDir = preservedWorkspaceByAgentDir.get(agentId);
    if (!workspacesByDir) {
      workspacesByDir = new Map();
      preservedWorkspaceByAgentDir.set(agentId, workspacesByDir);
    }
    if (!workspacesByDir.has(agentDir)) {
      workspacesByDir.set(agentDir, workspaceDir);
    }
  }
  return withAgentRosterFactsBatch(config, () =>
    listConfiguredOwnerInputs(
      config,
      options.defaultWorkspaceDir,
      options.allowGatewaySubagentBinding,
      preservedWorkspaceByAgentDir,
      options.pluginMetadataSnapshot,
    ).map(normalizePreparedModelRuntimeInput),
  );
}

export function updateOwnersForScopedRefresh(
  owners: Map<string, PreparedModelRuntimeOwner>,
  agentIds: ReadonlySet<string> | undefined,
  staleError: Error,
  options: {
    retainedConfig?: OpenClawConfig;
    retireStandalone?: boolean;
    clearPending?: boolean;
    resetPluginGeneration?: boolean;
  } = {},
): void {
  const retiredPublications: PreparedModelRuntimeOwner[] = [];
  for (const [key, owner] of owners) {
    if (!isPreparedModelRuntimeOwnerInRefreshScope(owner, agentIds)) {
      if (options.retainedConfig) {
        advancePreparedModelRuntimeOwnerConfig(owner, options.retainedConfig);
      }
      continue;
    }
    if (options.retireStandalone && owner.provenance === "standalone") {
      owner.generation += 1;
      owners.delete(key);
      retirePreparedModelRuntimeGeneration(owner);
      retiredPublications.push(owner);
      continue;
    }
    owner.generation += 1;
    retirePreparedModelRuntimeGeneration(owner);
    owner.needsRefresh = true;
    owner.refreshError = capturePreparedModelRuntimeRefreshError(staleError);
    if (options.clearPending) {
      owner.pending = undefined;
    }
    if (options.resetPluginGeneration) {
      owner.pluginGeneration = undefined;
      retiredPublications.push(owner);
    }
  }
  retiredPublications.forEach(releasePreparedPluginPublication);
}

export function resolveSafeRefreshAgentIds(
  config: OpenClawConfig,
  options: PreparedModelRuntimeRefreshOptions,
  owners: Map<string, PreparedModelRuntimeOwner>,
): ReadonlySet<string> | undefined {
  if (!options.agentIds) {
    return undefined;
  }
  const agentIds = new Set(options.agentIds);
  const inputs = new Map(
    listConfiguredRefreshInputs(config, options, owners).flatMap((input) =>
      input.agentId ? [[input.agentId, input] as const] : [],
    ),
  );
  for (const owner of owners.values()) {
    if (owner.provenance !== "configured" || !owner.input.agentId) {
      continue;
    }
    const input = inputs.get(owner.input.agentId);
    inputs.delete(owner.input.agentId);
    if (
      !input ||
      !owner.snapshot ||
      owner.needsRefresh ||
      owner.catalogMode !== (options.catalogMode ?? "live") ||
      (options.pluginMetadataSnapshot &&
        owner.snapshot.metadataSnapshot !== options.pluginMetadataSnapshot) ||
      ownerKey({ ...owner.input, config: input.config }) !== ownerKey(input)
    ) {
      agentIds.add(owner.input.agentId);
    }
  }
  for (const agentId of inputs.keys()) {
    agentIds.add(agentId);
  }
  return agentIds;
}

export function noteCatalogRecoveryJoin(
  recovery: PreparedModelRuntimeOwner["catalogRecovery"],
  replacement: PreparedModelRuntimeReplacement,
  scheduled: boolean,
) {
  if (!recovery || recovery.replacementGateId !== replacement.gateId) {
    return false;
  }
  if (scheduled) {
    recovery.scheduledAttempted = true;
  }
  return true;
}

export function createPreparedModelRuntimeRecovery(host: {
  owners: Map<string, PreparedModelRuntimeOwner>;
  canRecover: () => boolean;
  getReplacement: () => PreparedModelRuntimeReplacement | undefined;
  getAdmissionReplacement: () => PreparedModelRuntimeReplacement | undefined;
  captureLifetime: () => () => void;
  publish: (
    config: OpenClawConfig | (() => OpenClawConfig | Promise<OpenClawConfig>),
    options: PreparedModelRuntimeRefreshOptions,
  ) => Promise<void>;
}) {
  const { owners, publish } = host;
  function recoverPlugin(owner: PreparedModelRuntimeOwner): void {
    if (
      !host.canRecover() ||
      host.getReplacement() ||
      owner.provenance !== "configured" ||
      owner.pending ||
      owners.get(ownerKey(owner.input)) !== owner
    ) {
      return;
    }
    void runInDetachedAsyncContext(async () => {
      try {
        await publish(() => owner.input.config, {
          catalogMode: "static",
          allowGatewaySubagentBinding: true,
        });
      } catch (error) {
        if (!(error instanceof PreparedModelRuntimePublicationSupersededError)) {
          log.warn(`retired plugin generation refresh failed: ${formatErrorMessage(error)}`);
        }
      }
    });
  }

  async function recoverCatalog(
    borrowers: readonly { agentDir: string; isCurrent: () => boolean }[],
  ): Promise<void> {
    const failed = new Map(
      borrowers
        .filter((borrower) => borrower.isCurrent())
        .map((borrower) => [borrower.agentDir, borrower]),
    );
    const affected = [...owners.values()].filter(
      (owner) =>
        owner.provenance === "configured" &&
        !owner.needsRefresh &&
        !owner.pending &&
        owner.input.agentId &&
        owner.snapshot &&
        failed.get(owner.input.agentDir)?.isCurrent(),
    );
    const first = affected[0];
    if (!first?.snapshot) {
      return;
    }
    try {
      await publish(first.input.config, {
        catalogMode: "static",
        allowGatewaySubagentBinding: true,
        agentIds: new Set(
          affected.flatMap((owner) => (owner.input.agentId ? [owner.input.agentId] : [])),
        ),
        pluginMetadataSnapshot: first.snapshot.metadataSnapshot,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        !(error instanceof PreparedModelRuntimePublicationSupersededError)
      ) {
        const refreshError = capturePreparedModelRuntimeRefreshError(error);
        const recovery = { error: refreshError, scheduledAttempted: false, retryAfter: 0 };
        for (const owner of affected) {
          if (owners.get(ownerKey(owner.input)) === owner && owner.refreshError === refreshError) {
            owner.catalogRecovery = recovery;
          }
        }
      }
      throw error;
    }
  }

  async function ensureGatewayPreparedModelRuntimeReady({
    agentId,
    demand = "interactive",
    abortSignal,
    waitForReplacement,
  }: {
    agentId: string;
    demand?: "interactive" | "scheduled";
    abortSignal?: AbortSignal;
    waitForReplacement?: (pending: Promise<void>, signal?: AbortSignal) => Promise<void>;
  }): Promise<void> {
    if (abortSignal?.aborted) {
      throw createAbortError("Prepared reply dispatch admission aborted", {
        cause: abortSignal.reason,
      });
    }
    if (!host.canRecover()) {
      return;
    }
    const owner = resolveConfiguredOwner(host.owners, { agentId, agentDir: ".", config: {} });
    const recovery = owner?.catalogRecovery;
    if (!owner || !recovery) {
      return;
    }
    const assertLifetime = host.captureLifetime();
    const waitForPublication = (promise: Promise<void>) => {
      const pending = racePromiseWithAbortSignal(promise, abortSignal);
      return waitForReplacement ? waitForReplacement(pending, abortSignal) : pending;
    };
    const thawEpoch = getPreparedModelRuntimeHostThawEpoch();
    if (recovery.pending) {
      assertPreparedModelRuntimeAdmissionCanWait();
      const pending = recovery.pending;
      const attemptThawEpoch = recovery.thawEpoch;
      if (
        demand === "scheduled" &&
        (attemptThawEpoch === undefined || attemptThawEpoch === thawEpoch)
      ) {
        recovery.scheduledAttempted = true;
      }
      try {
        await waitForPublication(pending);
      } catch (error) {
        if (
          demand !== "scheduled" ||
          abortSignal?.aborted ||
          attemptThawEpoch === undefined ||
          attemptThawEpoch === getPreparedModelRuntimeHostThawEpoch()
        ) {
          throw error;
        }
        assertLifetime();
        return await ensureGatewayPreparedModelRuntimeReady({
          agentId,
          demand,
          abortSignal,
          waitForReplacement,
        });
      }
      assertLifetime();
      return;
    }
    const replacement = host.getAdmissionReplacement();
    if (replacement && !replacement.degraded) {
      assertPreparedModelRuntimeAdmissionCanWait();
      const joinsRecovery = noteCatalogRecoveryJoin(recovery, replacement, demand === "scheduled");
      await waitForPublication(replacement.promise);
      assertLifetime();
      if (joinsRecovery) {
        return;
      }
      return await ensureGatewayPreparedModelRuntimeReady({
        agentId,
        demand,
        abortSignal,
        waitForReplacement,
      });
    }
    const currentThawEpoch = getPreparedModelRuntimeHostThawEpoch();
    const isStaleThawEpoch =
      recovery.thawEpoch !== undefined && recovery.thawEpoch !== currentThawEpoch;
    if (isStaleThawEpoch) {
      recovery.scheduledAttempted = false;
    }
    if (!owner.needsRefresh || owner.refreshError !== recovery.error) {
      return;
    }
    const spent = demand === "scheduled" && recovery.scheduledAttempted;
    if (spent && !waitForReplacement) {
      return;
    }
    const now = Date.now();
    const retryAfter = hasPendingGatewayRestart()
      ? now + CATALOG_RECOVERY_DEMAND_COOLDOWN_MS
      : demand === "scheduled" && isStaleThawEpoch
        ? 0
        : recovery.retryAfter;
    if (spent || now < retryAfter) {
      const error = new PreparedModelRuntimeRecoveryError(
        agentId,
        spent ? "attempt-failed" : "backoff",
        retryAfter,
        { cause: recovery.error },
      );
      if (waitForReplacement) {
        return waitForReplacement(Promise.reject(error), abortSignal);
      }
      throw error;
    }
    assertPreparedModelRuntimeAdmissionCanWait(owner);
    const attemptThawEpoch = currentThawEpoch;
    recovery.thawEpoch = attemptThawEpoch;
    if (demand === "scheduled") {
      recovery.scheduledAttempted = true;
    }
    const affected = [...host.owners.values()].filter(
      (candidate) => candidate.catalogRecovery === recovery,
    );
    const publication = host
      .publish(owner.input.config, {
        catalogMode: owner.catalogMode,
        allowGatewaySubagentBinding: owner.input.allowGatewaySubagentBinding,
        agentIds: new Set(affected.flatMap((candidate) => candidate.input.agentId ?? [])),
        pluginMetadataSnapshot: owner.snapshot?.metadataSnapshot,
        isPublicationCurrent: () =>
          host.canRecover() && host.owners.get(ownerKey(owner.input)) === owner,
      })
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          !(error instanceof PreparedModelRuntimePublicationSupersededError) &&
          host.owners.get(ownerKey(owner.input)) === owner &&
          owner.catalogRecovery === recovery &&
          owner.refreshError === capturePreparedModelRuntimeRefreshError(error)
        ) {
          recovery.error = owner.refreshError;
          recovery.retryAfter = Date.now() + CATALOG_RECOVERY_DEMAND_COOLDOWN_MS;
          throw new PreparedModelRuntimeRecoveryError(
            agentId,
            "attempt-failed",
            recovery.retryAfter,
            { cause: error },
          );
        }
        throw error;
      })
      .finally(() => {
        if (recovery.pending === publication) {
          recovery.pending = undefined;
        }
      });
    recovery.pending = publication;
    recovery.replacementGateId = host.getReplacement()?.gateId;
    await waitForPublication(publication);
    assertLifetime();
  }

  return {
    ensureReady: ensureGatewayPreparedModelRuntimeReady,
    recoverCatalog,
    recoverPlugin,
  };
}
