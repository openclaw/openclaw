import path from "node:path";

export type SqliteSessionFileMarker = {
  agentId: string;
  sessionId: string;
  storePath: string;
};

const SQLITE_SESSION_FILE_MARKER_RE = /^sqlite:([^:]+):([^:]+):(.*)$/;
const SQLITE_POSIX_SESSION_FILE_MARKER_RE = /^sqlite:([^:]+):(.+?):(\/.*)$/;
const SQLITE_WINDOWS_SESSION_FILE_MARKER_RE = /^sqlite:([^:]+):(.+):([a-zA-Z]:[/\\].*|\\\\.*)$/;

function formatMarker(agentId: string, sessionId: string, absolutePath: string): string {
  return `sqlite:${agentId}:${sessionId}:${absolutePath}`;
}

export function formatSqliteSessionFileMarker(marker: SqliteSessionFileMarker): string {
  return formatMarker(marker.agentId, marker.sessionId, path.resolve(marker.storePath));
}

export function createSqliteSessionFileMarkerFormatter(agentId: string, storePath: string) {
  const absolutePath = path.resolve(storePath);
  return (sessionId: string) => formatMarker(agentId, sessionId, absolutePath);
}

export function parseSqliteSessionFileMarker(
  sessionFile: string | undefined,
): SqliteSessionFileMarker | undefined {
  const marker = sessionFile?.trim();
  if (!marker?.startsWith("sqlite:")) {
    return undefined;
  }
  const absoluteMarker =
    process.platform === "win32"
      ? SQLITE_WINDOWS_SESSION_FILE_MARKER_RE
      : SQLITE_POSIX_SESSION_FILE_MARKER_RE;
  const match = absoluteMarker.exec(marker) ?? SQLITE_SESSION_FILE_MARKER_RE.exec(marker);
  if (!match?.[1] || !match[2] || !match[3]) {
    return undefined;
  }
  return { agentId: match[1], sessionId: match[2], storePath: match[3] };
}

export function sqliteSessionFileMarkerMatchesSession(
  sessionFile: string | undefined,
  sessionId: string,
): boolean {
  return parseSqliteSessionFileMarker(sessionFile)?.sessionId === sessionId;
}

export function sqliteSessionFileMarkerMatchesTarget(
  sessionFile: string | undefined,
  target: SqliteSessionFileMarker,
): boolean {
  const marker = parseSqliteSessionFileMarker(sessionFile);
  return (
    marker?.agentId === target.agentId &&
    marker.sessionId === target.sessionId &&
    path.resolve(marker.storePath) === path.resolve(target.storePath)
  );
}
