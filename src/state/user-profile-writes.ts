import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../infra/sqlite-worker-operation-settlement.js";
import { prepareCommandOrder } from "../plugin-state/plugin-state-command-lifecycle.js";
import {
  beginPluginStatePublication,
  withPluginStatePublication,
} from "../plugin-state/plugin-state-publication.js";
import { preparePluginStateReceiptInput } from "../plugin-state/plugin-state-receipt-input.js";
import type { PreparedCorePluginStateReplacement } from "../plugin-state/plugin-state-store.js";
import type { OpenClawStateDatabaseReadAdmission } from "./openclaw-state-db-async-lifecycle.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import { resolveDatabasePath } from "./openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";
import { publishUserGitHubConnectionCommit } from "./user-github-connection-events.js";
import {
  afterUserPreferenceOperationSettled,
  beginUserPreferenceMutation,
  waitForUserPreferenceReadPermits,
} from "./user-preferences-publication.js";
import { normalizeProfileEmail } from "./user-profile-email.kernel.js";
import {
  emitUserProfilesChanged,
  fenceUserProfileModelAccountLinks,
  fenceUserProfileMutationAuthority,
  publishUserProfileAliasChange,
} from "./user-profile-events.js";
import {
  readResidentGatewayOwnerProfile,
  readResidentUserProfileForEmail,
  retainUserProfileMutationPublication,
} from "./user-profile-list.js";
import {
  isUserProfileMutationPublication,
  type UserProfileMutationPublication,
} from "./user-profile-mutation.js";
import type { OpenClawIdProfileRoleAssignment } from "./user-profile-openclaw-id.types.js";
import type { UserProfileWriteResult } from "./user-profile-writes.worker.js";
import {
  UserProfileMergeError,
  UserProfileNotFoundError,
  UserProfileOwnerError,
} from "./user-profiles-schema.js";
import { classifyTailscaleLogin } from "./user-profiles-tailscale-login.js";
import type { UserProfile } from "./user-profiles.types.js";
import type { UserProfileWriteOperations } from "./user-profiles.worker.js";

export type UserProfileRoleChange = {
  profileId: string;
  previousRole: string | null;
  role: string | null;
};
export type { OpenClawIdProfileRoleAssignment } from "./user-profile-openclaw-id.types.js";

type ProfileWriteOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  assertCurrent?: () => void;
};

function unwrap<T>(result: UserProfileWriteResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  if (result.kind === "not-found") {
    throw new UserProfileNotFoundError(result.profileId);
  }
  if (result.kind === "merge") {
    throw new UserProfileMergeError(result.message);
  }
  throw new UserProfileOwnerError(result.code);
}

function fenceProfilePublication(
  admission: OpenClawStateDatabaseReadAdmission,
  { changes, after }: UserProfileMutationPublication,
) {
  const profile = fenceUserProfileMutationAuthority(admission, changes);
  if (!changes.identities.length) {
    return profile;
  }
  const targets = new Set(after.flatMap(([, row]) => (row?.merged_into ? [row.merged_into] : [])));
  const links = Array.from(targets, (id) => fenceUserProfileModelAccountLinks(admission, id));
  return {
    settle(known: boolean) {
      profile.settle(known);
      for (const link of links) {
        link.settle(known);
      }
    },
  };
}

async function write<Key extends keyof UserProfileWriteOperations>(
  type: Key,
  input: UserProfileWriteOperations[Key]["input"],
  options: ProfileWriteOptions,
  onCommitted?: (publication: UserProfileMutationPublication) => void,
  coreState?: PreparedCorePluginStateReplacement,
): Promise<UserProfileWriteOperations[Key]["output"]> {
  const context = coreState?.context ?? captureOpenClawStateWorkerContext(options);
  const assertCurrent = options.assertCurrent;
  let publicationSettled: Promise<void> | undefined;
  let retained: RetainedWorkerTransactionAdmission | undefined;
  const coreCommand =
    coreState && ({ type: "pluginState.replace", input: coreState.input } as const);
  let coreOrder: ReturnType<typeof prepareCommandOrder>;
  let corePublication: ReturnType<typeof beginPluginStatePublication> | undefined;
  const movesPreferences =
    type === "userProfiles.merge" ||
    type === "userProfiles.linkEmail" ||
    type === "userProfiles.syncGitHub";
  const finishPreferences = movesPreferences
    ? beginUserPreferenceMutation(context.admission)
    : undefined;
  try {
    if (coreCommand) {
      coreOrder = prepareCommandOrder(context.admission.coordinationKey, coreCommand);
      corePublication = beginPluginStatePublication(
        () => context.admission.identity.key,
        context.assertPublicationCurrent ?? context.admission.assertCurrent,
        coreCommand.input,
      );
      if (coreOrder?.ready) {
        await coreOrder.ready;
        assertCurrent?.();
      }
    }
    if (movesPreferences) {
      await waitForUserPreferenceReadPermits(context.admission);
    }
    return await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type, input }),
      {
        assertCurrent,
        createAdmission: (operation) => {
          retained = operation;
          const pending = new Map<
            number,
            {
              facts: UserProfileMutationPublication;
              publication: ReturnType<typeof retainUserProfileMutationPublication>;
              fence: ReturnType<typeof fenceProfilePublication>;
              granted: boolean;
              published: boolean;
            }
          >();
          const publishCommitted = () => {
            const receipt = admission.committed?.facts;
            if (receipt === undefined) {
              return;
            }
            if (
              !isRecord(receipt) ||
              receipt.kind !== "user-profile-commits" ||
              !Array.isArray(receipt.publications) ||
              receipt.publications.length === 0 ||
              !receipt.publications.every(isUserProfileMutationPublication)
            ) {
              throw new Error("Profile mutation returned an invalid commit receipt");
            }
            for (const [index, facts] of receipt.publications.entries()) {
              const entry = pending.get(facts.sequence);
              if (
                !entry ||
                facts.sequence !== index + 1 ||
                !isDeepStrictEqual(entry.facts, facts)
              ) {
                throw new Error("Profile mutation receipt changed its prepared publication");
              }
              if (entry.published) {
                continue;
              }
              entry.publication.reconcile(facts.after, facts.emailBindings, () => {
                if (facts.changes.identities.length || facts.changes.channels.length) {
                  publishUserProfileAliasChange();
                }
                entry.published = true;
                entry.fence.settle(true);
                if (facts.githubConnections) {
                  publishUserGitHubConnectionCommit(
                    context.admission.databasePath,
                    facts.githubConnections,
                  );
                }
                onCommitted?.(facts);
              });
              if (
                facts.changes.profiles.length &&
                facts.emailBindings.length === 0 &&
                isDeepStrictEqual(facts.before, facts.after)
              ) {
                emitUserProfilesChanged();
              }
            }
          };
          const admission = createSqliteWorkerOperationAdmission((request, grant) => {
            publishCommitted();
            context.admission.assertCurrent();
            assertCurrent?.();
            if (
              request.stage === "transaction" &&
              isRecord(request.facts) &&
              request.facts.kind === "user-profile-write" &&
              request.facts.operation === type
            ) {
              grant();
              return;
            }
            if (request.stage !== "commit" || !isUserProfileMutationPublication(request.facts)) {
              throw new Error(
                "Profile mutation requires its exact transaction and commit admission",
              );
            }
            const facts = request.facts;
            const publication = retainUserProfileMutationPublication(
              context.admission.identity,
              facts.before,
              facts.emailBindings,
            );
            const fence = fenceProfilePublication(context.admission, facts);
            const entry = { facts, publication, fence, granted: false, published: false };
            pending.set(facts.sequence, entry);
            entry.granted = grant();
          });
          publicationSettled = operation.settled.then((settlement) => {
            let receiptsValid = false;
            try {
              publishCommitted();
              receiptsValid = true;
            } finally {
              for (const entry of pending.values()) {
                const known =
                  entry.published ||
                  !entry.granted ||
                  (receiptsValid && settlement.kind === "completed");
                if (!entry.published && entry.granted) {
                  if (known) {
                    entry.publication.reconcile(entry.facts.before, [], () =>
                      entry.fence.settle(true),
                    );
                  } else {
                    entry.publication.invalidate(() => entry.fence.settle(false));
                  }
                }
                entry.fence.settle(known);
                entry.publication.release();
              }
            }
          });
          void publicationSettled.catch(() => undefined);
          const owner = { admission, nativeLocations: [context.admission.databasePath] };
          return coreCommand
            ? withPluginStatePublication(
                () => owner,
                context,
                preparePluginStateReceiptInput(coreCommand),
                undefined,
                coreCommand.input,
                undefined,
                (facts) => (isRecord(facts) ? facts.pluginState : undefined),
              )(operation)
            : owner;
        },
      },
    );
  } finally {
    try {
      await publicationSettled;
    } finally {
      try {
        if (retained && finishPreferences) {
          afterUserPreferenceOperationSettled(retained, finishPreferences);
        } else {
          finishPreferences?.();
        }
      } finally {
        try {
          corePublication?.finish(
            retained && (await retained.settled).kind === "unknown" ? "unknown" : "completed",
          );
        } finally {
          coreOrder?.finish?.();
        }
      }
    }
  }
}

export async function setCanonicalUserProfileRole(
  profileId: string,
  role: string | null,
  options: ProfileWriteOptions & {
    onCommitted?: (profileId: string) => void;
    onRoleChanged?: (change: UserProfileRoleChange) => void;
  } = {},
) {
  const onCommitted = options.onCommitted;
  return unwrap(
    await write("userProfiles.setRole", { profileId, role }, options, (publication) =>
      publishRoleChanges(publication, onCommitted, options.onRoleChanged),
    ),
  );
}

function publishRoleChanges(
  publication: UserProfileMutationPublication,
  onCommitted?: (profileId: string) => void,
  onRoleChanged?: (change: UserProfileRoleChange) => void,
  onRoleCommitted?: (change: UserProfileRoleChange) => void,
) {
  for (const id of publication.changes.profiles) {
    onCommitted?.(id);
  }
  const before = new Map(publication.before);
  for (const [id, row] of publication.after) {
    const previousRole = before.get(id)?.role ?? null;
    const change = { profileId: id, previousRole, role: row?.role ?? null };
    onRoleCommitted?.(change);
    if (previousRole !== change.role) {
      onRoleChanged?.(change);
    }
  }
}

export async function setCanonicalUserProfileRolesWithCoreState(
  replacement: PreparedCorePluginStateReplacement,
  roles: readonly OpenClawIdProfileRoleAssignment[],
  options: Pick<ProfileWriteOptions, "assertCurrent"> & {
    onCommitted?: () => void;
    onRoleCommitted?: (change: UserProfileRoleChange) => void;
  } = {},
): Promise<void> {
  unwrap(
    await write(
      "userProfiles.setOpenClawIdRolesAndReplaceCoreState",
      { replacement: replacement.input, roles },
      options,
      (publication) => {
        publishRoleChanges(publication, undefined, undefined, options.onRoleCommitted);
        options.onCommitted?.();
      },
      replacement,
    ),
  );
}
export async function setCanonicalUserProfileDisplayName(
  profileId: string,
  name: string | null,
  options: ProfileWriteOptions & { onDisplayNameChanged?: (profileId: string) => void } = {},
) {
  const onChanged = options.onDisplayNameChanged;
  return unwrap(
    await write(
      "userProfiles.setDisplayName",
      { profileId, name },
      options,
      onChanged &&
        ((publication) => {
          const before = new Map(publication.before);
          for (const [id, row] of publication.after) {
            const previous = before.get(id);
            if (row && previous && row.display_name !== previous.display_name) {
              onChanged(id);
            }
          }
        }),
    ),
  );
}
export async function setCanonicalUserProfileAvatar(
  profileId: string,
  bytes: Uint8Array,
  mime: string,
  options: ProfileWriteOptions = {},
) {
  return unwrap(await write("userProfiles.setAvatar", { profileId, bytes, mime }, options));
}
export async function linkCanonicalUserProfileEmail(
  email: string,
  targetProfileId: string,
  options: ProfileWriteOptions & { onProfilesRetired?: (profileIds: string[]) => void } = {},
) {
  return unwrap(
    await write("userProfiles.linkEmail", { email, targetProfileId }, options, (publication) =>
      publishRetiredProfiles(publication, options.onProfilesRetired),
    ),
  );
}

function publishRetiredProfiles(
  publication: UserProfileMutationPublication,
  onRetired: ((profileIds: string[]) => void) | undefined,
) {
  const before = new Map(publication.before);
  const retired = publication.after.flatMap(([id, row]) =>
    before.get(id) && !before.get(id)?.merged_into && row?.merged_into ? [id] : [],
  );
  if (retired.length) {
    onRetired?.(retired);
  }
}
export async function mergeCanonicalUserProfiles(
  sourceProfileId: string,
  targetProfileId: string,
  options: ProfileWriteOptions & {
    onCommitted?: (profileIds: string[]) => void;
    onProfilesRetired?: (profileIds: string[]) => void;
  } = {},
) {
  return unwrap(
    await write(
      "userProfiles.merge",
      { sourceProfileId, targetProfileId },
      options,
      (publication) => {
        publishRetiredProfiles(publication, options.onProfilesRetired);
        if (publication.changes.profiles.length) {
          options.onCommitted?.(publication.changes.profiles);
        }
      },
    ),
  );
}
export async function ensureCanonicalUserProfileForEmail(
  email: string,
  options: ProfileWriteOptions & { expectedGitHubAccountId?: number } = {},
) {
  const { expectedGitHubAccountId, ...writeOptions } = options;
  const normalized = normalizeProfileEmail(email);
  if (expectedGitHubAccountId === undefined) {
    const profile = readResidentUserProfileForEmail(normalized, resolveDatabasePath(options));
    if (profile) {
      options.assertCurrent?.();
      return profile;
    }
  }
  return unwrap(
    await write(
      "userProfiles.ensureEmail",
      { email: normalized, expectedGitHubAccountId },
      writeOptions,
    ),
  );
}
export async function ensureCanonicalEnterpriseGitHubProfile(
  principal: string,
  name: string,
  options: ProfileWriteOptions,
  verifiedMetadata: { login: string; email?: string },
) {
  return unwrap(
    await write(
      "userProfiles.ensureEnterpriseGitHub",
      { principal, name, verifiedMetadata },
      options,
    ),
  );
}
export async function ensureCanonicalUserProfileForTailscaleIdentity(
  identity: UserProfileWriteOperations["userProfiles.ensureTailscale"]["input"],
  options: ProfileWriteOptions = {},
) {
  const login = classifyTailscaleLogin(identity.login);
  if (login.kind === "email") {
    const profile = readResidentUserProfileForEmail(
      normalizeProfileEmail(login.email),
      resolveDatabasePath(options),
    );
    if (profile && (profile.displayName?.trim() || !identity.name?.trim())) {
      options.assertCurrent?.();
      return profile;
    }
  }
  return unwrap(await write("userProfiles.ensureTailscale", identity, options));
}

export async function ensureCanonicalUserProfileForOpenClawIdIdentity(
  input: UserProfileWriteOperations["userProfiles.ensureOpenClawId"]["input"],
  options: ProfileWriteOptions = {},
): Promise<UserProfile> {
  return unwrap(await write("userProfiles.ensureOpenClawId", input, options));
}

export async function ensureCanonicalOpenClawIdInvitePlaceholder(
  input: UserProfileWriteOperations["userProfiles.ensureOpenClawIdInvitePlaceholder"]["input"],
  options: ProfileWriteOptions & { onCommitted?: (profileId: string) => void } = {},
): Promise<UserProfile> {
  const onCommitted = options.onCommitted;
  return unwrap(
    await write("userProfiles.ensureOpenClawIdInvitePlaceholder", input, options, (publication) => {
      for (const id of publication.changes.profiles) {
        onCommitted?.(id);
      }
    }),
  );
}

export async function deleteCanonicalOpenClawIdInvitePlaceholders(
  input: UserProfileWriteOperations["userProfiles.deleteOpenClawIdInvitePlaceholders"]["input"],
  options: ProfileWriteOptions & { onCommitted?: (profileId: string) => void } = {},
): Promise<string[]> {
  const onCommitted = options.onCommitted;
  return unwrap(
    await write(
      "userProfiles.deleteOpenClawIdInvitePlaceholders",
      input,
      options,
      (publication) => {
        for (const id of publication.changes.profiles) {
          onCommitted?.(id);
        }
      },
    ),
  );
}

export async function linkCanonicalOpenClawIdUserProfile(
  input: UserProfileWriteOperations["userProfiles.linkOpenClawId"]["input"],
  options: ProfileWriteOptions = {},
) {
  return unwrap(await write("userProfiles.linkOpenClawId", input, options));
}

export async function unlinkCanonicalOpenClawIdUserProfile(
  input: UserProfileWriteOperations["userProfiles.unlinkOpenClawId"]["input"],
  options: ProfileWriteOptions = {},
) {
  return unwrap(await write("userProfiles.unlinkOpenClawId", input, options));
}

export async function ensureCanonicalDelegatedUserProfile(
  input: UserProfileWriteOperations["userProfiles.ensureDelegated"]["input"],
  options: ProfileWriteOptions = {},
): Promise<UserProfile> {
  return unwrap(await write("userProfiles.ensureDelegated", input, options));
}
export async function syncCanonicalGitHubIdentity(
  input: UserProfileWriteOperations["userProfiles.syncGitHub"]["input"],
  options: ProfileWriteOptions = {},
) {
  return unwrap(await write("userProfiles.syncGitHub", input, options));
}
export async function createCanonicalUserProfile(
  displayName: string,
  options: ProfileWriteOptions,
) {
  return unwrap(await write("userProfiles.create", { displayName }, options));
}

export async function ensureCanonicalGatewayOwnerProfile(
  displayName: string | null | (() => Promise<string | null>),
  options: ProfileWriteOptions = {},
): Promise<UserProfile> {
  const owner = readResidentGatewayOwnerProfile(resolveDatabasePath(options));
  if (
    owner &&
    (owner.displayName?.trim() || (typeof displayName !== "function" && !displayName?.trim()))
  ) {
    options.assertCurrent?.();
    return owner;
  }
  if (typeof displayName === "function") {
    return ensureCanonicalGatewayOwnerProfile(await displayName(), options);
  }
  return unwrap(await write("userProfiles.ensureOwner", { displayName }, options));
}
