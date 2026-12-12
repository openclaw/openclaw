import {
  createIdentityFromEnsure,
  identityEquals,
  identityHasStableSessionId,
  mergeSessionIdentity,
  resolveRuntimeHandleIdentifiersFromIdentity,
  resolveRuntimeResumeSessionId,
  resolveSessionIdentityFromMeta,
} from "@openclaw/acp-core/runtime/session-identity";
import type { AcpRuntime, AcpRuntimeHandle } from "@openclaw/acp-core/runtime/types";
import { logVerbose } from "../../globals.js";
import {
  ACP_METADATA_PERSIST_FAILED,
  AcpRuntimeError,
  isAcpMetadataPersistError,
  toAcpRuntimeError,
  withAcpRuntimeErrorBoundary,
} from "../runtime/errors.js";
import {
  matchesAcpSessionControlBinding,
  resolveAcpSessionControlOwner,
} from "../runtime/session-control-owner.js";
import type { AcpSessionRuntimeLocator } from "../runtime/session-meta-control.types.js";
import { assertAcpSessionMutationEntry } from "../runtime/session-meta-entry.kernel.js";
import type { ManagerRuntimeHandleCache } from "./manager.runtime-handle-cache.js";
import {
  assertAcpRuntimeOwnerSupport,
  isAcpOwnerRepairRequired,
  persistedAcpRuntimeHandle,
} from "./manager.runtime-owner.js";
import type {
  AcpSessionManagerDeps,
  EnsureManagerRuntimeHandle,
  SessionAcpMeta,
  WriteManagerSessionMeta,
} from "./manager.types.js";
import {
  assertCurrentAcpActor,
  createSupersededActorError,
  isSupersededActorError,
  hasLegacyAcpIdentityProjection,
  resolveAcpAgentFromSessionKey,
} from "./manager.utils.js";
import {
  normalizeText,
  resolveRuntimeOptionsFromMeta,
  runtimeOptionsEqual,
} from "./runtime-options.js";

export async function ensureManagerRuntimeHandle(
  params: Parameters<EnsureManagerRuntimeHandle>[0] & {
    deps: Pick<
      AcpSessionManagerDeps,
      "requireRuntimeBackend" | "resolveRuntimeBackendOwner" | "loadSessionEntryAsync"
    >;
    runtimeHandles: ManagerRuntimeHandleCache;
    writeSessionMeta: WriteManagerSessionMeta;
  },
): ReturnType<EnsureManagerRuntimeHandle> {
  const setupLocator: AcpSessionRuntimeLocator = {
    backend: params.meta.backend,
    runtimeSessionName: params.meta.runtimeSessionName,
  };
  const isCurrentActor = params.isCurrentActor ?? (() => true);
  const expectedControlBinding = params.expectedControlBinding
    ? { ...params.expectedControlBinding }
    : undefined;
  const assertCurrent = () => {
    assertCurrentAcpActor(isCurrentActor(), params.sessionKey);
    params.assertActive?.();
  };
  const assertControlBindingCurrent = async () => {
    assertCurrent();
    const current = await params.deps.loadSessionEntryAsync({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      clone: false,
      assertCurrent,
    });
    assertCurrent();
    const control = params.readAcpControl?.();
    if (control) {
      assertAcpSessionMutationEntry(
        current?.entry,
        control.entry ?? null,
        undefined,
        "control read",
      );
      if (!current?.acp || resolveAcpSessionControlOwner(current.entry) !== control.ownerKey) {
        throw createSupersededActorError(params.sessionKey);
      }
    }
    if (
      current?.storeReadFailed ||
      (expectedControlBinding &&
        !matchesAcpSessionControlBinding(current?.entry, expectedControlBinding))
    ) {
      throw createSupersededActorError(params.sessionKey);
    }
  };
  assertCurrent();
  const agent =
    normalizeText(params.meta.agent) || resolveAcpAgentFromSessionKey(params.sessionKey);
  const mode = params.meta.mode;
  const runtimeOptions = resolveRuntimeOptionsFromMeta(params.meta);
  const { cwd, model, thinking } = runtimeOptions;
  const configuredBackend = (
    params.selectedBackend ||
    params.meta.backend ||
    params.cfg.acp?.backend ||
    ""
  ).trim();
  const backend = params.deps.requireRuntimeBackend(configuredBackend || undefined);
  const runtime = backend.runtime;
  const ownerPluginId = params.deps.resolveRuntimeBackendOwner(backend);
  assertAcpRuntimeOwnerSupport(runtime, params);
  const cached = params.runtimeHandles.get(params, true);
  let eviction;
  if (cached) {
    const compatible =
      (!configuredBackend || cached.backend === configuredBackend) &&
      cached.agent === agent &&
      cached.mode === mode &&
      (cached.cwd ?? "") === (cwd ?? "") &&
      (cached.retired ||
        (cached.runtime === runtime &&
          params.runtimeHandles.handleMatchesMeta({ handle: cached.handle, meta: params.meta })));
    const reusable =
      compatible && (cached.retired ? "stale" : await params.runtimeHandles.isReusable(cached));
    assertCurrentAcpActor(isCurrentActor(), params.sessionKey);
    params.assertActive?.();
    if (expectedControlBinding || params.readAcpControl?.()) {
      await assertControlBindingCurrent();
    }
    if (reusable === true) {
      assertCurrentAcpActor(isCurrentActor(), params.sessionKey);
      return { runtime, handle: cached.handle, meta: params.meta, ownerPluginId, agent };
    }
    if (reusable === "stale") {
      params.runtimeHandles.clear(params, true);
    } else {
      await params.runtimeHandles.close({
        ...params,
        reason: "runtime-handle-replaced",
        expectedHandle: cached.handle,
      });
    }
    if (compatible) {
      eviction = cached.eviction;
    }
    assertCurrentAcpActor(isCurrentActor(), params.sessionKey);
  }

  const previousMeta = params.meta;
  const reusePersisted =
    previousMeta.backend === backend.id && !params.resolveCurrentRecord && !eviction;
  const persistedIdentity = resolveSessionIdentityFromMeta(previousMeta);
  const previousIdentity = reusePersisted ? persistedIdentity : undefined;
  const persistedHandle = reusePersisted
    ? persistedAcpRuntimeHandle(params, previousMeta)
    : undefined;
  let identityForEnsure = previousIdentity;
  const persistedResumeSessionId =
    mode === "persistent" ? resolveRuntimeResumeSessionId(previousIdentity) : undefined;
  const shouldPrepareFreshPersistentSession =
    mode === "persistent" &&
    previousIdentity != null &&
    !identityHasStableSessionId(previousIdentity);
  const ensureSession = async (resumeSessionId?: string) => {
    if (expectedControlBinding || params.readAcpControl?.()) {
      await assertControlBindingCurrent();
    }
    assertCurrent();
    const ensured = await withAcpRuntimeErrorBoundary({
      run: async () =>
        await runtime.ensureSession({
          persistedHandle,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          agent,
          mode,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          // Stored options lack caller intent; runtime controls validate the
          // saved model before submitting any prompt.
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
          cwd,
        }),
      fallbackCode: "ACP_SESSION_INIT_FAILED",
      fallbackMessage: "Could not initialize ACP session runtime.",
    });
    try {
      assertCurrent();
      return ensured;
    } catch (error) {
      // Ensure may finish after its actor was reset.
      if (!isCurrentActor()) {
        await closeSupersededRuntimeHandle({
          runtime,
          handle: ensured,
          sessionKey: params.sessionKey,
        });
      }
      throw error;
    }
  };
  let ensured: AcpRuntimeHandle;
  if (shouldPrepareFreshPersistentSession) {
    if (expectedControlBinding || params.readAcpControl?.()) {
      await assertControlBindingCurrent();
    }
    assertCurrent();
    await runtime.prepareFreshSession?.({
      persistedHandle,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
    });
    assertCurrentAcpActor(isCurrentActor(), params.sessionKey);
  }
  if (persistedResumeSessionId) {
    try {
      ensured = await ensureSession(persistedResumeSessionId);
    } catch (error) {
      const acpError = toAcpRuntimeError({
        error,
        fallbackCode: "ACP_SESSION_INIT_FAILED",
        fallbackMessage: "Could not initialize ACP session runtime.",
      });
      if (!isCurrentActor()) {
        throw acpError;
      }
      params.assertActive?.();
      if (
        isAcpOwnerRepairRequired(acpError) ||
        isSupersededActorError(acpError) ||
        acpError.code !== "ACP_SESSION_INIT_FAILED"
      ) {
        throw acpError;
      }
      logVerbose(
        `acp-manager: resume init failed for ${params.sessionKey}; retrying without persisted ACP session id: ${acpError.message}`,
      );
      if (identityForEnsure) {
        const {
          acpxSessionId: _staleAcpxSessionId,
          agentSessionId: _staleAgentSessionId,
          ...retryIdentity
        } = identityForEnsure;
        // The persisted resume identifiers already failed, so do not merge them back into the
        // fresh named-session handle returned by the retry path.
        identityForEnsure = {
          ...retryIdentity,
          state: "pending",
        };
      }
      ensured = await ensureSession();
    }
  } else {
    ensured = await ensureSession();
  }

  const now = Date.now();
  const effectiveCwd = normalizeText(ensured.cwd) ?? cwd;
  const nextRuntimeOptions = {
    ...runtimeOptions,
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
  };
  const ensuredIdentity = createIdentityFromEnsure({ handle: ensured, now });
  // A new physical record cannot inherit resolved IDs from the previous record.
  // In particular, a completed oneshot may be re-ensured for cleanup or status.
  if (
    identityForEnsure?.acpxRecordId &&
    ensuredIdentity?.acpxRecordId &&
    identityForEnsure.acpxRecordId !== ensuredIdentity.acpxRecordId
  ) {
    identityForEnsure = undefined;
  }
  const nextIdentity =
    mergeSessionIdentity({
      current: identityForEnsure,
      incoming: ensuredIdentity,
      now,
    }) ?? identityForEnsure;
  const nextHandleIdentifiers = resolveRuntimeHandleIdentifiersFromIdentity(nextIdentity);
  const normalizedBackend = ensured.backend || backend.id;
  const nextHandle: AcpRuntimeHandle = {
    ...ensured,
    backend: normalizedBackend,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    ...(nextHandleIdentifiers.backendSessionId
      ? { backendSessionId: nextHandleIdentifiers.backendSessionId }
      : {}),
    ...(nextHandleIdentifiers.agentSessionId
      ? { agentSessionId: nextHandleIdentifiers.agentSessionId }
      : {}),
  };
  const nextMeta: SessionAcpMeta = {
    backend: normalizedBackend,
    agent,
    runtimeSessionName: ensured.runtimeSessionName,
    ...(nextIdentity ? { identity: nextIdentity } : {}),
    mode: params.meta.mode,
    ...(Object.keys(nextRuntimeOptions).length > 0 ? { runtimeOptions: nextRuntimeOptions } : {}),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    state: previousMeta.state,
    lastActivityAt: now,
    ...(previousMeta.lastError ? { lastError: previousMeta.lastError } : {}),
  };
  const identityChanged = !identityEquals(persistedIdentity, nextIdentity);
  const shouldPersistMeta =
    previousMeta.backend !== nextMeta.backend ||
    previousMeta.runtimeSessionName !== nextMeta.runtimeSessionName ||
    identityChanged ||
    previousMeta.agent !== nextMeta.agent ||
    previousMeta.cwd !== nextMeta.cwd ||
    !runtimeOptionsEqual(previousMeta.runtimeOptions, nextMeta.runtimeOptions) ||
    hasLegacyAcpIdentityProjection(previousMeta);
  const persistError = (cause?: unknown) =>
    new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      "OpenClaw couldn't save the conversation change.",
      { ...(cause !== undefined ? { cause } : {}), detailCode: ACP_METADATA_PERSIST_FAILED },
    );
  const missingPersisted = new Error("ACP metadata was not persisted.");
  let persistingIdentity = false;
  let acpControl: ReturnType<NonNullable<typeof params.readAcpControl>>;
  let assertPublicationCurrent: (() => void) | undefined;
  const publication: { refusal?: { error: unknown } } = {};
  try {
    assertCurrent();
    if (shouldPersistMeta) {
      const control = params.readAcpControl?.();
      const writeLocator = control?.runtimeLocator ?? setupLocator;
      acpControl = control ? { ...control, runtimeLocator: writeLocator } : undefined;
      assertPublicationCurrent = () => {
        try {
          assertCurrent();
          params.assertMetadataCommitAllowed?.(writeLocator);
          if (!control && params.readAcpControl?.()) {
            throw new AcpRuntimeError(
              "ACP_TURN_FAILED",
              "ACP cancellation was admitted after metadata preparation.",
            );
          }
        } catch (error) {
          publication.refusal ??= { error };
          throw error;
        }
      };
      assertPublicationCurrent();
      persistingIdentity = identityChanged;
      const persisted = await params.writeSessionMeta({
        assertCommitAllowed: assertPublicationCurrent,
        ...(identityChanged ? { failOnError: true } : {}),
        ...(expectedControlBinding ? { expectedControlBinding, failOnError: true } : {}),
        ...(acpControl ? { acpControl, failOnError: true } : {}),
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        isCurrentActor,
        mutate: (_current, entry) => {
          assertPublicationCurrent?.();
          return entry ? nextMeta : null;
        },
      });
      // Ordinary writes may log errors; a refused cancellation publication cannot be cached.
      if (publication.refusal) {
        throw publication.refusal.error;
      }
      if (identityChanged && !persisted?.acp) {
        throw missingPersisted;
      }
      persistingIdentity = false;
    }
    assertCurrent();
    params.runtimeHandles.set(params, {
      runtime,
      handle: nextHandle,
      backend: normalizedBackend,
      agent,
      mode,
      cwd: effectiveCwd,
      eviction,
    });
    return {
      runtime,
      handle: nextHandle,
      meta: nextMeta,
      ownerPluginId,
      agent,
    };
  } catch (error) {
    // Ensure can reopen backend-owned state; task/binding loss grants no right to discard it.
    if (!isCurrentActor()) {
      await closeSupersededRuntimeHandle({
        runtime,
        handle: nextHandle,
        sessionKey: params.sessionKey,
      });
    } else if (persistingIdentity && !publication.refusal && !isSupersededActorError(error)) {
      try {
        const locator = acpControl?.runtimeLocator ?? setupLocator;
        if (params.revalidateControl) {
          const revalidation = params.revalidateControl(locator);
          if (revalidation) {
            await revalidation;
          }
        } else if (expectedControlBinding || acpControl || params.readAcpControl?.()) {
          await assertControlBindingCurrent();
        }
        assertCurrent();
        params.assertMetadataCommitAllowed?.(locator);
      } catch (authorityError) {
        if (!isCurrentActor()) {
          const { sessionKey } = params;
          await closeSupersededRuntimeHandle({ runtime, handle: nextHandle, sessionKey });
        }
        throw error === missingPersisted ? authorityError : error;
      }
      await runtime
        .close({ handle: nextHandle, reason: "ensure-meta-failed" })
        .catch((closeError: unknown) =>
          logVerbose(
            `acp-manager: failed closing runtime handle after metadata persistence failure (${params.sessionKey}): ${String(closeError)}`,
          ),
        );
      if (error === missingPersisted || !isAcpMetadataPersistError(error)) {
        throw persistError(error === missingPersisted ? undefined : error);
      }
    }
    throw error === missingPersisted ? createSupersededActorError(params.sessionKey) : error;
  }
}

export async function closeSupersededRuntimeHandle(params: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  sessionKey: string;
}): Promise<void> {
  await params.runtime
    .close({
      handle: params.handle,
      reason: "session-actor-superseded",
      discardPersistentState: true,
    })
    .catch((error: unknown) => {
      logVerbose(
        `acp-manager: failed discarding superseded runtime for ${params.sessionKey}: ${String(error)}`,
      );
    });
}
