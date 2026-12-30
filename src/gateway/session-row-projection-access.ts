import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { SessionRowProjectionBinding } from "./session-row-projection-binding.js";
import type { Lookup } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveIncognitoSessionStoreKey } from "./session-store-key.js";

const projections = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionRowProjectionOwners"),
  () =>
    new WeakMap<
      object,
      {
        read: () => SessionRowProjection | undefined;
        binding: InstanceType<typeof SessionRowProjectionBinding>;
      }
    >(),
);

export function bindSessionRowProjection<T extends object>(
  context: T,
  read: () => SessionRowProjection | undefined,
) {
  const binding =
    projections.get(context)?.binding ??
    new SessionRowProjectionBinding(context, (query) => {
      return projections.get(context)?.read()?.readCapabilityEntry(query);
    });
  projections.set(context, { read, binding });
  return Object.assign(context, { sessionRowProjectionOwner: binding });
}

export function getSessionRowProjection(context?: { sessionRowProjectionOwner?: object }) {
  const binding = context?.sessionRowProjectionOwner;
  return binding instanceof SessionRowProjectionBinding
    ? projections.get(binding.owner)?.read()
    : undefined;
}

export function requireSessionRowProjection(context?: { sessionRowProjectionOwner?: object }) {
  const projection = getSessionRowProjection(context);
  if (!projection) {
    throw new Error("Session projection is unavailable before Gateway startup completes");
  }
  return projection;
}

export function matchesInputOwner(
  owner: NonNullable<SessionLifecycleEvent["inputOwner"]>,
  row: ReturnType<SessionRowProjection["capture"]>,
  projection: SessionRowProjection | undefined,
) {
  if (
    !row?.entry ||
    !owner.storePath ||
    row.entry.sessionId !== owner.sessionId ||
    row.entry.lifecycleRevision !== owner.lifecycleRevision
  ) {
    return false;
  }
  const path = row.storeTarget.storePath;
  return (
    owner.storePath === path ||
    projection
      ?.physicalPaths(owner.storePath, row.agentId)
      .some((candidate) => projection.physicalPaths(path, row.agentId).includes(candidate))
  );
}

export function captureIncognitoEventOwner(
  cfg: OpenClawConfig,
  projection: SessionRowProjection | undefined,
  target: Lookup,
) {
  const key = resolveIncognitoSessionStoreKey(cfg, target.agentId, target.key);
  if (!key) {
    return undefined;
  }
  const query = { key, agentId: target.agentId };
  return { projection, query, record: projection?.captureIncognitoEvent(query) };
}

export type IncognitoEventOwner = ReturnType<typeof captureIncognitoEventOwner>;

export function isCurrentIncognitoEvent(
  owner: NonNullable<IncognitoEventOwner>,
  projection: SessionRowProjection | undefined,
  read: SessionRowReadView | undefined | "unprepared",
) {
  return Boolean(
    projection &&
    owner.projection === projection &&
    owner.record &&
    projection.isCurrent(owner.record) &&
    (read === "unprepared" || read?.describe(owner.query, owner.record)),
  );
}
