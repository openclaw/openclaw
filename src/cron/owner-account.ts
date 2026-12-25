import type { SessionEntry } from "../config/sessions/types.js";
import { parseUserModelAuthProfileId } from "../state/user-model-account-id.js";
import type { CronStoredJob } from "./types.js";

export function cronOwnerAuthContext(
  job: Pick<CronStoredJob, "ownerProfileId"> | undefined,
  entry: SessionEntry | undefined,
  key: string | undefined,
  configuredProfileId?: string,
) {
  const owner = job?.ownerProfileId;
  if (!owner || !entry || !key) {
    return undefined;
  }
  const belongsToAnother = (id: string | undefined) => {
    const accountOwner = id && parseUserModelAuthProfileId(id)?.ownerProfileId;
    return Boolean(accountOwner && accountOwner !== owner);
  };
  const foreignEntry = belongsToAnother(entry.authProfileOverride);
  const foreignPin = belongsToAnother(configuredProfileId);
  if (!foreignEntry && !foreignPin) {
    return undefined;
  }
  const sessionEntry: SessionEntry = {
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    model: entry.model,
  };
  return {
    ...(foreignPin ? { configuredProfileId: undefined } : {}),
    requesterProfileId: owner,
    isNewSession: true,
    sessionKey: key,
    sessionStore: { [key]: sessionEntry },
    sessionEntry,
    storePath: undefined,
    reader: undefined,
  };
}
