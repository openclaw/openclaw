import { isDeepStrictEqual } from "node:util";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  canReadSessionAccess,
  resolveSessionAccess,
} from "../../config/sessions/session-access.js";
import { resolveSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-admitted-read.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { chatRef, type ChatRef } from "../../sessions/chat-ref.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import {
  listResidentUserProfileDisplayFacts,
  readResidentUserProfileAliases,
  readResidentUserProfileId,
} from "../../state/user-profile-list.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { prepareSessionCreatorProfile } from "../session-creator.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import type { GatewayRequestContext } from "./types.js";

export type CommittedAudienceChange = {
  context: GatewayRequestContext;
  cfg: OpenClawConfig;
  previousConfig?: OpenClawConfig;
  session: ChatRef & { sessionId: string; lifecycleRevision?: string };
  before: SessionEntry;
  after: SessionEntry;
};

// Skip pure expansions before retaining Gateway work. The Stop path still
// checks actual access, including creator identity and aliases, for each requester.
export function hasNamedAudienceReduction(change: CommittedAudienceChange): boolean {
  const { cfg, session, before, after } = change;
  const next = resolveSessionAccess(cfg, session.sessionKey, after);
  if (!next || next.mode === "unrestricted") {
    return false;
  }
  const previous = resolveSessionAccess(change.previousConfig ?? cfg, session.sessionKey, before);
  if (!previous || previous.mode === "unrestricted") {
    return true;
  }
  if (previous.mode !== "audience") {
    return false;
  }
  const retained = new Set(next.mode === "audience" ? next.profileIds : []);
  return previous.profileIds.some((id) => !retained.has(id));
}

/** Called only for a confirmed commit, with the preimage and actual postimage. */
export async function requestStopForCommittedSessionAudience(
  change: CommittedAudienceChange,
): Promise<void> {
  const { context, cfg, session } = change;
  const before = structuredClone(change.before);
  const after = structuredClone(change.after);
  const lifecycleRevision = session.lifecycleRevision ?? null;
  // Legacy rows still have an exact foreground session and store. Pass the
  // fence through so the worker owner can decline an unversioned cancellation.
  const sameIncarnation = (entry: SessionEntry | undefined) =>
    entry?.sessionId === session.sessionId &&
    (entry.lifecycleRevision ?? null) === lifecycleRevision;
  if (!sameIncarnation(before) || !sameIncarnation(after)) {
    context.logGateway.warn("Audience Stop unconfirmed: committed session incarnation changed.");
    return;
  }
  const pending: Promise<unknown>[] = [];
  try {
    let pinnedSource: CapturedSessionEntryReadSource | undefined;
    const assertCurrent = () => {
      const readSource: { value?: CapturedSessionEntryReadSource } = {};
      const current = resolveSessionEntry(session, {
        readOnly: true,
        databaseAgentId: session.agentId,
        onReadSource: (read) => {
          readSource.value = read;
        },
      }).existing;
      const source = readSource.value;
      if (
        !source ||
        source.agentId !== session.agentId ||
        !sameSessionTranscriptStorePath(source.path, session.storePath) ||
        (pinnedSource &&
          (!isDeepStrictEqual(source.databaseIdentity, pinnedSource.databaseIdentity) ||
            source.databaseBirthtime !== pinnedSource.databaseBirthtime)) ||
        !sameIncarnation(current) ||
        !isDeepStrictEqual(current?.access, after.access) ||
        !isDeepStrictEqual(current?.createdActor, after.createdActor)
      ) {
        throw new Error("Audience Stop session or committed access changed");
      }
      pinnedSource ??= source;
    };
    assertCurrent();
    const previous = resolveSessionAccess(change.previousConfig ?? cfg, session.sessionKey, before);
    const candidates =
      !previous || previous.mode === "unrestricted"
        ? listResidentUserProfileDisplayFacts().map(({ id }) => id)
        : previous.mode === "audience"
          ? previous.profileIds
          : [];
    const profiles = new Set<string>();
    for (const id of candidates) {
      const canonical = readResidentUserProfileId(id) ?? id;
      if (canonical === GATEWAY_OWNER_PROFILE_ID) {
        continue;
      }
      for (const alias of readResidentUserProfileAliases(canonical)) {
        profiles.add(alias);
      }
      profiles.add(canonical);
      profiles.add(id);
    }
    for (const profileId of profiles) {
      if (profileId === GATEWAY_OWNER_PROFILE_ID) {
        continue;
      }
      const matches = prepareSessionCreatorProfile(profileId);
      if (
        !canReadSessionAccess(change.previousConfig ?? cfg, session.sessionKey, before, matches) ||
        canReadSessionAccess(cfg, session.sessionKey, after, matches)
      ) {
        continue;
      }
      const accessStillRemoved = () =>
        !canReadSessionAccess(
          context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig(),
          session.sessionKey,
          after,
          matches,
        );
      const isAffected = (initiator: AdmittedRunOperatorAuthority) =>
        !initiator.grant.owner &&
        initiator.openclawIdPrincipal?.kind !== "owner" &&
        initiator.profileId !== GATEWAY_OWNER_PROFILE_ID &&
        accessStillRemoved();
      // Calling starts the owner selection synchronously, before Promise.all yields.
      pending.push(
        stopWorkStartedBy(context, {
          profileId,
          session,
          stopReason: "access-removed",
          lostWriteAccess: isAffected,
          lostWorkerWriteAccess: (facts) =>
            facts.principalKind !== "owner" &&
            !operatorScopeSatisfied("operator.admin", facts.scopes) &&
            accessStillRemoved(),
          sessionLifecycleFence: { lifecycleRevision: session.lifecycleRevision, assertCurrent },
        }).then((result) => {
          if (result.status === "unconfirmed") {
            context.logGateway.warn("Audience Stop unconfirmed: worker termination is not fenced.");
          }
        }),
      );
    }
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === "rejected") {
        context.logGateway.warn(
          "Audience Stop unconfirmed: session or work changed during cancellation.",
        );
      }
    }
  } catch {
    context.logGateway.warn(
      "Audience Stop unconfirmed: could not establish the committed session or audience.",
    );
    await Promise.allSettled(pending);
  }
}

/** Compare the two committed audiences over source-bound metadata only. */
export async function stopForCommittedSourcePolicy(
  context: GatewayRequestContext,
  previousConfig: OpenClawConfig,
  cfg: OpenClawConfig,
) {
  const projection = requireSessionRowProjection(context);
  if (projection.needsSelectionPreparation({ metadataOnly: true })) {
    await projection.prepareSelection({ metadataOnly: true });
  }
  if (
    projection !== requireSessionRowProjection(context) ||
    projection.needsSelectionPreparation({ metadataOnly: true })
  ) {
    throw new Error("Session projection changed during source policy reconciliation.");
  }
  const pending: Promise<void>[] = [];
  for (const row of projection.selectEntries({ sortBy: null }, true)) {
    const entry = row.storedEntry ?? row.entry;
    if (entry.access?.mode !== "source" || !entry.sessionId) {
      continue;
    }
    const change: CommittedAudienceChange = {
      context,
      cfg,
      previousConfig,
      session: {
        ...chatRef({
          agentId: row.agentId,
          sessionKey: row.key,
          storePath: row.storeTarget.storePath,
        }),
        sessionId: entry.sessionId,
        lifecycleRevision: entry.lifecycleRevision,
      },
      before: entry,
      after: entry,
    };
    if (hasNamedAudienceReduction(change)) {
      pending.push(requestStopForCommittedSessionAudience(change));
    }
  }
  await Promise.all(pending);
}
