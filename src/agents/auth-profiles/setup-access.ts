import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { serializeAuthProfileCredential } from "./persisted-credential.js";
import { getRuntimeAuthProfileStoreCredentialsRevision } from "./runtime-snapshots.js";
import type { AuthProfileCredential } from "./types.js";

export type SetupRuntimeCredential = {
  source: AuthProfileCredential;
  materialized: AuthProfileCredential;
  credentialsRevision: number;
};

type SetupCredentialAccess = {
  profileId?: string;
  agentDir?: string;
  isActive: () => boolean;
  runtimeCredential?: SetupRuntimeCredential;
  runtimeCredentials?: ReadonlyMap<string, SetupRuntimeCredential>;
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
  if (!access || access.agentDir !== params.agentDir) {
    return undefined;
  }
  const runtime =
    access.profileId === params.profileId
      ? access.runtimeCredential
      : access.runtimeCredentials?.get(params.profileId);
  if (!runtime) {
    return undefined;
  }
  if (
    !access.isActive() ||
    runtime.credentialsRevision !== getRuntimeAuthProfileStoreCredentialsRevision() ||
    !isDeepStrictEqual(
      serializeAuthProfileCredential(runtime.source),
      serializeAuthProfileCredential(params.profile),
    )
  ) {
    return null;
  }
  return structuredClone(runtime.materialized);
}

async function runWithSetupCredentialAccess<T>(
  params: {
    profileId?: string;
    agentDir?: string;
    signal?: AbortSignal;
    runtimeCredential?: SetupRuntimeCredential;
    runtimeCredentials?: ReadonlyMap<string, SetupRuntimeCredential>;
  },
  run: () => Promise<T>,
): Promise<T> {
  const parent = setupCredentialAccess.getStore();
  let active = true;
  return await setupCredentialAccess.run(
    {
      profileId: params.profileId,
      agentDir: params.agentDir,
      runtimeCredential: params.runtimeCredential,
      runtimeCredentials: params.runtimeCredentials,
      isActive: () => active && !params.signal?.aborted && (!parent || parent.isActive()),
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

export async function withSetupCredentialAccess<T>(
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
  return await runWithSetupCredentialAccess(
    {
      profileId: params.profileId,
      agentDir: params.agentDir,
      signal: params.signal,
      runtimeCredential,
    },
    run,
  );
}

export async function withScopedSetupRuntimeCredentials<T>(
  params: {
    agentDir: string;
    signal?: AbortSignal;
    credentials: ReadonlyMap<string, SetupRuntimeCredential>;
  },
  run: () => Promise<T>,
): Promise<T> {
  if (params.credentials.size === 0) {
    return await run();
  }
  return await runWithSetupCredentialAccess(
    {
      agentDir: params.agentDir,
      signal: params.signal,
      runtimeCredentials: new Map(
        Array.from(params.credentials, ([profileId, credential]) => [
          profileId,
          structuredClone(credential),
        ]),
      ),
    },
    run,
  );
}
