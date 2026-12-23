import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getRuntimeAuthProfileStoreCredentialsRevision } from "./runtime-snapshots.js";
import type { AuthProfileCredential } from "./types.js";

export type SetupRuntimeCredential = {
  source: AuthProfileCredential;
  materialized: AuthProfileCredential;
  credentialsRevision: number;
};

export type SetupSharedCredentialScope = {
  agentDir: string;
  sourceConfig: OpenClawConfig;
  credentialsRevision: number;
  isActive: () => boolean;
};

type SetupCredentialAccess = {
  profileId?: string;
  agentDir?: string;
  isActive: () => boolean;
  runtimeCredential?: SetupRuntimeCredential;
  sharedRead?: Omit<SetupSharedCredentialScope, "agentDir" | "isActive">;
};

const setupCredentialAccess = new AsyncLocalStorage<SetupCredentialAccess>();

export function runOutsideSetupCredentialAccess<T>(run: () => T): T {
  return setupCredentialAccess.exit(run);
}

export function isSetupCredentialAccessible(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
}): boolean {
  if (!params.credential.setup?.replacement) {
    return true;
  }
  const access = setupCredentialAccess.getStore();
  return Boolean(
    access?.isActive() &&
    access.profileId !== undefined &&
    access.profileId === params.profileId &&
    (params.agentDir === undefined || access.agentDir === params.agentDir),
  );
}

export function getSetupCredentialRuntimeProfile(params: {
  profileId: string;
  profile: AuthProfileCredential;
  agentDir?: string;
}): AuthProfileCredential | null | undefined {
  const access = setupCredentialAccess.getStore();
  const runtime = access?.runtimeCredential;
  if (
    !access ||
    !runtime ||
    access.profileId !== params.profileId ||
    access.agentDir !== params.agentDir
  ) {
    return undefined;
  }
  if (
    !access.isActive() ||
    runtime.credentialsRevision !== getRuntimeAuthProfileStoreCredentialsRevision() ||
    !isDeepStrictEqual(runtime.source, params.profile)
  ) {
    return null;
  }
  return structuredClone(runtime.materialized);
}

export function getSetupSharedCredentialScope(
  agentDir?: string,
): SetupSharedCredentialScope | undefined {
  const access = setupCredentialAccess.getStore();
  if (!access?.sharedRead || !agentDir || access.agentDir !== agentDir) {
    return undefined;
  }
  return { agentDir, ...access.sharedRead, isActive: access.isActive };
}

async function runSetupAccess<T>(
  entry: Omit<SetupCredentialAccess, "isActive">,
  guards: { signal?: AbortSignal; isCurrent?: () => boolean },
  run: () => Promise<T>,
): Promise<T> {
  const parent = setupCredentialAccess.getStore();
  let active = true;
  return await setupCredentialAccess.run(
    {
      ...entry,
      isActive: () =>
        active &&
        !guards.signal?.aborted &&
        (guards.isCurrent?.() ?? true) &&
        (!parent || parent.isActive()),
    },
    async () => {
      try {
        return await run();
      } finally {
        active = false;
      }
    },
  );
}

export function withSetupCredentialAccess<T>(
  params: {
    profileId: string;
    agentDir?: string;
    signal?: AbortSignal;
    runtimeCredential?: SetupRuntimeCredential;
  },
  run: () => Promise<T>,
): Promise<T> {
  const parent = setupCredentialAccess.getStore();
  const runtimeCredential = params.runtimeCredential
    ? structuredClone(params.runtimeCredential)
    : parent?.profileId === params.profileId && parent.agentDir === params.agentDir
      ? parent.runtimeCredential
      : undefined;
  return runSetupAccess(
    { profileId: params.profileId, agentDir: params.agentDir, runtimeCredential },
    params,
    run,
  );
}

export function withScopedSharedAuthReadAccess<T>(
  params: {
    agentDir: string;
    sourceConfig: OpenClawConfig;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  },
  run: () => Promise<T>,
): Promise<T> {
  return runSetupAccess(
    {
      agentDir: params.agentDir,
      sharedRead: {
        sourceConfig: params.sourceConfig,
        credentialsRevision: getRuntimeAuthProfileStoreCredentialsRevision(),
      },
    },
    params,
    run,
  );
}
