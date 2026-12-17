import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { invalidSessionRequest } from "../session-request-error.js";
import { canManageSessionSharing, prepareSessionSharingRole } from "../session-sharing-policy.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import { isPersistentSidebarSession } from "../sessions-patch-lifecycle-flags.js";
import { sessionChangedError } from "./sessions-patch-errors.js";
import type { GatewayClient } from "./types.js";

type Ancestor = NonNullable<SessionsPatchParams["expectedSidebarAncestors"]>[number];
type Read = Awaited<ReturnType<typeof prepareSessionMutationFacts>>;

export function matchesSidebarParent(
  entry: SessionEntry | undefined,
  expected: SessionsPatchParams["expectedSidebarParentKey"],
) {
  if (expected === undefined) {
    return true;
  }
  if (expected !== null && typeof expected === "object") {
    return Boolean(entry?.sidebarParentKey && entry.updatedAt === expected.hiddenAt);
  }
  return (entry?.sidebarParentKey ?? null) === expected;
}

export async function prepareSessionPatchSidebarAncestors(params: {
  cfg: OpenClawConfig;
  getCurrentConfig: () => OpenClawConfig;
  key: string;
  agentId: string;
  client?: GatewayClient | null;
  ancestors: readonly Ancestor[];
  move?: { parentKey: string | null };
  assertCallerCurrent: () => void;
}) {
  const canRestore = (cfg: OpenClawConfig, target: { canonicalKey: string; entry: SessionEntry }) =>
    canManageSessionSharing(
      prepareSessionSharingRole({ cfg, client: params.client ?? null })(target, false),
    );
  let active = true;
  let missingAncestor: Read | undefined;
  const retained: Array<{
    read: Read;
    sessionId: string;
    lifecycleRevision: string | undefined;
    parent: string | undefined;
    archived: boolean;
    destination: boolean;
    inherited: boolean;
    expected?: Ancestor;
  }> = [];
  const changed = () =>
    new SessionMutationAuthorizationChangedError(sessionChangedError(params.key));
  const origin = (entry: SessionEntry) =>
    normalizeOptionalString(entry.parentSessionKey) ?? normalizeOptionalString(entry.spawnedBy);
  const parentKey = (entry: SessionEntry) =>
    entry.sidebarRoot ? undefined : (entry.sidebarParentKey ?? origin(entry));
  const refused = (message: string) =>
    new SessionMutationAuthorizationChangedError(invalidSessionRequest(message).error);
  const release = () => {
    active = false;
    missingAncestor?.release();
    for (const { read } of retained.splice(0).toReversed()) {
      read.release();
    }
  };
  const assertCurrent = () => {
    params.assertCallerCurrent();
    if (!active) {
      throw changed();
    }
    try {
      const cfg = params.getCurrentConfig();
      if (missingAncestor?.readCurrent(cfg).target) {
        throw changed();
      }
      for (const {
        read,
        sessionId,
        lifecycleRevision,
        parent,
        archived,
        destination,
        inherited,
        expected,
      } of retained) {
        const target = read.readCurrent(cfg).target;
        const entry = target?.entry;
        if (
          !entry ||
          entry.sessionId !== sessionId ||
          entry.lifecycleRevision !== lifecycleRevision ||
          parentKey(entry) !== parent ||
          (entry.archivedAt !== undefined) !== archived ||
          (inherited && !canRestore(cfg, target)) ||
          (destination && !isPersistentSidebarSession(cfg, target.canonicalKey, entry)) ||
          (expected &&
            (entry.sessionId !== expected.expectedSessionId ||
              (entry.sidebarRoot === true) !== expected.expectedSidebarRoot ||
              !matchesSidebarParent(entry, expected.expectedSidebarParentKey) ||
              (entry.category ?? null) !== expected.expectedCategory))
        ) {
          throw changed();
        }
      }
    } catch {
      throw changed();
    }
  };
  try {
    let key: string | undefined = params.key;
    let agentId = params.agentId;
    let matched = 0;
    const visited = new Set<string>();
    while (key && (params.move || retained.length === 0 || matched < params.ancestors.length)) {
      assertCurrent();
      if (retained.length >= 256) {
        throw changed();
      }

      const optionalAncestor = params.move && retained.length > (params.move.parentKey ? 1 : 0);
      const read: Read = await prepareSessionMutationFacts({
        ...(optionalAncestor ? { allowMissing: true as const } : {}),
        cfg: params.cfg,
        sessionKey: key,
        agentId,
      });
      let adopted = false;
      try {
        assertCurrent();
        const target = read.readCurrent(params.getCurrentConfig()).target;
        if (!target) {
          if (optionalAncestor) {
            missingAncestor = read;
            adopted = true;
            break;
          }
          throw changed();
        }
        const identity = target.agentId + "\0" + target.canonicalKey;
        if (visited.has(identity)) {
          throw params.move
            ? refused("Cannot move a session under itself or a descendant.")
            : changed();
        }
        visited.add(identity);
        const source = retained.length === 0;
        const destination = Boolean(params.move?.parentKey && retained.length === 1);
        const inherited = params.move?.parentKey === null && retained.length === 1;
        if (inherited && !canRestore(params.cfg, target)) {
          throw refused("You must manage the previous parent to move the session back.");
        }
        if (
          destination &&
          (target.canonicalKey !== params.move?.parentKey ||
            target.agentId !== params.agentId ||
            !isPersistentSidebarSession(params.cfg, target.canonicalKey, target.entry))
        ) {
          throw refused("Choose another active persistent session as the sidebar parent.");
        }
        const archived = target.entry.archivedAt !== undefined;
        const hidden = isSubagentSessionKey(target.canonicalKey);
        if (!params.move && !source && archived) {
          throw changed();
        }
        const expected =
          !params.move && !source && !hidden ? params.ancestors[matched++] : undefined;
        if (
          expected &&
          (expected.key.trim() !== target.canonicalKey ||
            (expected.agentId !== undefined && expected.agentId !== target.agentId))
        ) {
          throw changed();
        }
        retained.push({
          read,
          sessionId: target.entry.sessionId,
          lifecycleRevision: target.entry.lifecycleRevision,
          parent: parentKey(target.entry),
          archived,
          destination,
          inherited,
          expected,
        });
        adopted = true;
        key =
          source && params.move
            ? (params.move.parentKey ?? origin(target.entry))
            : parentKey(target.entry);
        agentId = parseAgentSessionKey(key)?.agentId ?? target.agentId;
      } finally {
        if (!adopted) {
          read.release();
        }
      }
    }
    if (matched !== params.ancestors.length) {
      throw changed();
    }
    assertCurrent();
    return { assertCurrent, release };
  } catch (error) {
    release();
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    throw changed();
  }
}
