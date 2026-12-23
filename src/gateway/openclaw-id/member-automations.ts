import { isDeepStrictEqual } from "node:util";
import { runtimeConfigPublication } from "../../config/runtime-config-publication.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { cronJobsOwnedBy } from "../../cron/human-owner.js";
import { listCanonicalUserChannelIdentities } from "../../state/user-channel-identity-operations.js";
import { readUserProfileAliasRevision } from "../../state/user-profile-events.js";
import { prepareUserProfileIdentity } from "../../state/user-profile-list.js";
import type { PreparedUserProfileIdentity } from "../../state/user-profiles.types.js";
import { readChannelAccountSignIn } from "../channel-account-sign-in.js";
import { readOtherSignIn } from "../operator-admission.js";
import type { MemberRemoval, RemoveMemberAutomations, StoredClaw } from "./claw-store.js";
import type { ResetScheduler } from "./client-trust.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";

const SIGN_IN_CHANGED = "This person's sign-in options changed. Review them, then try again.";

export type MemberRemovalImpact = {
  /** Null when the automations have not loaded. */
  automations: number | null;
  keepsAccess: boolean;
};

function remainingAccounts(record: StoredClaw | undefined, removed: string): Set<string> {
  const accounts = new Set([
    ...Object.keys(record?.authority?.members ?? {}),
    ...(record?.client_trust?.subjects ?? []).map((s) => s.registration.accountId),
  ]);
  accounts.delete(removed);
  const owner =
    record?.client_trust?.publicBinding?.accountId ?? record?.discovery.owner_account_id;
  if (owner) {
    accounts.add(owner);
  }
  return accounts;
}

async function describeSignIn(
  identity: PreparedUserProfileIdentity,
  record: StoredClaw | undefined,
  accountId: string,
) {
  const { profile, aliases } = identity.readCurrentFacts();
  const remaining = remainingAccounts(record, accountId);
  return {
    profileIds: aliases,
    keepsAccess:
      profile.openclawIdAccountIds?.some((id) => remaining.has(id)) ||
      (await readOtherSignIn(
        profile,
        { getRuntimeConfig: () => getRuntimeConfigSnapshot() ?? {} },
        undefined,
      )) !== "unavailable",
  };
}

async function describePerson(
  record: StoredClaw | undefined,
  accountId: string,
  profileId: string,
) {
  const identity = await prepareUserProfileIdentity(profileId);
  try {
    return await describeSignIn(identity, record, accountId);
  } finally {
    identity.release();
  }
}

/** Refuses the deletion when anything that could give the person another way in has changed. */
function captureSignInGuard(identity: PreparedUserProfileIdentity) {
  const read = () => ({
    facts: identity.readCurrentFacts(),
    aliasRevision: readUserProfileAliasRevision(),
  });
  const captured = read();
  const config = runtimeConfigPublication.current;
  return () => {
    if (runtimeConfigPublication.current !== config || !isDeepStrictEqual(read(), captured)) {
      throw new Error(SIGN_IN_CHANGED);
    }
  };
}

export function createMemberAutomations(
  profiles: Pick<OpenClawIdMemberProfiles, "read">,
  scheduler: (() => ResetScheduler | undefined) | undefined,
) {
  return {
    async describeRemoval(
      this: void,
      record: StoredClaw | undefined,
      accountIds: readonly string[],
    ): Promise<Record<string, MemberRemovalImpact>> {
      if (!scheduler) {
        return {};
      }
      const linked = Object.entries(await profiles.read(accountIds));
      return Object.fromEntries(
        await Promise.all(
          linked.map(async ([accountId, { id }]) => {
            const { profileIds, keepsAccess } = await describePerson(record, accountId, id);
            const jobs = scheduler()?.getLoadedJobs?.();
            return [
              accountId,
              { keepsAccess, automations: jobs ? cronJobsOwnedBy(jobs, profileIds).length : null },
            ] as const;
          }),
        ),
      );
    },

    /** Undefined when the person keeps another way in, so their automations stay. */
    async prepareRemoval(
      record: StoredClaw | undefined,
      removal: MemberRemoval,
    ): Promise<RemoveMemberAutomations | undefined> {
      if (!scheduler) {
        return undefined;
      }
      const { accountId } = removal;
      const profileId = (await profiles.read([accountId]))[accountId]?.id;
      if (!profileId) {
        return undefined;
      }
      if ((await describePerson(record, accountId, profileId)).keepsAccess) {
        return undefined;
      }
      return async (membership, options) => {
        const cron = scheduler();
        if (!cron?.removeOwnedJobs) {
          throw new Error("Automations are still starting. Try removing this person again.");
        }
        const identity = await prepareUserProfileIdentity(profileId);
        try {
          const assertSignInCurrent = captureSignInGuard(identity);
          const { profileIds, keepsAccess } = await describeSignIn(identity, record, accountId);
          const config = getRuntimeConfigSnapshot() ?? {};
          const chats = await listCanonicalUserChannelIdentities(
            identity.readCurrentFacts().profile.profileId,
          );
          const assertChatsUnavailable = () => {
            if (
              chats.some(
                (chat) =>
                  readChannelAccountSignIn(
                    config,
                    chat.identity.channelId,
                    chat.identity.accountId,
                  ) !== "unavailable",
              )
            ) {
              throw new Error(SIGN_IN_CHANGED);
            }
          };
          if (keepsAccess) {
            throw new Error("This person now has another way to sign in. Try removing them again.");
          }
          await cron.removeOwnedJobs(profileIds, membership.input, {
            ...options,
            assertCurrent() {
              assertSignInCurrent();
              assertChatsUnavailable();
              options.assertCurrent?.();
            },
            onStopping: (unconfirmed) => {
              removal.unconfirmedStops = unconfirmed;
            },
          });
        } finally {
          identity.release();
        }
      };
    },
  };
}
