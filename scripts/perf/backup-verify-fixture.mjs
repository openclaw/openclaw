import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

if (process.argv[2] === "--indexed") {
  createIndexedFixture(process.argv[3]);
} else {
  createArchiveFixture();
}

function createIndexedFixture(root) {
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "openclaw.json"), "{}\n");
  const dir = path.join(root, "agents", "main", "agent");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "openclaw-agent.sqlite");
  using db = new DatabaseSync(file);
  db.exec(`
    PRAGMA page_size = 4096;
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 1;
    BEGIN;
    CREATE TABLE schema_meta (
      meta_key TEXT NOT NULL PRIMARY KEY, role TEXT NOT NULL, schema_version INTEGER NOT NULL,
      agent_id TEXT, app_version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO schema_meta VALUES ('primary', 'agent', 1, 'main', NULL, 1, 1);
    CREATE TABLE sessions (id TEXT NOT NULL PRIMARY KEY);
    CREATE TABLE events (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      seq INTEGER NOT NULL, ext TEXT NOT NULL, ts INTEGER NOT NULL, payload BLOB NOT NULL
    );
    WITH RECURSIVE s(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM s WHERE i < 4999)
      INSERT INTO sessions SELECT printf('session-%08x-0011-2233-445566778899', i) FROM s;
    WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 393215)
      INSERT INTO events SELECT i + 1, printf('session-%08x-0011-2233-445566778899', i % 5000),
        i / 5000, printf('%08x-89ab-4ac1-9912-%012x', (i * 2654435761) % 4294967296, i),
        1700000000000 + ((i * 982451653) % 4294967296), zeroblob(1024) FROM c;
    CREATE UNIQUE INDEX session_seq ON events(session_id, seq);
    CREATE UNIQUE INDEX by_external ON events(ext);
    CREATE INDEX by_time ON events(ts);
    COMMIT;
  `);
  console.log(JSON.stringify({ file, rows: 393216, size: fs.statSync(file).size }));
}

function createArchiveFixture() {
  const workspaceOnly = process.argv.includes("--workspace-only");
  const [stateDir, workspace] = process.argv.slice(2).filter((arg) => arg !== "--workspace-only");
  if (!stateDir || !workspace || !fs.existsSync(path.join(stateDir, "openclaw.json"))) {
    throw new Error("Supply a disposable initialized state directory and workspace directory.");
  }
  const block = Buffer.alloc(1024 * 1024, 32);
  for (let offset = 0; offset < 256 * 1024; offset += 32) {
    createHash("sha256").update(`backup-fixture-${offset}`).digest().copy(block, offset);
  }
  const stores = workspaceOnly
    ? []
    : [
        ["main", 4096],
        ["worker", 1024],
        ["research", 512],
      ];
  for (const [agent, rows] of stores) {
    const file = path.join(stateDir, "agents", agent, "agent", "openclaw-agent.sqlite");
    if (!fs.existsSync(file)) {
      throw new Error(`Initialize the agent before inflation: ${file}`);
    }
    using db = new DatabaseSync(file);
    db.exec("CREATE TABLE backup_benchmark (id INTEGER PRIMARY KEY, payload BLOB NOT NULL); BEGIN");
    const insert = db.prepare("INSERT INTO backup_benchmark VALUES (?, ?)");
    for (let row = 0; row < rows; row++) {
      insert.run(row, block);
    }
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    console.log(JSON.stringify({ file, rows, size: fs.statSync(file).size }));
  }
  fs.mkdirSync(workspace, { recursive: true });
  for (let index = 0; index < 12288; index++) {
    const dir = path.join(workspace, `project-${Math.floor(index / 128)}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `document-${index}.bin`), block.subarray(0, 65536));
  }
  console.log(JSON.stringify({ workspaceFiles: 12288, workspaceBytes: 805306368 }));
}
