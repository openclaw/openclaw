import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import {
  executeExistingOpenClawStateRead,
  isArtifactPreservingStateRead,
  getActiveOpenClawStateDatabaseReadSnapshot,
} from "./openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";
import {
  UserChannelIdentityConflictError,
  userChannelIdentitySubject,
  resolveUserChannelAuthorizationPolicy,
  configuredCommandOwnerPolicyFingerprint,
  readConfiguredCommandOwnerPolicy,
} from "./user-channel-identities.js";
import {
  captureUserProfileAuthorityRead,
  emitUserProfilesChanged,
  fenceUserProfileMutationAuthority,
  publishUserProfileAliasChange,
  readUserProfileVersion,
} from "./user-profile-events.js";
import {
  isUserProfileCatalogReady,
  prepareUserProfileCatalog,
  readResidentUserProfileIdentity,
} from "./user-profile-list.js";
import { UserProfileNotFoundError, UserProfileOwnerError } from "./user-profiles-schema.js";
import type {
  UserChannelIdentity,
  UserChannelIdentityLink,
  UserChannelIdentityResult,
  UserChannelIdentitySelector,
  UserChannelIdentityWorkerOperations,
} from "./user-profiles.types.js";

type IdentityOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  signal?: AbortSignal;
};

function captureAuthorityContext(options: IdentityOptions) {
  if (getActiveOpenClawStateDatabaseReadSnapshot(options)) {
    throw new Error("Profile authority requires live state, not a discovery snapshot");
  }
  return captureOpenClawStateWorkerContext(options);
}

function unwrapIdentityResult<T>(result: UserChannelIdentityResult<T>, profileId: string): T {
  if (result.ok) {
    return result.value;
  }
  switch (result.kind) {
    case "conflict":
      throw new UserChannelIdentityConflictError();
    case "not-found":
      throw new UserProfileNotFoundError(profileId);
    case "owner":
      throw new UserProfileOwnerError(result.code);
  }
  result satisfies never;
  throw new Error("Unsupported channel identity result");
}

/** A presentation lookup: the returned profile ID is not an authority lease. */
export async function readCanonicalUserChannelIdentityProfileId(
  identity: UserChannelIdentity,
  options: IdentityOptions = {},
): Promise<string | undefined> {
  const reply = await executeExistingOpenClawStateRead(options, {
    type: "userProfiles.channelIdentity.resolve",
    identity: { ...identity },
  });
  return reply?.linked?.profileId;
}

export async function listCanonicalUserChannelIdentities(
  profileId: string,
  options: IdentityOptions = {},
): Promise<UserChannelIdentityLink[]> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "userProfiles.channelIdentity.list", profileId },
    { signal: options.signal },
  );
  if (!reply) {
    return [];
  }
  return unwrapIdentityResult(reply.result, profileId);
}

type IdentityChange =
  UserChannelIdentityWorkerOperations["userProfiles.channelIdentity.change"]["input"];

async function changeIdentity(
  input: IdentityChange,
  options: IdentityOptions & { assertCurrent?: () => void } = {},
) {
  const captured = structuredClone(input);
  const subject =
    "identity" in captured ? userChannelIdentitySubject(captured.identity) : undefined;
  const assertCurrent = options.assertCurrent;
  const context = captureOpenClawStateWorkerContext(options);
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "userProfiles.channelIdentity.change",
        input: captured,
      }),
    {
      assertCurrent,
      createAdmission: (operation) => {
        let fence: ReturnType<typeof fenceUserProfileMutationAuthority> | undefined;
        let notifyProfiles = false;
        const admission = createSqliteWorkerOperationAdmission((request, grant) => {
          if (
            (request.stage !== "transaction" && request.stage !== "commit") ||
            !isRecord(request.facts) ||
            request.facts.kind !== "channel-identity" ||
            request.facts.action !== captured.action ||
            request.facts.subject !== subject ||
            !Array.isArray(request.facts.profiles) ||
            !request.facts.profiles.every(
              (profileId): profileId is string => typeof profileId === "string",
            ) ||
            !Array.isArray(request.facts.channels) ||
            !request.facts.channels.every(
              (channel): channel is string => typeof channel === "string",
            )
          ) {
            throw new Error("Channel identity mutation requires exact transaction admission");
          }
          context.admission.assertCurrent();
          assertCurrent?.();
          if (request.stage === "commit" && captured.action !== "authorize") {
            const { profiles, channels } = request.facts;
            if (
              !grant(() => {
                notifyProfiles = profiles.length > 0 || channels.length > 0;
                fence = fenceUserProfileMutationAuthority(context.admission, {
                  profiles,
                  identities: [],
                  channels,
                });
              })
            ) {
              // An expired grant cannot commit; release its fence before another attempt.
              fence?.settle(true);
              fence = undefined;
            }
          } else {
            grant();
          }
        });
        void operation.settled.then((settlement) => {
          const committed = admission.committed;
          if (
            notifyProfiles &&
            committed &&
            isRecord(committed.facts) &&
            committed.facts.kind === "channel-identity" &&
            committed.facts.subject === subject
          ) {
            publishUserProfileAliasChange();
            emitUserProfilesChanged();
          }
          fence?.settle(settlement.kind !== "unknown");
        });
        return { admission, nativeLocations: [context.admission.databasePath] };
      },
    },
  );
  return unwrapIdentityResult(result, "profileId" in captured ? captured.profileId : "");
}

export async function changeCanonicalUserChannelIdentity(
  action: "link" | "unlink",
  profileId: string,
  identity: UserChannelIdentity,
  options: IdentityOptions & { assertCurrent?: () => void } = {},
) {
  const result = await changeIdentity({ action, profileId, identity }, options);
  if (result.kind !== "linked" && result.kind !== "unlinked") {
    throw new Error("Unexpected channel identity change");
  }
  return result;
}

export async function publishCanonicalUserChannelPolicy(
  gateway: Parameters<typeof resolveUserChannelAuthorizationPolicy>[0],
  configuredOwners?: readonly (string | number)[],
) {
  await changeIdentity({
    action: "policy",
    policy: resolveUserChannelAuthorizationPolicy(gateway),
    configuredOwnersHash: configuredCommandOwnerPolicyFingerprint(configuredOwners),
  });
}

/** The existing policy publication fence qualifies this read without inventing a person link. */
export async function prepareConfiguredCommandOwnerAuthority(
  owners: readonly (string | number)[] | undefined,
  options: IdentityOptions = {},
) {
  const fingerprint = configuredCommandOwnerPolicyFingerprint(owners);
  if (!fingerprint) {
    return undefined;
  }
  const context = captureAuthorityContext(options);
  const read = await captureUserProfileAuthorityRead(context.admission, "operator.channelPolicy");
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "operator.channelPolicy" },
  );
  context.admission.assertCurrent();
  if (!reply) {
    return undefined;
  }
  const recoveryReference =
    reply.row && readConfiguredCommandOwnerPolicy(JSON.parse(reply.row.value_json), fingerprint);
  if (!recoveryReference) {
    return undefined;
  }
  const isCurrent = read.bind([]);
  if (!isCurrent) {
    throw new Error("Configured command owner policy changed during preparation");
  }
  return { recoveryReference, isCurrent };
}

export async function authorizeCanonicalUserChannelIdentity(
  input: Extract<IdentityChange, { action: "authorize" }>,
  options: IdentityOptions & { assertCurrent: () => void },
) {
  const result = await changeIdentity(input, options);
  if (result.kind !== "authorized") {
    throw new Error("Unexpected channel authorization result");
  }
  return result.reference;
}

/** Qualify worker-read facts against the same physical profile owner's mutation lifetime. */
export async function prepareUserChannelIdentityAuthority(
  identity: UserChannelIdentitySelector,
  options: IdentityOptions = {},
) {
  const capturedIdentity = structuredClone(identity);
  const subject =
    "authorizationId" in capturedIdentity
      ? undefined
      : userChannelIdentitySubject(capturedIdentity);
  const context = captureAuthorityContext(options);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const read = await racePromiseWithAbortSignal(
      () => captureUserProfileAuthorityRead(context.admission, subject),
      options.signal,
    );
    const reply = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.environment },
      {
        type: "userProfiles.channelIdentity.resolve",
        identity: capturedIdentity,
      },
      { signal: options.signal },
    );
    options.signal?.throwIfAborted();
    context.admission.assertCurrent();
    if (!reply) {
      return undefined;
    }
    if (!reply.linked) {
      return undefined;
    }
    const isCurrent = read.bind(
      reply.linked.profileId,
      reply.linked.authorization?.subject ?? subject,
    );
    if (isCurrent) {
      return { linked: reply.linked, isCurrent };
    }
  }
  throw new Error("The profile snapshot could not settle. Retry the channel request");
}

export async function prepareUserProfileRoleAuthority(
  profileId: string,
  options: IdentityOptions & { includeProfile?: boolean } = {},
) {
  return prepareUserProfileAuthority(profileId, options, "authority", options.includeProfile);
}

/** Reuse retained canonical role facts; standalone callers read existing storage off-thread. */
export async function prepareUserProfileRolePolicyAuthority(
  profileId: string,
  options: IdentityOptions = {},
) {
  return prepareUserProfileAuthorityRead(profileId, options, "authority", async (context) => {
    const source = { path: context.admission.databasePath };
    if (isUserProfileCatalogReady(source.path)) {
      const profile = readResidentUserProfileIdentity(profileId, source);
      return (
        profile && {
          profileId: profile.profileId,
          role: profile.role,
          githubLogin: profile.githubLogin ?? null,
          ...(profile.openclawIdAccountIds
            ? { openclawIdAccountIds: profile.openclawIdAccountIds }
            : {}),
        }
      );
    }
    if (isArtifactPreservingStateRead("shared", source.path)) {
      const catalog = await prepareUserProfileCatalog({ ...options, path: source.path });
      try {
        const profile = catalog.readCurrentAuthority(profileId);
        return (
          profile && {
            profileId: profile.profileId,
            role: profile.role,
            githubLogin: profile.githubLogin ?? null,
            ...(profile.openclawIdAccountIds
              ? { openclawIdAccountIds: profile.openclawIdAccountIds }
              : {}),
          }
        );
      } finally {
        catalog.release();
      }
    }
    return runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({ type: "userProfiles.roleAuthority.resolve", input: { profileId } }),
      { existingOnly: true },
    );
  });
}

export async function prepareUserProfileSelectionAuthority(
  profileId: string,
  options: IdentityOptions = {},
) {
  const prepared = await prepareUserProfileAuthority(profileId, options, "identity");
  return prepared && { profileId: prepared.profileId, isCurrent: prepared.isCurrent };
}

async function prepareUserProfileAuthority(
  profileId: string,
  options: IdentityOptions,
  dependency: "authority" | "identity",
  includeProfile?: boolean,
) {
  return prepareUserProfileAuthorityRead(
    profileId,
    options,
    dependency,
    async (context) => {
      const catalog = await prepareUserProfileCatalog({
        ...options,
        path: context.admission.databasePath,
      });
      try {
        return catalog.readCurrentAuthority(profileId, includeProfile);
      } finally {
        catalog.release();
      }
    },
    includeProfile,
  );
}

async function prepareUserProfileAuthorityRead<Profile extends { profileId: string }>(
  profileId: string,
  options: IdentityOptions,
  dependency: "authority" | "identity",
  readProfile: (
    context: ReturnType<typeof captureAuthorityContext>,
  ) => Promise<Profile | undefined>,
  includeProfile?: boolean,
) {
  const context = captureAuthorityContext(options);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const read = await captureUserProfileAuthorityRead(context.admission, undefined, dependency);
    const profileRevision = readUserProfileVersion();
    const profile = await readProfile(context);
    context.admission.assertCurrent();
    if (!profile) {
      return undefined;
    }
    if (includeProfile && profileRevision !== readUserProfileVersion()) {
      continue;
    }
    const sourceProfiles = [profileId, profile.profileId];
    const isCurrent = read.bind(sourceProfiles);
    if (isCurrent) {
      return {
        ...profile,
        isCurrent: includeProfile
          ? () => isCurrent() && profileRevision === readUserProfileVersion()
          : isCurrent,
        readSource: () => {
          read.assertSettled(sourceProfiles);
          return { path: context.admission.databasePath, env: context.environment };
        },
      };
    }
  }
  throw new Error("The profile snapshot could not settle. Retry the administrative request");
}
