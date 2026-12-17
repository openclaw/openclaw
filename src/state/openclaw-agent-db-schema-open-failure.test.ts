import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { isSqliteDatabaseOpenFailure } from "../infra/sqlite-open-failure-diagnostics.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { ensureOpenClawAgentSchema } from "./openclaw-agent-db-schema.js";

const POSIX = process.platform === "linux" || process.platform === "darwin";

describe("agent schema ensure open-failure diagnostics", () => {
  it.skipIf(!POSIX)("annotates CANTOPEN failures from the ensure transaction", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-schema-failure-"));
    const ro = join(root, "ro");
    const state = join(root, "state");
    mkdirSync(ro);
    mkdirSync(state);
    try {
      const { DatabaseSync } = requireNodeSqlite();
      let probeError: unknown;
      try {
        chmodSync(ro, 0o555);
        const probe = new DatabaseSync(join(ro, "probe.db"));
        probe.close();
      } catch (error) {
        probeError = error;
      }
      chmodSync(ro, 0o755);
      if (!(probeError instanceof Error) || !isSqliteDatabaseOpenFailure(probeError)) {
        throw new Error(`expected a CANTOPEN probe failure, got: ${String(probeError)}`);
      }
      const cantopen: Error = probeError;
      const dbPath = join(state, "agent.sqlite");
      using db = new DatabaseSync(dbPath);
      let failure: unknown;
      try {
        ensureOpenClawAgentSchema(
          db,
          "diagnostics-test",
          dbPath,
          OPENCLAW_AGENT_SCHEMA_VERSION,
          () => {
            throw cantopen;
          },
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBe(cantopen);
      const annotated = failure as Error;
      expect(annotated.message.startsWith(cantopen?.message ?? "")).toBe(true);
      expect(annotated.message).toContain("SQLite temporary-file check");
      expect(annotated.message).toContain("TMPDIR");
      expect(annotated.cause).toBe(cantopen);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
