import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import type { PreparedUserProfileIdentity } from "../state/user-profiles.types.js";
import { assertSignInRemains } from "./operator-admission.js";
import type { OperatorRunRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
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
    scopes: intersectOperatorScopes(snapshot.scopes, authority.scopes),
  };
  return Buffer.byteLength(JSON.stringify(source), "utf8") <= MAX_SESSION_OPERATOR_SOURCE_BYTES
    ? source
    : undefined;
}

function nextOperatorSources(
  current: InternalSessionEntry["operatorSources"],
  source: OperatorRunRecoverySnapshot,
): InternalSessionEntry["operatorSources"] {
  const next = Object.fromEntries(
    Object.entries(current ?? {}).filter(([profileId]) => profileId !== source.profileId),
  );
  next[source.profileId] = source;
  const keys = Object.keys(next);
  for (const profileId of keys.slice(0, Math.max(0, keys.length - MAX_SESSION_OPERATOR_SOURCES))) {
    delete next[profileId];
  }
  return next;
}

export async function recordSessionOperatorSource(
  params: SessionTarget & {
    storePath: string;
    authority: AdmittedRunOperatorAuthority | undefined;
    log: { warn: (message: string) => void };
  },
): Promise<void> {
  const source = readRecordableSource(params.authority);
  if (!source) {
    return;
  }
  try {
    const existing = await readSessionEntryReadOnlyInWorker(params);
    const stored = existing?.operatorSources?.[source.profileId];
    if (!existing || JSON.stringify(stored) === JSON.stringify(source)) {
      return;
    }
    await applySessionEntryReplacements({
      agentId: params.agentId,
      storePath: params.storePath,
      sessionKeys: [params.sessionKey],
      update: (entries) => {
        const entry = entries.find((row) => row.sessionKey === params.sessionKey)?.entry;
        if (!entry) {
          return { result: undefined };
        }
        return {
          result: undefined,
          replacements: [
            {
              sessionKey: params.sessionKey,
              entry: {
                ...entry,
                operatorSources: nextOperatorSources(entry.operatorSources, source),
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
