import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_AUDIT_SCOPE } from "../../config/io.audit.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { SYSTEM_AGENT_AUDIT_SCOPE } from "../../system-agent/audit.js";
import * as nodeSqlite from "../node-sqlite.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { createLegacyAuditDatabaseWitness } from "../state-migrations.audit-backup.js";
import { migrateLegacyDebugProxyCaptureSidecar } from "../state-migrations.debug-proxy.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

function writeLegacyCapture(sourcePath: string, sessionId = "migration-session"): void {
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  using source = openNodeSqliteDatabase(sourcePath);
  source.exec(`
      CREATE TABLE capture_sessions (
        id TEXT PRIMARY KEY, started_at INTEGER, ended_at INTEGER, mode TEXT,
        source_scope TEXT, source_process TEXT, proxy_url TEXT, db_path TEXT, blob_dir TEXT
      );
      CREATE TABLE capture_events (
        id INTEGER PRIMARY KEY, session_id TEXT, ts INTEGER, source_scope TEXT,
        source_process TEXT, protocol TEXT, direction TEXT, kind TEXT, flow_id TEXT,
        method TEXT, host TEXT, path TEXT, status INTEGER, close_code INTEGER,
        content_type TEXT, headers_json TEXT, data_text TEXT, data_blob_id TEXT,
        data_sha256 TEXT, error_text TEXT, meta_json TEXT
      );
    `);
  source
    .prepare(
      "INSERT INTO capture_sessions VALUES (?, 100, NULL, 'record', 'synthetic', 'test', NULL, ?, ?)",
    )
    .run(sessionId, sourcePath, path.join(path.dirname(sourcePath), "blobs"));
  const insert = source.prepare(
    `INSERT INTO capture_events (
        session_id, ts, source_scope, source_process, protocol, direction, kind, flow_id,
        method, status, close_code, data_text
      ) VALUES (?, 100, 'synthetic', 'test', 'http', 'request', 'request', 'flow', ?, ?, ?, ?)`,
  );
  insert.run(sessionId, null, null, null, null);
  insert.run(sessionId, null, null, null, null);
  insert.run(sessionId, "GET", 200, 1000, "");
}

function writeLegacyBlobReferences(params: {
  sourcePath: string;
  blobDir: string;
  sessionId: string;
  count: number;
}): string[] {
  fs.mkdirSync(params.blobDir, { recursive: true });
  using source = openNodeSqliteDatabase(params.sourcePath);
  const insertEvent = source.prepare(
    "INSERT INTO capture_events (session_id, ts, source_scope, source_process, protocol, direction, kind, flow_id, content_type, data_blob_id, data_sha256) VALUES (?, ?, 'synthetic', 'test', 'http', 'response', 'response', ?, 'application/octet-stream', ?, ?)",
  );
  const blobIds: string[] = [];
  for (let index = 0; index < params.count; index++) {
    const raw = Buffer.from("legacy blob payload " + params.sourcePath + " " + index);
    const sha256 = createHash("sha256").update(raw).digest("hex");
    const blobId = sha256.slice(0, 24);
    blobIds.push(blobId);
    fs.writeFileSync(path.join(params.blobDir, `${blobId}.bin.gz`), gzipSync(raw));
    insertEvent.run(params.sessionId, 1000 + index, `blob-flow-${index}`, blobId, sha256);
  }
  return blobIds;
}

function withBlobReferenceScans<T>(
  sourcePath: string,
  run: () => T,
): { result: T; queries: string[] } {
  const queries: string[] = [];
  const nativeOpen = nodeSqlite.openNodeSqliteDatabase;
  const guardedOpen = vi
    .spyOn(nodeSqlite, "openNodeSqliteDatabase")
    .mockImplementation((filename, options) => {
      const db = nativeOpen(filename, options);
      if (path.resolve(filename) !== path.resolve(sourcePath)) {
        return db;
      }
      const prepare = db.prepare.bind(db);
      return new Proxy(db, {
        get(target, property) {
          if (property === "prepare") {
            return (sql: string) => {
              const statement = prepare(sql);
              if (!sql.includes("FROM capture_events AS event")) {
                return statement;
              }
              return new Proxy(statement, {
                get(inner, key) {
                  if (key === "iterate") {
                    const iterate = inner.iterate.bind(inner);
                    return (...args: Parameters<typeof iterate>) => {
                      queries.push(sql);
                      return iterate(...args);
                    };
                  }
                  const value = Reflect.get(inner, key, inner);
                  return typeof value === "function" ? value.bind(inner) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
  try {
    return { result: run(), queries };
  } finally {
    guardedOpen.mockRestore();
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !mixedAgentConnection)(
    `${engine} migration SQL portability`,
    () => {
      const pair = useMixedAgentPair(engine, engine);

      it("witnesses only case-sensitive literal legacy prefixes and all raw checkpoints", () =>
        withEngineStoreAdmission(() => {
          const database = openOpenClawStateDatabase();
          const rows = [
            [CONFIG_AUDIT_SCOPE, "legacy:"],
            [CONFIG_AUDIT_SCOPE, "legacy:%_literal"],
            [CONFIG_AUDIT_SCOPE, "legacy:tail"],
            [CONFIG_AUDIT_SCOPE, "Legacy:upper"],
            [CONFIG_AUDIT_SCOPE, "prelegacy:tail"],
            [CONFIG_AUDIT_SCOPE, "legacyX:tail"],
            [SYSTEM_AGENT_AUDIT_SCOPE, "legacy:system"],
            ["unrelated", "legacy:other"],
            ["migration.legacy-audit-raw", "checkpoint"],
          ] as const;
          runOpenClawStateWriteTransaction(
            () => {
              const insert = database.db.prepare(
                "INSERT INTO diagnostic_events (scope, event_key, payload_json, created_at, sequence) VALUES (?, ?, '{}', 10, 0)",
              );
              for (const [scope, eventKey] of rows) {
                insert.run(scope, eventKey);
              }
            },
            { database },
          );
          const expected = [rows[0], rows[1], rows[2], rows[8], rows[6]].map((row) => ({
            scope: row[0],
            event_key: row[1],
            payload_json: "{}",
            created_at: 10,
            sequence: 0,
          }));
          expect(createLegacyAuditDatabaseWitness(database.db)).toBe(
            createHash("sha256").update(JSON.stringify(expected)).digest("hex"),
          );
        }));

      it("reimports capture sidecars without duplicating equal NULL-bearing or distinct events", () =>
        withEngineStoreAdmission(() => {
          const database = openOpenClawStateDatabase();
          const sourcePath = path.join(pair.root, "debug-proxy", "capture.sqlite");
          writeLegacyCapture(sourcePath);
          const expected = [
            { method: null, status: null, close_code: null, data_text: null },
            { method: null, status: null, close_code: null, data_text: null },
            { method: "GET", status: 200, close_code: 1000, data_text: "" },
          ];
          for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt > 0) {
              fs.copyFileSync(`${sourcePath}.migrated`, sourcePath);
            }
            const migrated = migrateLegacyDebugProxyCaptureSidecar({ stateDir: pair.root });
            expect(migrated.warnings).toEqual([]);
            expect(migrated.changes).not.toEqual([]);
            expect(
              database.db
                .prepare(
                  "SELECT method, status, close_code, data_text FROM capture_events WHERE session_id = 'migration-session' ORDER BY id",
                )
                .all(),
            ).toEqual(expected);
            expect(fs.existsSync(sourcePath)).toBe(false);
          }
        }));

      it("falls back to the detected blob directory after stored session paths", () =>
        withEngineStoreAdmission(() => {
          const database = openOpenClawStateDatabase();
          const sourcePath = path.join(pair.root, "debug-proxy-fallback-test", "capture.sqlite");
          const blobDir = path.join(path.dirname(sourcePath), "blobs");
          const staleBlobDir = path.join(path.dirname(sourcePath), "old-blobs");
          const sessionId = "fallback-migration-session";
          writeLegacyCapture(sourcePath, sessionId);
          {
            using source = openNodeSqliteDatabase(sourcePath);
            source
              .prepare("UPDATE capture_sessions SET blob_dir = ? WHERE id = ?")
              .run(staleBlobDir, sessionId);
          }
          const blobId = writeLegacyBlobReferences({
            sourcePath,
            blobDir,
            sessionId,
            count: 1,
          })[0];
          const migrated = migrateLegacyDebugProxyCaptureSidecar({
            stateDir: pair.root,
            detected: { sourcePath, blobDir, hasLegacy: true },
          });

          expect(migrated.warnings).toEqual([]);
          expect(
            database.db
              .prepare("SELECT count(*) AS count FROM capture_blobs WHERE blob_id = ?")
              .get(blobId ?? ""),
          ).toEqual({ count: 1 });
          expect(fs.existsSync(sourcePath + ".migrated")).toBe(true);
          expect(fs.existsSync(blobDir + ".migrated")).toBe(true);
        }));

      it("streams distinct blob references in one pass", () =>
        withEngineStoreAdmission(() => {
          const database = openOpenClawStateDatabase();
          const sourcePath = path.join(
            pair.root,
            "debug-proxy-reference-scan-test",
            "capture.sqlite",
          );
          const blobDir = path.join(path.dirname(sourcePath), "blobs");
          const sessionId = "reference-scan-session";
          const blobCount = 32;
          writeLegacyCapture(sourcePath, sessionId);
          const blobIds = writeLegacyBlobReferences({
            sourcePath,
            blobDir,
            sessionId,
            count: blobCount,
          });
          const { result: migrated, queries } = withBlobReferenceScans(sourcePath, () =>
            migrateLegacyDebugProxyCaptureSidecar({
              stateDir: pair.root,
              detected: { sourcePath, blobDir, hasLegacy: true },
            }),
          );

          expect(migrated.warnings).toEqual([]);
          expect(queries).toHaveLength(1);
          expect(queries[0]).toContain("ORDER BY event.data_blob_id");
          const placeholders = blobIds.map(() => "?").join(", ");
          expect(
            database.db
              .prepare(
                "SELECT count(*) AS count FROM capture_blobs WHERE blob_id IN (" +
                  placeholders +
                  ")",
              )
              .get(...blobIds),
          ).toEqual({ count: blobCount });
        }));

      it("keeps a large legacy sidecar until its streamed blob batch verifies", () =>
        withEngineStoreAdmission(() => {
          const database = openOpenClawStateDatabase();
          const sourcePath = path.join(pair.root, "debug-proxy", "capture.sqlite");
          const blobDir = path.join(path.dirname(sourcePath), "blobs");
          const sessionId = "large-migration-session";
          writeLegacyCapture(sourcePath, sessionId);
          const raw = Buffer.from("verified capture payload " + pair.root);
          const sha256 = createHash("sha256").update(raw).digest("hex");
          const blobId = sha256.slice(0, 24);
          fs.mkdirSync(blobDir, { recursive: true });
          fs.writeFileSync(
            path.join(blobDir, `${blobId}.bin.gz`),
            gzipSync(Buffer.from("wrong payload")),
          );
          {
            using source = openNodeSqliteDatabase(sourcePath);
            const insert = source.prepare(
              "INSERT INTO capture_events (session_id, ts, source_scope, source_process, protocol, direction, kind, flow_id, data_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            for (let index = 0; index < 2048; index++) {
              insert.run(
                sessionId,
                200,
                "synthetic",
                "test",
                "http",
                "request",
                "request",
                `flow-${index}`,
                "payload",
              );
            }
            insert.run(
              sessionId,
              200,
              "synthetic",
              "test",
              "http",
              "request",
              "request",
              "flow-0",
              "payload",
            );
            source
              .prepare(
                "INSERT INTO capture_events (session_id, ts, source_scope, source_process, protocol, direction, kind, flow_id, content_type, data_blob_id, data_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .run(
                sessionId,
                3000,
                "synthetic",
                "test",
                "http",
                "response",
                "response",
                "blob-flow",
                "text/plain",
                blobId,
                sha256,
              );
          }

          const nativeOpen = nodeSqlite.openNodeSqliteDatabase;
          const guardedOpen = vi
            .spyOn(nodeSqlite, "openNodeSqliteDatabase")
            .mockImplementation((filename, options) => {
              const db = nativeOpen(filename, options);
              if (path.resolve(filename) !== path.resolve(sourcePath)) {
                return db;
              }
              const prepare = db.prepare.bind(db);
              return new Proxy(db, {
                get(target, property) {
                  if (property === "prepare") {
                    return (sql: string) => {
                      const statement = prepare(sql);
                      if (sql.startsWith("PRAGMA table_info")) {
                        return statement;
                      }
                      return new Proxy(statement, {
                        get(inner, key) {
                          if (key === "all") {
                            return () => {
                              throw new Error("legacy capture scan must not call all()");
                            };
                          }
                          const value = Reflect.get(inner, key, inner);
                          return typeof value === "function" ? value.bind(inner) : value;
                        },
                      });
                    };
                  }
                  const value = Reflect.get(target, property, target);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              }) as typeof db;
            });
          let failed: ReturnType<typeof migrateLegacyDebugProxyCaptureSidecar>;
          try {
            failed = migrateLegacyDebugProxyCaptureSidecar({ stateDir: pair.root });
          } finally {
            guardedOpen.mockRestore();
          }
          expect(failed.warnings.join("\n")).toContain("blob hash mismatch");
          expect(fs.existsSync(sourcePath)).toBe(true);
          expect(
            database.db
              .prepare("SELECT count(*) AS count FROM capture_events WHERE session_id = ?")
              .get(sessionId),
          ).toEqual({ count: 0 });

          const compressed = gzipSync(raw);
          fs.writeFileSync(path.join(blobDir, `${blobId}.bin.gz`), compressed);
          const nativeRename = fs.renameSync;
          const archiveFailure = vi
            .spyOn(fs, "renameSync")
            .mockImplementation((oldPath, newPath) => {
              if (String(oldPath) === sourcePath) {
                throw new Error("simulated archive failure");
              }
              return nativeRename(oldPath, newPath);
            });
          let importedBeforeArchive: ReturnType<typeof migrateLegacyDebugProxyCaptureSidecar>;
          try {
            importedBeforeArchive = migrateLegacyDebugProxyCaptureSidecar({ stateDir: pair.root });
          } finally {
            archiveFailure.mockRestore();
          }
          expect(importedBeforeArchive.warnings.join("\n")).toContain("simulated archive failure");
          expect(fs.existsSync(sourcePath)).toBe(true);
          expect(
            database.db
              .prepare("SELECT count(*) AS count FROM capture_events WHERE session_id = ?")
              .get(sessionId),
          ).toEqual({ count: 2053 });

          const retried = migrateLegacyDebugProxyCaptureSidecar({ stateDir: pair.root });
          expect(retried.warnings).toEqual([]);
          expect(fs.existsSync(sourcePath)).toBe(false);
          expect(fs.existsSync(`${sourcePath}.migrated`)).toBe(true);
          expect(
            database.db
              .prepare("SELECT count(*) AS count FROM capture_events WHERE session_id = ?")
              .get(sessionId),
          ).toEqual({ count: 2053 });
          const migratedBlob = database.db
            .prepare(
              "SELECT size_bytes AS sizeBytes, sha256, data FROM capture_blobs WHERE blob_id = ?",
            )
            .get(blobId) as { sizeBytes: number; sha256: string; data: Uint8Array };
          expect(migratedBlob).toMatchObject({ sizeBytes: raw.byteLength, sha256 });
          expect(Buffer.from(migratedBlob.data).equals(compressed)).toBe(true);
          expect(fs.existsSync(`${blobDir}.migrated`)).toBe(true);
        }));
    },
  );
}
