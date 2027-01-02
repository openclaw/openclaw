import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { SessionEntry } from "../../config/sessions.js";
import { prepareSessionEntryMutationDatabases } from "../../config/sessions/session-accessor.entry-mutation.js";
import { isArchivedOccurrenceRestore } from "../../config/sessions/session-archive-undo.js";
import { sessionToolOverridesEqual } from "../../config/sessions/session-tool-overrides.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { prepareGatewaySessionLifecycleTargets } from "../session-lifecycle-preparation.js";
import {
  sessionChangedError,
  assertSessionPatchCommitAllowed,
  unexpectedPatchError,
} from "./sessions-patch-errors.js";
import {
  matchesSidebarParent,
  prepareSessionPatchSidebarAncestors,
} from "./sessions-patch-sidebar-ancestors.js";
import type {
  MutationOutcome,
  MutationTarget,
  PreparedPatchTarget,
} from "./sessions-patch-types.js";
import type { SessionMutationAuthorization } from "./types.js";

export function resolveSessionPatchExpectationError(
  patch: SessionsPatchParams,
): string | undefined {
  if (patch.expectedArchivedAt !== undefined && !isArchivedOccurrenceRestore(patch)) {
    return "expectedArchivedAt requires Restore of an exact session identity.";
  }
  if (patch.expectedSandboxMode !== undefined && patch.sandboxMode === undefined) {
    return "expectedSandboxMode requires a sandboxMode replacement.";
  }
  if (patch.expectedPermissionMode !== undefined && patch.permissionMode === undefined) {
    return "expectedPermissionMode requires a permissionMode replacement.";
  }
  if (
    patch.expectedNativeRuntimeConsent !== undefined &&
    patch.nativeRuntimeConsent === undefined
  ) {
    return "expectedNativeRuntimeConsent requires a nativeRuntimeConsent replacement.";
  }
  if (
    typeof patch.nativeRuntimeConsent === "string" &&
    (!patch.expectedSessionId ||
      patch.expectedPermissionMode === undefined ||
      patch.expectedSandboxMode === undefined ||
      patch.expectedNativeRuntimeConsent === undefined ||
      patch.permissionMode !== "full" ||
      patch.sandboxMode !== "off")
  ) {
    return "Native runtime consent requires the current session and execution settings, Full access, and sandbox off.";
  }
  if (patch.expectedToolOverrides !== undefined && patch.toolOverrides === undefined) {
    return "expectedToolOverrides requires a toolOverrides replacement.";
  }
  return undefined;
}

export function resolveSessionPatchTargetError(
  entry: SessionEntry | undefined,
  target: { key: string; fullPatch: SessionsPatchParams; initialEntry?: SessionEntry },
): ErrorShape | undefined {
  const { fullPatch: patch, initialEntry } = target;
  const changed =
    (patch.expectedSessionId !== undefined && entry?.sessionId !== patch.expectedSessionId) ||
    (patch.expectedSidebarRoot !== undefined &&
      (entry?.sidebarRoot === true) !== patch.expectedSidebarRoot) ||
    !matchesSidebarParent(entry, patch.expectedSidebarParentKey) ||
    (patch.expectedCategory !== undefined &&
      (entry?.category ?? null) !== patch.expectedCategory) ||
    (patch.expectedArchivedAt !== undefined && entry?.archivedAt !== patch.expectedArchivedAt) ||
    (patch.expectedArchived !== undefined &&
      (entry?.archivedAt !== undefined) !== patch.expectedArchived) ||
    (patch.expectedLifecycleRevision !== undefined &&
      (entry?.lifecycleRevision ?? null) !== patch.expectedLifecycleRevision) ||
    (initialEntry !== undefined && entry === undefined) ||
    (patch.archived === true &&
      (initialEntry === undefined
        ? entry !== undefined
        : entry !== undefined &&
          (entry.sessionId !== initialEntry.sessionId ||
            entry.lifecycleRevision !== initialEntry.lifecycleRevision))) ||
    (patch.expectedSandboxMode !== undefined &&
      (entry?.sandboxMode ?? null) !== patch.expectedSandboxMode) ||
    (patch.expectedPermissionMode !== undefined &&
      (entry?.permissionMode ?? null) !== patch.expectedPermissionMode) ||
    (patch.expectedNativeRuntimeConsent !== undefined &&
      (entry?.nativeRuntimeConsent ?? null) !== patch.expectedNativeRuntimeConsent) ||
    (patch.expectedToolOverrides !== undefined &&
      !sessionToolOverridesEqual(entry?.toolOverrides, patch.expectedToolOverrides));
  return changed ? sessionChangedError(target.key) : undefined;
}

export async function prepareSessionPatchTargets(params: {
  cfg: OpenClawConfig;
  getCurrentConfig: () => OpenClawConfig;
  prepared: readonly PreparedPatchTarget[];
  targets: readonly MutationTarget[];
  placementChecks: ReadonlyMap<number, { validate: () => string | undefined }>;
  outcomes: Array<MutationOutcome | undefined>;
  operatorAuthority?: Promise<{ authority: AdmittedRunOperatorAuthority } | undefined>;
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  personalModelSelection: UserModelAccountSelection | undefined;
}) {
  const mutationTargets = params.targets.map((target, index) => ({
    ...target,
    commitGuard: () => {
      const error = target.commitGuard();
      if (error) {
        return error;
      }
      const placementError = params.placementChecks.get(index)?.validate();
      return placementError ? errorShape(ErrorCodes.INVALID_REQUEST, placementError) : undefined;
    },
  }));
  const originalCommitGuards = mutationTargets.map((target) => target.commitGuard);
  let operatorAuthority: AdmittedRunOperatorAuthority | undefined;
  const ready = params.operatorAuthority
    ? params.operatorAuthority.then((captured) => {
        operatorAuthority = captured?.authority;
      })
    : Promise.resolve();
  const selected = params.operatorAuthority ? params.prepared : [];
  const durableTargets = selected.filter((target) => !isIncognitoSessionKey(target.canonicalKey));
  const databaseCustody = prepareSessionEntryMutationDatabases(
    durableTargets.map((target) => ({
      scope: {
        agentId: target.targetAgentId,
        sessionKey: target.canonicalKey,
        storePath: target.storePath,
      },
      assertCurrent: () => {
        assertSessionPatchCommitAllowed({
          personalModelSelection: params.personalModelSelection,
          guards: [originalCommitGuards[target.index]!],
          archiveTransitions: [],
        });
      },
      followRegistration: (change) =>
        params.followSharingRegistration?.(
          { agentId: target.targetAgentId, sessionKey: target.canonicalKey },
          change,
        ),
    })),
    ready,
  );
  type PreparedStorage = Awaited<(typeof databaseCustody.preparations)[number]>;
  const storage = new Map<number, PreparedStorage>();
  const storagePreparations = new Map(
    durableTargets.map((target, index) => {
      const storageReady = databaseCustody.preparations[index]!.then((prepared) => {
        storage.set(target.index, prepared);
        return prepared;
      });
      const source = databaseCustody.sources[index];
      return [target.index, source ? { ...source, ready: storageReady } : storageReady] as const;
    }),
  );
  let targetCustody: ReturnType<typeof prepareGatewaySessionLifecycleTargets> | undefined;
  const ancestorReads: Array<Awaited<ReturnType<typeof prepareSessionPatchSidebarAncestors>>> = [];
  const release = async () => {
    for (const ancestors of ancestorReads.splice(0)) {
      ancestors.release();
    }
    const errors: unknown[] = [];
    try {
      await targetCustody?.[Symbol.asyncDispose]();
    } catch (error) {
      errors.push(error);
    }
    try {
      await databaseCustody[Symbol.asyncDispose]();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      throw createSqliteLifecycleAggregateError(
        errors,
        "Session patch preparation cleanup failed",
        errors[0],
      );
    }
  };
  try {
    targetCustody = prepareGatewaySessionLifecycleTargets({
      cfg: params.cfg,
      getCurrentConfig: params.getCurrentConfig,
      targets: selected.map((target) => {
        const storageReady = storagePreparations.get(target.index);
        return {
          target: {
            agentId: target.targetAgentId,
            canonicalKey: target.canonicalKey,
            storePath: target.storePath,
          },
          entry: target.initialEntry,
          ...(storageReady ? { storageReady } : {}),
        };
      }),
    });
    await ready;
    for (const [index, preparation] of targetCustody.preparations.entries()) {
      const target = selected[index]!;
      const result = await preparation.then(
        (facts) => ({ facts }),
        (error: unknown) => ({ error }),
      );
      const originalGuard = originalCommitGuards[target.index]!;
      const guard = () => {
        try {
          assertSessionPatchCommitAllowed({
            personalModelSelection: params.personalModelSelection,
            guards: [originalGuard],
            archiveTransitions: [],
          });
          if ("error" in result) {
            throw result.error instanceof Error
              ? result.error
              : new Error("Session target preparation failed", { cause: result.error });
          }
          return result.facts.matchesCurrent(params.getCurrentConfig())
            ? undefined
            : sessionChangedError(target.key);
        } catch (error) {
          return unexpectedPatchError(target.key, error);
        }
      };
      mutationTargets[target.index]!.commitGuard = guard;
      if ("error" in result) {
        params.outcomes[target.index] = {
          ok: false,
          error: expectDefined(guard(), "failed session preparation error"),
        };
      }
    }
    const restoring = new Set(
      params.prepared
        .filter(
          (target) =>
            target.fullPatch.sidebarRoot === false && target.initialEntry?.sidebarRoot === true,
        )
        .map((target) => target.targetAgentId + "\0" + target.canonicalKey),
    );
    const ancestorTasks = params.prepared.flatMap((target) => {
      const ancestors = target.fullPatch.expectedSidebarAncestors;
      const destination = restoring.has(target.targetAgentId + "\0" + target.canonicalKey)
        ? null
        : target.fullPatch.sidebarParentKey?.trim();
      if (
        (!ancestors?.length && destination === undefined) ||
        params.outcomes[target.index] !== undefined
      ) {
        return [];
      }
      return [{ target, ancestors: ancestors ?? [], destination }];
    });
    await Promise.all(
      ancestorTasks.map(async ({ target, ancestors, destination }) => {
        const originalGuard = mutationTargets[target.index]!.commitGuard;
        try {
          const read = await prepareSessionPatchSidebarAncestors({
            cfg: params.cfg,
            getCurrentConfig: params.getCurrentConfig,
            key: target.canonicalKey,
            agentId: target.targetAgentId,
            ancestors,
            destination,
            restoring,
            assertCallerCurrent: () =>
              assertSessionPatchCommitAllowed({ guards: [originalGuard], archiveTransitions: [] }),
          });
          ancestorReads.push(read);
          mutationTargets[target.index]!.commitGuard = () => {
            try {
              read.assertCurrent();
              return undefined;
            } catch (error) {
              return unexpectedPatchError(target.key, error);
            }
          };
        } catch (error) {
          params.outcomes[target.index] = {
            ok: false,
            error: unexpectedPatchError(target.key, error),
          };
        }
      }),
    );
    return {
      mutationTargets,
      originalCommitGuards,
      operatorAuthority,
      prepared: params.prepared.filter((target) => params.outcomes[target.index] === undefined),
      storage,
      [Symbol.asyncDispose]: release,
    };
  } catch (error) {
    try {
      await release();
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "Session patch preparation and cleanup failed",
        error,
      );
    }
    throw error;
  }
}
