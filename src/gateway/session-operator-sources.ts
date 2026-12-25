import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import type { PreparedUserProfileIdentity } from "../state/user-profiles.types.js";
import { isOpenClawIdScheduledPrincipalCurrent } from "./openclaw-id/tunnel-principal.js";
import { assertSignInRemains } from "./operator-admission.js";
import type { OperatorRunRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
import { isScheduledOnlyOperatorAuthority } from "./operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

const MAX_SESSION_OPERATOR_SOURCES = 8;
const MAX_SESSION_OPERATOR_SOURCE_BYTES = 16_384;

type SessionTarget = { agentId: string; sessionKey: string; storePath?: string };

function readRecordableSource(
  authority: AdmittedRunOperatorAuthority | undefined,
): OperatorRunRecoverySnapshot | undefined {
  const snapshot = authority?.recoverySnapshot;
  if (
    !authority ||
    !snapshot ||
    snapshot.profileId !== authority.profileId ||
    authority.profileId === GATEWAY_OWNER_PROFILE_ID
  ) {
    return undefined;
  }
  const source = {
    ...snapshot,
    // Saved automation authority starts nothing outside scheduled admission.
    scopes: isScheduledOnlyOperatorAuthority(authority)
      ? []
      : intersectOperatorScopes(snapshot.scopes, authority.scopes),
  };
  return Buffer.byteLength(JSON.stringify(source), "utf8") <= MAX_SESSION_OPERATOR_SOURCE_BYTES
    ? source
    : undefined;
}

function nextOperatorSources(
  entry: InternalSessionEntry,
  source: OperatorRunRecoverySnapshot,
): InternalSessionEntry["operatorSources"] {
  const next = Object.fromEntries(
    Object.entries(entry.operatorSources ?? {}).filter(
      ([profileId]) => profileId !== source.profileId,
    ),
  );
  next[source.profileId] = source;
  // Session turns run as the owner, so other people's messages never push that source out.
  const ownerId = entry.owner?.actor.id ?? entry.createdActor?.id;
  const keys = Object.keys(next).toSorted(
    (left, right) => Number(left === ownerId) - Number(right === ownerId),
  );
  for (const profileId of keys.slice(0, Math.max(0, keys.length - MAX_SESSION_OPERATOR_SOURCES))) {
    delete next[profileId];
  }
  return next;
}

function isUsableSource(source: OperatorRunRecoverySnapshot): boolean {
  const principal = source.openclawIdPrincipal;
  return (
    !source.participationCeiling &&
    operatorScopeSatisfied("operator.sessions.write", source.scopes) &&
    (!principal || isOpenClawIdScheduledPrincipalCurrent(principal) !== false)
  );
}

export async function recordSessionOperatorSource(
  params: SessionTarget & {
    storePath: string;
    authority: AdmittedRunOperatorAuthority | undefined;
    /** Fills in a missing or unusable source; only a direct message replaces a usable one. */
    keepExisting?: true;
    log: { warn: (message: string) => void };
  },
): Promise<void> {
  const source = readRecordableSource(params.authority);
  if (!source) {
    return;
  }
  const scheduledOnly = isScheduledOnlyOperatorAuthority(params.authority);
  const isSettled = (entry: InternalSessionEntry) => {
    const stored = entry.operatorSources?.[source.profileId];
    return (
      stored !== undefined &&
      (scheduledOnly ||
        (params.keepExisting === true && isUsableSource(stored)) ||
        JSON.stringify(stored) === JSON.stringify(source))
    );
  };
  try {
    const existing = await readSessionEntryReadOnlyInWorker(params);
    if (!existing || isSettled(existing)) {
      return;
    }
    await applySessionEntryReplacements({
      agentId: params.agentId,
      storePath: params.storePath,
      sessionKeys: [params.sessionKey],
      update: (entries) => {
        const entry = entries.find((row) => row.sessionKey === params.sessionKey)?.entry;
        if (!entry || isSettled(entry)) {
          return { result: undefined };
        }
        return {
          result: undefined,
          replacements: [
            {
              sessionKey: params.sessionKey,
              entry: {
                ...entry,
                operatorSources: nextOperatorSources(entry, source),
              },
            },
          ],
        };
      },
    });
  } catch (error) {
    params.log.warn(
      `Could not record operator source for ${params.sessionKey}; session-principal work after restart may need a new message: ${String(error)}`,
    );
  }
}

export async function restoreSessionOperatorSource(
  params: SessionTarget & {
    context: GatewayRequestContext;
    profileId: string;
    identity: PreparedUserProfileIdentity;
    memberOnly?: boolean;
    assertCurrent: () => void;
  },
): Promise<Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker(params, params.assertCurrent).catch(
    (cause: unknown) => {
      throw new Error("Session is unavailable for this principal.", { cause });
    },
  );
  const snapshot = entry?.operatorSources?.[params.profileId];
  if (
    !snapshot ||
    snapshot.profileId !== params.profileId ||
    (params.memberOnly && snapshot.openclawIdPrincipal?.kind !== "member")
  ) {
    await assertSignInRemains(
      params.identity,
      params.context,
      snapshot?.authPolicy?.verifiedIdentity,
    );
    params.assertCurrent();
    return undefined;
  }
  return restoreGatewayQueuedOperatorRecovery({
    agentId: params.agentId,
    source: { kind: "gateway", snapshot },
    context: params.context,
    assertCurrent: params.assertCurrent,
  });
}
