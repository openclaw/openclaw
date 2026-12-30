import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  formatSqliteErrorCodeSuffix,
  sqlitePrimaryResultCode,
} from "./sqlite-error-diagnostics.js";

const SQLITE_CANTOPEN_PRIMARY_CODE = 14;

function ownProperty(value: object, key: string): unknown {
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

/**
 * Matches SQLite "unable to open database file" failures (SQLITE_CANTOPEN)
 * anywhere in the error chain, including worker-wrapped variants.
 */
export function isSqliteDatabaseOpenFailure(error: unknown): boolean {
  for (const candidate of collectNestedErrorCandidates(error)) {
    const fields =
      typeof candidate === "string"
        ? { message: candidate }
        : (asOptionalObjectRecord(candidate) ?? {});
    const message = ownProperty(fields, "message");
    if (typeof message === "string" && message.includes("unable to open database file")) {
      return true;
    }
    if (sqlitePrimaryResultCode(candidate) === SQLITE_CANTOPEN_PRIMARY_CODE) {
      return true;
    }
  }
  return false;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function ordinaryPermissionStatus(dir: string): string {
  if (!existsSync(dir)) {
    return "absent";
  }
  try {
    accessSync(dir, fsConstants.W_OK);
    return "writable";
  } catch {
    return "read-only";
  }
}

/**
 * Reports SQLite's temporary-file directory candidates in its selection order
 * (SQLite 3.x `unixTempFileDir`: sqlite3_temp_directory API, SQLITE_TMPDIR,
 * TMPDIR, /var/tmp, /usr/tmp, /tmp, current directory; the first candidate
 * that exists and passes an ordinary access(2) check is selected).
 *
 * The statuses reflect ordinary filesystem permissions only. A sandbox policy
 * (for example Landlock or seccomp) can deny file creation in a directory that
 * passes this check, so a "writable" status does not prove that SQLite
 * temporary-file creation is permitted there.
 */
export function describeSqliteTempFileDirectories(cwd: string): string {
  const candidates: Array<{ label: string; dir: string }> = [];
  const sqliteTmpdir = process.env.SQLITE_TMPDIR;
  if (isNonEmptyString(sqliteTmpdir)) {
    candidates.push({ label: "SQLITE_TMPDIR", dir: sqliteTmpdir });
  }
  const tmpdir = process.env.TMPDIR;
  if (isNonEmptyString(tmpdir)) {
    candidates.push({ label: "TMPDIR", dir: tmpdir });
  }
  candidates.push({ label: "/var/tmp", dir: "/var/tmp" });
  candidates.push({ label: "/usr/tmp", dir: "/usr/tmp" });
  candidates.push({ label: "/tmp", dir: "/tmp" });
  candidates.push({ label: "current directory", dir: cwd });
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const { label, dir } of candidates) {
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    parts.push(`${label}=${dir}: ${ordinaryPermissionStatus(dir)}`);
  }
  return parts.join("; ");
}

/**
 * Wraps a database-open failure with code details, the temporary-file
 * candidate check in SQLite selection order, and precedence-aware recovery
 * guidance. The original message stays a prefix and the original error stays
 * in `cause`; code/errcode/errstr are preserved so existing classifiers keep
 * matching. Non-open failures pass through unchanged. No filesystem
 * permissions are modified by this diagnostic.
 */
export function annotateSqliteOpenFailure(error: unknown, cwd: string): unknown {
  if (!isSqliteDatabaseOpenFailure(error)) {
    return error;
  }
  const source = error instanceof Error ? error : new Error(String(error));
  const check = describeSqliteTempFileDirectories(cwd);
  const annotated: Error & { code?: string; errcode?: number; errstr?: string } = new Error(
    `${source.message}${formatSqliteErrorCodeSuffix(source)} ` +
      `SQLite temporary-file check, selection order with ordinary filesystem permissions only ` +
      `(a sandbox policy such as Landlock or seccomp can still deny file creation in a ` +
      `directory that passes this check): ${check || "no candidate location found"}. ` +
      "Recovery, in SQLite selection order: if SQLITE_TMPDIR is set, unset it or point it at a " +
      "directory the sandbox policy allows writes to (it takes precedence over TMPDIR); " +
      "otherwise set TMPDIR to a policy-writable path; or make the selected system temporary " +
      "directory writable in the container policy. OpenClaw does not modify filesystem " +
      "permissions.",
  );
  annotated.cause = source;
  const code = ownProperty(source, "code");
  if (typeof code === "string") {
    annotated.code = code;
  }
  const errcode = ownProperty(source, "errcode");
  if (typeof errcode === "number") {
    annotated.errcode = errcode;
  }
  const errstr = ownProperty(source, "errstr");
  if (typeof errstr === "string") {
    annotated.errstr = errstr;
  }
  return annotated;
}
