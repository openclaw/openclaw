import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";

type SessionTitleTarget = {
  storePath: string;
  sessionKey: string;
  sessionId: string;
};
function requestKey(target: SessionTitleTarget) {
  const resolved = target.storePath.endsWith(".sqlite")
    ? undefined
    : resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath);
  const storePath = resolved?.agentId ? resolved.path : target.storePath;
  return `${storePath}\0${target.sessionKey}\0${target.sessionId}`;
}

export const SESSION_TITLE_REVIEW_AFTER = 6;
const PREPARED_TITLE_LIMIT = 256;
type PreparedTitle = { connId?: string; agentId: string; message: string; title?: string };
const preparedTitles = new Map<string, string>();
const preparedTitleKey = ({ agentId, message, title }: PreparedTitle) =>
  JSON.stringify([agentId, truncateUtf16Safe(message.trim(), 1_000), title]);

export function rememberPreparedSessionTitle(prepared: PreparedTitle) {
  if (!prepared.connId) {
    return;
  }
  preparedTitles.delete(prepared.connId);
  preparedTitles.set(prepared.connId, preparedTitleKey(prepared));
  if (preparedTitles.size > PREPARED_TITLE_LIMIT) {
    preparedTitles.delete(preparedTitles.keys().next().value!);
  }
}

export function takePreparedSessionTitle(request: PreparedTitle): boolean {
  const { connId } = request;
  return Boolean(
    connId &&
    preparedTitles.get(connId) === preparedTitleKey(request) &&
    preparedTitles.delete(connId),
  );
}

const pending = new Map<string, { request: Promise<boolean>; started: boolean }>();
const creating = new Set<string>();
export const sessionTitleRequests = {
  holdCreation(target: SessionTitleTarget) {
    const key = requestKey(target);
    creating.add(key);
    return () => creating.delete(key);
  },
  get(target: SessionTitleTarget) {
    return pending.get(requestKey(target))?.request;
  },
  isPending(target: SessionTitleTarget) {
    if (!creating.size && !pending.size) {
      return false;
    }
    const key = requestKey(target);
    return creating.has(key) || pending.get(key)?.started === true;
  },
  run(
    target: SessionTitleTarget,
    create: (markStarted: (started?: boolean) => void) => Promise<boolean>,
    onStateChanged?: () => void,
  ) {
    const key = requestKey(target);
    const existing = pending.get(key);
    if (existing) {
      return existing.request;
    }
    const request = Promise.resolve().then(() =>
      create((started = true) => {
        if (started || owner.started) {
          owner.started = started;
          onStateChanged?.();
        }
      }),
    );
    const owner = { request, started: creating.delete(key) };
    pending.set(key, owner);
    const settle = (persisted: boolean) => {
      pending.delete(key);
      if (owner.started || persisted) {
        onStateChanged?.();
      }
    };
    void request.then(settle, () => settle(false));
    return request;
  },
};

export function isTitlePending(record: {
  entry: Pick<SessionEntry, "titleFallbackReady" | "sessionId" | "displayName" | "label">;
  fallbackTitle?: string | null;
  key: string;
  materialized: { row: { hasMessages?: boolean; derivedTitle?: string } };
  preparedPrivate?: object;
  storeTarget: { storePath: string };
}): boolean {
  if (record.entry.titleFallbackReady) {
    return (
      !record.preparedPrivate &&
      record.materialized.row.hasMessages === true &&
      record.fallbackTitle === undefined &&
      !record.materialized.row.derivedTitle &&
      !record.entry.displayName &&
      !record.entry.label
    );
  }
  return sessionTitleRequests.isPending({
    storePath: record.storeTarget.storePath,
    sessionKey: record.key,
    sessionId: record.entry.sessionId,
  });
}

export function resolveExplicitSessionName(entry: SessionEntry | undefined): string | undefined {
  const label = entry?.label?.trim();
  if (label) {
    return label;
  }
  return [entry?.displayName, entry?.subject, entry?.groupChannel, entry?.space]
    .map((value) => value?.trim())
    .find(Boolean);
}

export function hasExplicitSessionName(entry: SessionEntry | undefined): boolean {
  return Boolean(resolveExplicitSessionName(entry));
}
