import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import { isPersistentSidebarSession } from "../sessions-patch-lifecycle-flags.js";
import { sessionChangedError } from "./sessions-patch-errors.js";

type Ancestor = NonNullable<SessionsPatchParams["expectedSidebarAncestors"]>[number];
type Read = Awaited<ReturnType<typeof prepareSessionMutationFacts>>;

export function matchesSidebarParent(
  entry: SessionEntry | undefined,
  expected: SessionsPatchParams["expectedSidebarParentKey"],
) {
  if (expected === undefined) {
    return true;
  }
  if (expected && typeof expected === "object") {
    return Boolean(entry?.$sidebarParentKey && entry.updatedAt === expected.hiddenAt);
  }
  return (entry?.$sidebarParentKey ?? null) === expected;
}

export async function prepareSessionPatchSidebarAncestors(params: {
  cfg: OpenClawConfig;
  getCurrentConfig: () => OpenClawConfig;
  key: string;
  agentId: string;
  ancestors: readonly Ancestor[];
  destination?: string | null;
  restoring?: ReadonlySet<string>;
  assertCallerCurrent: () => void;
}) {
  let active = true;
  let missing: Read | undefined;
  const retained: Array<{
    read: Read;
    sessionId: string;
    lifecycleRevision: string | undefined;
    parent: string | undefined;
    ancestor: boolean;
    expected?: Ancestor;
  }> = [];
  const changed = () =>
    new SessionMutationAuthorizationChangedError(sessionChangedError(params.key));
  const origin = (entry: SessionEntry) =>
    normalizeOptionalString(entry.parentSessionKey) ?? normalizeOptionalString(entry.spawnedBy);
  const parentKey = (entry: SessionEntry) =>
    entry.sidebarRoot ? undefined : (entry.$sidebarParentKey ?? origin(entry));
  const moving = params.destination !== undefined;
  const release = () => {
    active = false;
    missing?.release();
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
      if (missing?.readCurrent(cfg).target) {
        throw changed();
      }
      for (const { read, sessionId, lifecycleRevision, parent, ancestor, expected } of retained) {
        const entry = read.readCurrent(cfg).target?.entry;
        if (
          !entry ||
          entry.sessionId !== sessionId ||
          entry.lifecycleRevision !== lifecycleRevision ||
          parentKey(entry) !== parent ||
          (ancestor && entry.archivedAt !== undefined) ||
          (params.destination &&
            read === retained[1]?.read &&
            !isPersistentSidebarSession(cfg, params.destination, entry)) ||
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
    while (key) {
      if (!moving && retained.length > 0 && matched === params.ancestors.length) {
        break;
      }
      assertCurrent();
      if (retained.length >= 256) {
        throw changed();
      }
      const optional = moving && retained.length > 1;
      const read: Read = await prepareSessionMutationFacts({
        ...(optional ? { allowMissing: true as const } : {}),
        cfg: params.cfg,
        sessionKey: key,
        agentId,
      });
      let adopted = false;
      try {
        assertCurrent();
        const target = read.readCurrent(params.getCurrentConfig()).target;
        if (!target) {
          if (optional) {
            missing = read;
            adopted = true;
            break;
          }
          throw changed();
        }
        const identity = target.agentId + "\0" + target.canonicalKey;
        if (
          visited.has(identity) ||
          (params.destination &&
            retained.length === 1 &&
            (target.canonicalKey !== params.destination ||
              target.agentId !== params.agentId ||
              !isPersistentSidebarSession(params.cfg, target.canonicalKey, target.entry)))
        ) {
          throw changed();
        }
        visited.add(identity);
        const expected =
          !moving && retained.length > 0 && !isSubagentSessionKey(target.canonicalKey)
            ? params.ancestors[matched++]
            : undefined;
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
          ancestor: retained.length > 0 && (!moving || retained.length === 1),
          expected,
        });
        adopted = true;
        key =
          retained.length === 1 && params.destination
            ? params.destination
            : params.restoring?.has(identity)
              ? origin(target.entry)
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
