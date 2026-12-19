import { readConfigMachineState } from "../../state/config-machine-state.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  getPreparedSharedAuthStoreOwnership,
  noteCommittedSharedAuthStoreOwnership,
  parseSharedAuthStoreOwnership,
  resolveSharedAuthStorePath,
  sharedAuthStoreTarget,
  SHARED_AUTH_STORE_STATE_KEY,
} from "./path-resolve.js";
import { AuthProfileStoreUnreadableError } from "./store-unreadable-error.js";
import type { SharedAuthStoreOwnership } from "./types.js";

export function inspectSharedAuthStoreOwnership(
  env: NodeJS.ProcessEnv = process.env,
  mapReadError?: (error: unknown) => Error,
): SharedAuthStoreOwnership {
  return parseSharedAuthStoreOwnership(
    readConfigMachineState<unknown>(
      SHARED_AUTH_STORE_STATE_KEY,
      { env },
      { artifactPreservingReadOnly: true, mapReadError },
    ),
  );
}

export function inspectSharedAuthStoreDatabaseTarget(env: NodeJS.ProcessEnv) {
  const ownership = inspectSharedAuthStoreOwnership(
    env,
    (cause) => new AuthProfileStoreUnreadableError(resolveOpenClawStateSqlitePath(env), { cause }),
  );
  return sharedAuthStoreTarget(ownership, env);
}

export function prepareSharedAuthStoreOwnershipForNative(
  env: NodeJS.ProcessEnv = process.env,
): SharedAuthStoreOwnership {
  const cached = getPreparedSharedAuthStoreOwnership(env);
  if (cached) {
    return cached;
  }
  const ownership = parseSharedAuthStoreOwnership(
    readConfigMachineState<unknown>(SHARED_AUTH_STORE_STATE_KEY, { env }),
  );
  noteCommittedSharedAuthStoreOwnership(ownership, env);
  return ownership;
}

export function resolveNativeSharedAuthStorePath(env: NodeJS.ProcessEnv = process.env): string {
  prepareSharedAuthStoreOwnershipForNative(env);
  return resolveSharedAuthStorePath(env);
}
