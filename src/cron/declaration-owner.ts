import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { parseAgentSessionKey, toAgentStoreSessionKey } from "../routing/session-key.js";
import type { CronJob } from "./types.js";

type DeclarationOwner = { agentId?: string; sessionKey?: string; accountId?: string };

const SESSION_PR_DECLARATION_KEY = /^session-pr:v1:[a-f0-9]{64}:(?:autoFix|autoMerge|autoArchive)$/;

export function cronDeclarationMatchesConversation(
  job: Pick<CronJob, "owner" | "declarationKey">,
  owner: DeclarationOwner & { sessionKey: string },
): boolean {
  return SESSION_PR_DECLARATION_KEY.test(job.declarationKey ?? "")
    ? cronDeclarationInSession(job, owner)
    : cronDeclarationOwnedBy(job, owner);
}

export function cronDeclarationOwnedBy(
  job: Pick<CronJob, "owner">,
  owner: DeclarationOwner & { sessionKey: string },
): boolean {
  return (
    cronDeclarationInSession(job, owner) &&
    (job.owner?.accountId ?? DEFAULT_ACCOUNT_ID) === (owner.accountId ?? DEFAULT_ACCOUNT_ID)
  );
}

function cronDeclarationInSession(
  job: Pick<CronJob, "owner">,
  owner: DeclarationOwner & { sessionKey: string },
): boolean {
  const stored = job.owner ? canonicalOwner(job.owner) : undefined;
  const requested = canonicalOwner(owner);
  return (
    stored !== undefined &&
    requested !== undefined &&
    stored.sessionKey === requested.sessionKey &&
    (requested.agentId === undefined || stored.agentId === requested.agentId)
  );
}

function canonicalOwner(owner: DeclarationOwner) {
  const sessionKey = owner.sessionKey?.trim();
  if (!sessionKey) {
    return undefined;
  }
  const agentId = owner.agentId ?? parseAgentSessionKey(sessionKey)?.agentId;
  return {
    agentId,
    sessionKey: agentId ? toAgentStoreSessionKey({ agentId, requestKey: sessionKey }) : sessionKey,
  };
}
