import { pruneMapToMaxSize } from "../infra/map-size.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import { captureOpenClawStateReadWorkerContext } from "./openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import { captureUserProfileModelAccountLinksAuthority } from "./user-profile-events.js";

export type UserProfileAuthLink = { provider: string; authProfileId: string; updatedAt: number };

type AuthLinkRead = {
  links: UserProfileAuthLink[];
  authority: ReturnType<typeof captureUserProfileModelAccountLinksAuthority>;
};
type AuthLinkReadOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  context?: OpenClawStateWorkerContext;
};
const userProfileAuthLinks = new Map<string, AuthLinkRead>();

/** The profile writer's receipts invalidate links shared by Gateway readers. */
function copyAuthLinkRead({ links, authority }: AuthLinkRead) {
  return { links: links.map((link) => ({ ...link })), isCurrent: authority.selectionCurrent };
}

export async function readUserProfileAuthLinksAsync(
  profileId: string,
  options: AuthLinkReadOptions = {},
): Promise<{ links: UserProfileAuthLink[]; isCurrent: () => boolean }> {
  const context = options.context ?? captureOpenClawStateReadWorkerContext(options);
  const key = JSON.stringify([context.admission.databasePath, profileId]);
  const cached = userProfileAuthLinks.get(key);
  if (cached?.authority()) {
    return copyAuthLinkRead(cached);
  }
  const authority = captureUserProfileModelAccountLinksAuthority(context.admission, profileId);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "userModelAccounts.links", profileId },
    { context, current: true, preferIndependentWarmRead: true },
  );
  context.admission.assertCurrent();
  const entry = { links: reply?.links ?? [], authority };
  userProfileAuthLinks.set(key, entry);
  pruneMapToMaxSize(userProfileAuthLinks, 512);
  return copyAuthLinkRead(entry);
}

export async function listUserProfileAuthLinksAsync(
  profileId: string,
  options: AuthLinkReadOptions = {},
): Promise<UserProfileAuthLink[]> {
  return (await readUserProfileAuthLinksAsync(profileId, options)).links;
}
