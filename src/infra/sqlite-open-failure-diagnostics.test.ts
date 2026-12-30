import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "./node-sqlite.js";
import {
  annotateSqliteOpenFailure,
  describeSqliteTempFileDirectories,
  isSqliteDatabaseOpenFailure,
} from "./sqlite-open-failure-diagnostics.js";

const POSIX = process.platform === "linux" || process.platform === "darwin";

// The motivating Landlock case (directory passes ordinary access(2) while the
// sandbox policy denies file creation) is not emulable in CI without root and
// a Landlock setup; the PR evidence section carries a real restricted-container
// failure/recovery run. The chmod-555 probes here cover the ordinary
// permission-denial branch of the diagnostic.
function makeCantopenError(dir: string): Error {
  const { DatabaseSync } = requireNodeSqlite();
  let failure: unknown;
  try {
    const probe = new DatabaseSync(join(dir, "probe.db"));
    probe.close();
  } catch (error) {
    failure = error;
  }
  if (!isSqliteDatabaseOpenFailure(failure)) {
    throw new Error(`expected a CANTOPEN failure in read-only dir, got: ${String(failure)}`);
  }
  return failure as Error;
}

function withEnv(vars: Record<string, string | undefined>, run: () => void): void {
  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(vars)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("sqlite-open-failure-diagnostics", () => {
  it("passes non-open failures through unchanged", () => {
    const locked = new Error("database is locked");
    expect(annotateSqliteOpenFailure(locked, process.cwd())).toBe(locked);
    const boom = new Error("boom");
    expect(annotateSqliteOpenFailure(boom, process.cwd())).toBe(boom);
  });

  it("lists system temp candidates in SQLite selection order", () => {
    withEnv({ SQLITE_TMPDIR: undefined, TMPDIR: undefined }, () => {
      const check = describeSqliteTempFileDirectories(process.cwd());
      const labels = check.split("; ").map((entry) => entry.slice(0, entry.indexOf("=")));
      expect(labels).toEqual(["/var/tmp", "/usr/tmp", "/tmp", "current directory"]);
    });
  });

  it("reports SQLITE_TMPDIR ahead of TMPDIR when both are set", () => {
    withEnv({ SQLITE_TMPDIR: "/var/tmp", TMPDIR: "/tmp" }, () => {
      const check = describeSqliteTempFileDirectories(process.cwd());
      expect(check.indexOf("SQLITE_TMPDIR=/var/tmp")).toBeGreaterThanOrEqual(0);
      expect(check.indexOf("SQLITE_TMPDIR=/var/tmp")).toBeLessThan(check.indexOf("TMPDIR=/tmp"));
    });
  });

  it("qualifies the check as ordinary permissions and gives precedence-aware recovery guidance", () => {
    const message = (
      annotateSqliteOpenFailure(
        Object.assign(new Error("unable to open database file"), {
          code: "ERR_SQLITE_ERROR",
          errcode: 14,
        }),
        process.cwd(),
      ) as Error
    ).message;
    expect(message).toContain("ordinary filesystem permissions only");
    expect(message).toContain("can still deny file creation");
    expect(message).toContain("takes precedence over TMPDIR");
    expect(message).toContain("OpenClaw does not modify filesystem permissions");
  });

  describe.skipIf(!POSIX)("read-only directory", () => {
    afterEach(() => {
      for (const key of ["SQLITE_TMPDIR", "TMPDIR"]) {
        delete process.env[key];
      }
    });

    it("detects CANTOPEN from the error chain", () => {
      const root = mkdtempSync(join(tmpdir(), "oc-cantopen-"));
      const ro = join(root, "ro");
      mkdirSync(ro);
      try {
        chmodSync(ro, 0o555);
        const error = makeCantopenError(ro);
        expect(isSqliteDatabaseOpenFailure(error)).toBe(true);
        expect(isSqliteDatabaseOpenFailure({ cause: error })).toBe(true);
        expect(isSqliteDatabaseOpenFailure(new Error("unrelated"))).toBe(false);
      } finally {
        chmodSync(ro, 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("annotates the failure with the code suffix, qualified temp check, cause, and preserved errcode", () => {
      const root = mkdtempSync(join(tmpdir(), "oc-cantopen-"));
      const ro = join(root, "ro");
      mkdirSync(ro);
      try {
        chmodSync(ro, 0o555);
        const error = makeCantopenError(ro);
        withEnv({ TMPDIR: ro }, () => {
          const annotated = annotateSqliteOpenFailure(error, process.cwd()) as Error;
          expect(annotated).not.toBe(error);
          expect(annotated.message.startsWith(error.message)).toBe(true);
          expect(annotated.message).toContain("errcode=14");
          expect(annotated.message).toContain("SQLite temporary-file check");
          expect(annotated.message).toContain(`TMPDIR=${ro}: read-only`);
          expect(annotated.message).toContain("ordinary filesystem permissions only");
          expect(annotated.message).toContain("Landlock");
          expect(annotated.message).toContain("takes precedence over TMPDIR");
          expect(annotated.cause).toBe(error);
          expect((annotated as { errcode?: number }).errcode).toBe(14);
          expect((annotated as { code?: string }).code).toBe("ERR_SQLITE_ERROR");
        });
      } finally {
        chmodSync(ro, 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
