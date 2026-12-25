import { constants, closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  openNodeSqliteDatabase,
  observeSqliteConnection,
  tableExists,
  tableHasColumn,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { syncKnowledgeDirectory } from "./directory-sync.js";
import type { IdentityStore } from "./real-vault.js";
import {
  ensureKnowledgeSchema,
  isKnowledgeSchemaCurrent,
  UnrecognizedSchema,
  type KnowledgeSchema,
} from "./storage-schema.js";
import type { StorageTables } from "./storage-tables.js";
import { Manifest } from "./store-manifest.js";

const BUSY_TIMEOUT_MS = 5000;
const unavailable = () =>
  new Error(
    "Knowledge identity checkpoint unavailable; preserve the database and resolve recovery before reading.",
  );

export const stateSchema = (empty = false): KnowledgeSchema => ({
  store: "state",
  steps: [
    {
      version: 1,
      apply: (db) =>
        db.exec(
          "CREATE TABLE identities (agent_key TEXT PRIMARY KEY, manifest TEXT NOT NULL) STRICT",
        ),
    },
    {
      version: 2,
      apply: (db) =>
        db.exec(`CREATE TABLE IF NOT EXISTS mutations (
          scope TEXT NOT NULL, request TEXT NOT NULL, intent TEXT NOT NULL,
          state TEXT NOT NULL, plan TEXT NOT NULL, receipt TEXT NOT NULL,
          PRIMARY KEY(scope, request)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS observations (
          scope TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL,
          revision INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY(scope,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS history (
          sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
          provenance TEXT NOT NULL, at TEXT NOT NULL, path TEXT NOT NULL,
          revision INTEGER NOT NULL, hash TEXT NOT NULL, raw TEXT NOT NULL
        ) STRICT;`),
    },
    {
      version: 3,
      apply: (db) =>
        db.exec(`CREATE TABLE git_jobs (
          sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
          batch TEXT NOT NULL, state TEXT NOT NULL, commit_id TEXT, message TEXT NOT NULL
        ) STRICT;
        CREATE TABLE git_files (scope TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(scope,path)) STRICT;`),
    },
    {
      version: 4,
      apply: (db) =>
        db.exec(`CREATE TABLE attachment_uploads (
          scope TEXT NOT NULL, request TEXT NOT NULL, metadata TEXT NOT NULL,
          received INTEGER NOT NULL, receipt TEXT, PRIMARY KEY(scope,request)
        ) STRICT;
        CREATE TABLE attachment_chunks (
          scope TEXT NOT NULL, request TEXT NOT NULL, offset INTEGER NOT NULL,
          hash TEXT NOT NULL, size INTEGER NOT NULL, final INTEGER NOT NULL, data BLOB,
          PRIMARY KEY(scope,request,offset)
        ) STRICT;`),
    },
    { version: 5, apply: (db) => db.exec("ALTER TABLE history ADD COLUMN agent_id TEXT") },
  ],
  detect: (db) => {
    if (!tableExists(db, "identities")) {
      return empty ? 0 : undefined;
    }
    if (!tableExists(db, "mutations")) {
      return 1;
    }
    if (!tableExists(db, "git_jobs")) {
      return 2;
    }
    if (!tableExists(db, "attachment_uploads")) {
      return 3;
    }
    return tableHasColumn(db, "history", "agent_id") ? 5 : 4;
  },
});

function installAdditiveTables(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS mutations_unsettled ON mutations(scope) WHERE state!='published';
    CREATE TABLE IF NOT EXISTS claim_publications_v1 (
      scope TEXT NOT NULL, request TEXT NOT NULL, publication TEXT NOT NULL, ordinal INTEGER NOT NULL, plan TEXT,
      PRIMARY KEY(scope,request), UNIQUE(scope,publication,ordinal)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS claim_git_originals_v1 (
      scope TEXT NOT NULL, token TEXT NOT NULL, hash TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(scope,token,hash,part)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS release_claim_git_originals_v1 AFTER UPDATE OF state ON git_jobs
      WHEN NEW.state='committed' BEGIN
        DELETE FROM claim_git_originals_v1 WHERE scope=NEW.scope AND token=NEW.token;
      END;
    CREATE INDEX IF NOT EXISTS history_record_snapshot ON history(scope,id,hash,revision,provenance,sequence);
    CREATE INDEX IF NOT EXISTS history_scope_sequence ON history(scope,sequence);
    CREATE INDEX IF NOT EXISTS history_record_sequence ON history(scope,id,sequence);
    CREATE TABLE IF NOT EXISTS lifecycle_guards_v1 (binding TEXT NOT NULL, id TEXT NOT NULL, lifecycle TEXT NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(binding,id)) STRICT;
    CREATE TABLE IF NOT EXISTS keyword_withdrawals_v1 (binding TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(binding,id)) STRICT;
    CREATE TABLE IF NOT EXISTS keyword_state_v1 (binding TEXT PRIMARY KEY, snapshot TEXT NOT NULL, indexed_at TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS recent_requests_v1 (
      scope TEXT NOT NULL, request TEXT NOT NULL, operation TEXT, target_id TEXT, at TEXT, reason TEXT, replacement_id TEXT,
      PRIMARY KEY(scope,request)
    );
    CREATE TABLE IF NOT EXISTS recent_records_v1 (
      scope TEXT NOT NULL, request TEXT NOT NULL, ordinal INTEGER NOT NULL, id TEXT, hash TEXT, revision, actor TEXT, kind TEXT, type TEXT, title TEXT,
      PRIMARY KEY(scope,request,ordinal)
    );
    CREATE TABLE IF NOT EXISTS session_activity (
      sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, agent_id TEXT NOT NULL,
      session_key TEXT NOT NULL, session_id TEXT NOT NULL, call_id TEXT NOT NULL,
      operation TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL,
      record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      UNIQUE(scope,agent_id,session_id,call_id,operation,action,record_id,revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS session_activity_session ON session_activity(scope,agent_id,session_key,session_id,sequence);
    CREATE TABLE IF NOT EXISTS scribe_checkpoints_v1 (
      scope TEXT NOT NULL, agent_id TEXT NOT NULL, scribe TEXT NOT NULL, key TEXT NOT NULL,
      state TEXT NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,
      PRIMARY KEY(scope,agent_id,scribe,key)
    ) STRICT;`);
}

const admitted = new Set<string>();

export class SqliteIdentityStore implements IdentityStore {
  private readonly keepOpenMs: number;
  private readonly readOnly: boolean;
  private readonly busyTimeoutMs: number;
  private retained?: {
    db: DatabaseSync;
    dev: number;
    ino: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  private activeDepth = 0;
  constructor(
    private readonly filename: string,
    options?: { keepOpenMs?: number; readOnly?: boolean; busyTimeoutMs?: number },
  ) {
    this.keepOpenMs = Math.max(0, options?.keepOpenMs ?? 0);
    this.readOnly = options?.readOnly ?? false;
    this.busyTimeoutMs = options?.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  }
  close(): void {
    const retained = this.retained;
    this.retained = undefined;
    if (!retained) {
      return;
    }
    if (retained.timer) {
      clearTimeout(retained.timer);
      retained.timer = undefined;
    }
    if (retained.db.isOpen) {
      retained.db.close();
    }
  }
  private scheduleIdleClose(): void {
    const retained = this.retained;
    if (!retained || this.keepOpenMs <= 0 || this.activeDepth > 0) {
      return;
    }
    if (retained.timer) {
      clearTimeout(retained.timer);
    }
    retained.timer = setTimeout(() => {
      if (this.retained === retained && this.activeDepth === 0) {
        this.close();
      }
    }, this.keepOpenMs);
    retained.timer.unref?.();
  }
  withDatabase<T>(run: (db: DatabaseSync) => T): T {
    try {
      if (realpathSync(path.dirname(this.filename)) !== path.dirname(this.filename)) {
        this.close();
        throw unavailable();
      }
    } catch {
      this.close();
      throw unavailable();
    }
    const existing = this.retained;
    if (existing) {
      let currentStat: ReturnType<typeof lstatSync> | undefined;
      try {
        currentStat = lstatSync(this.filename);
      } catch {
        currentStat = undefined;
      }
      if (
        currentStat &&
        currentStat.isFile() &&
        !currentStat.isSymbolicLink() &&
        currentStat.nlink === 1 &&
        currentStat.dev === existing.dev &&
        currentStat.ino === existing.ino &&
        existing.db.isOpen &&
        admitted.has(`${currentStat.dev}:${currentStat.ino}`) &&
        isKnowledgeSchemaCurrent(existing.db, stateSchema())
      ) {
        if (existing.timer) {
          clearTimeout(existing.timer);
          existing.timer = undefined;
        }
        this.activeDepth += 1;
        try {
          return run(existing.db);
        } finally {
          this.activeDepth -= 1;
          if (!existing.db.isOpen || existing.db.isTransaction) {
            this.close();
          } else {
            this.scheduleIdleClose();
          }
        }
      }
      this.close();
    }
    let created = false;
    if (!this.readOnly) {
      try {
        const fd = openSync(
          this.filename,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        closeSync(fd);
        created = true;
      } catch (e) {
        // SAFETY: Node filesystem calls reject with errno exceptions.
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
          throw unavailable();
        }
      }
    }
    const before = lstatSync(this.filename, { throwIfNoEntry: false });
    if (!before?.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
      throw unavailable();
    }
    const db = observeSqliteConnection(
      openNodeSqliteDatabase(this.filename, {
        timeout: this.busyTimeoutMs,
        readOnly: this.readOnly,
      }),
    );
    let verifiedIdentity: { dev: number; ino: number } | undefined;
    this.activeDepth += 1;
    try {
      const current = isKnowledgeSchemaCurrent(db, stateSchema());
      const after = lstatSync(this.filename);
      if (before.dev !== after.dev || before.ino !== after.ino || after.nlink !== 1) {
        throw unavailable();
      }
      const physical = `${after.dev}:${after.ino}`;
      if (this.readOnly) {
        if (!current) {
          throw unavailable();
        }
      } else if (created || !admitted.has(physical) || !current) {
        this.admit(db, created, after.size === 0);
        admitted.add(physical);
      }
      verifiedIdentity = { dev: after.dev, ino: after.ino };
      return run(db);
    } finally {
      this.activeDepth -= 1;
      if (
        verifiedIdentity &&
        this.keepOpenMs > 0 &&
        !this.retained &&
        db.isOpen &&
        !db.isTransaction
      ) {
        this.retained = { db, dev: verifiedIdentity.dev, ino: verifiedIdentity.ino };
        this.scheduleIdleClose();
      } else if (db.isOpen) {
        db.close();
      }
    }
  }
  private admit(db: DatabaseSync, created: boolean, empty: boolean) {
    try {
      ensureKnowledgeSchema(db, stateSchema(empty));
    } catch (e) {
      throw e instanceof UnrecognizedSchema ? unavailable() : e;
    }
    if (created) {
      syncKnowledgeDirectory(path.dirname(this.filename));
    }
    installAdditiveTables(db);
  }
  async lookup(key: string): Promise<Manifest | undefined> {
    return this.withDatabase((db) => {
      const row = db.prepare("SELECT manifest FROM identities WHERE agent_key = ?").get(key);
      if (!row) {
        return undefined;
      }
      const value: unknown = JSON.parse(String(row.manifest));
      if (!Check(Manifest, value)) {
        throw unavailable();
      }
      return value;
    });
  }
  async registerIfAbsent(key: string, value: Manifest): Promise<boolean> {
    if (!Check(Manifest, value)) {
      throw unavailable();
    }
    return this.withDatabase((db) => registerIdentity(db, key, JSON.stringify(value)));
  }
}

export function registerIdentity(db: DatabaseSync, key: string, manifest: string): boolean {
  const result = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StorageTables>(db)
      .insertInto("identities")
      .values({ agent_key: key, manifest })
      .onConflict((oc) => oc.doNothing()),
  );
  return result.numAffectedRows === 1n;
}
