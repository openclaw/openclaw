import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { getRegisteredAgentHarness } from "../agents/harness/registry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { parseUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { isDetachedCronSessionTarget } from "./session-target.js";
import type { CronStoredJob } from "./types.js";

export async function readCronOwnerApprovedAccount(
  job: Pick<CronStoredJob, "runtimeAuthority" | "ownerProfileId" | "sessionTarget">,
): Promise<string | undefined> {
  const authority = job.runtimeAuthority;
  if (!authority || !job.ownerProfileId || !isDetachedCronSessionTarget(job.sessionTarget)) {
    return undefined;
  }
  const harness = getRegisteredAgentHarness(authority.runtimeId)?.harness;
  const profileId = await harness?.resolveScheduledAuthProfileId?.(authority);
  return profileId && parseUserModelAuthProfileId(profileId)?.ownerProfileId === job.ownerProfileId
    ? profileId
    : undefined;
}

export function transferredCronAuthContext(
  job:
    | Pick<CronStoredJob, "useTransferredOwnerAccount" | "ownerProfileId" | "operatorSource">
    | undefined,
  authority: AdmittedRunOperatorAuthority | undefined,
  entry: SessionEntry | undefined,
  key: string | undefined,
  configuredProfileId?: string,
) {
  if (!job?.useTransferredOwnerAccount) {
    return undefined;
  }
  const id = authority?.canonicalIdentity?.profileId;
  if (
    !id ||
    id !== job.ownerProfileId ||
    job.operatorSource?.source.snapshot.profileId !== id ||
    !entry ||
    !key
  ) {
    throw new Error("The receiving owner's authorized account is unavailable for this automation.");
  }
  const sessionEntry: SessionEntry = {
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    model: entry.model,
  };
  const pinnedOwner =
    configuredProfileId && parseUserModelAuthProfileId(configuredProfileId)?.ownerProfileId;
  return {
    ...(pinnedOwner && pinnedOwner !== id ? { configuredProfileId: undefined } : {}),
    requesterProfileId: id,
    isNewSession: true,
    sessionKey: key,
    sessionStore: { [key]: sessionEntry },
    sessionEntry,
    storePath: undefined,
    reader: undefined,
  };
}
