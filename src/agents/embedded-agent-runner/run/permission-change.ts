import { isSameSessionPermissionSelection } from "../../../config/sessions/permission-selection.js";
import { createDeferredCore, type Deferred } from "../../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { readRunExecutionGrant } from "../../admitted-run-context.js";
import { resolveSessionPermissionExecMode } from "../../session-permission-exec-mode.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const PERMISSION_CHANGE_NOTICE =
  "Permission change. The operator changed this session's permissions. Continue with the updated policy, preserving completed work. Inspect interrupted actions before retrying them; do not repeat completed actions.";

type PermissionMode = NonNullable<RunEmbeddedAgentParams["permissionMode"]> | null;
type PermissionChangeAuthority = {
  authorized?: { mode: PermissionMode; fullAccessConsentSessionId?: string };
};
const permissionChangeAuthorities = resolveGlobalSingleton(
  Symbol.for("openclaw.embeddedRunPermissionChangeAuthorities"),
  () => new WeakMap<object, PermissionChangeAuthority>(),
);

export function withAuthorizedPermissionChange<T>(
  owner: object,
  mode: PermissionMode,
  apply: () => T,
  fullAccessConsentSessionId?: string,
): T {
  const authority = permissionChangeAuthorities.get(owner);
  if (!authority) {
    throw new Error("Permission change run owner is no longer active.");
  }
  const previous = authority.authorized;
  authority.authorized = { mode, fullAccessConsentSessionId };
  try {
    return apply();
  } finally {
    authority.authorized = previous;
  }
}

export function createEmbeddedRunPermissionChanges(
  params: Pick<RunEmbeddedAgentParams, "execOverrides" | "permissionMode"> &
    Parameters<typeof readRunExecutionGrant>[0],
) {
  const owner = {};
  const authority: PermissionChangeAuthority = {};
  permissionChangeAuthorities.set(owner, authority);
  const scheduledOwnerReadOnly = readRunExecutionGrant(params)?.scheduledOwnerReadOnly;
  const baseExecOverrides = Object.freeze({ ...params.execOverrides });
  let revision = 0;
  let fullAccessConsentSessionId: string | undefined;
  let pending:
    | (Deferred<boolean> & { mode: PermissionMode; fullAccessConsentSessionId?: string })
    | undefined;
  const assertAuthorized = (mode: PermissionMode) => {
    if (
      permissionChangeAuthorities.get(owner) !== authority ||
      authority.authorized?.mode !== mode
    ) {
      throw new Error("Permission change was not authorized by the current operator request.");
    }
  };
  const updatePermissionMode = (requestedMode: PermissionMode, consentSessionId?: string) => {
    const mode = scheduledOwnerReadOnly ? "read-only" : requestedMode;
    fullAccessConsentSessionId = consentSessionId;
    params.permissionMode = mode ?? undefined;
    params.execOverrides ??= {};
    params.execOverrides.mode = mode
      ? resolveSessionPermissionExecMode({ mode })
      : baseExecOverrides.mode;
  };
  const request: NonNullable<EmbeddedRunAttemptParams["permissionChange"]>["request"] = (mode) => {
    assertAuthorized(mode);
    if (pending && isSameSessionPermissionSelection(pending, authority.authorized)) {
      return pending.promise;
    }
    pending?.resolve(false);
    const completion = createDeferredCore<boolean>();
    revision += 1;
    pending = {
      mode,
      fullAccessConsentSessionId: authority.authorized?.fullAccessConsentSessionId,
      ...completion,
    };
    return pending.promise;
  };
  return {
    forAttempt(): NonNullable<EmbeddedRunAttemptParams["permissionChange"]> {
      const preparedRevision = revision;
      return {
        owner,
        baseExecOverrides,
        get fullAccessConsentSessionId() {
          return fullAccessConsentSessionId;
        },
        ...(revision > 0
          ? {
              notice: `${PERMISSION_CHANGE_NOTICE} Requested mode: ${params.permissionMode ?? "default"}.`,
            }
          : {}),
        request,
        recordApplied: (mode) => {
          assertAuthorized(mode);
          updatePermissionMode(mode, authority.authorized?.fullAccessConsentSessionId);
        },
        applied: () => {
          if (!permissionChangeAuthorities.has(owner) || preparedRevision !== revision) {
            return false;
          }
          pending?.resolve(true);
          pending = undefined;
          return true;
        },
      };
    },
    prepareRestart: () => {
      if (!permissionChangeAuthorities.has(owner) || !pending) {
        return false;
      }
      updatePermissionMode(pending.mode, pending.fullAccessConsentSessionId);
      return true;
    },
    close: () => {
      permissionChangeAuthorities.delete(owner);
      pending?.resolve(false);
      pending = undefined;
    },
  };
}
