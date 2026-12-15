import { strict as assert } from "node:assert";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";

const [mode, input] = process.argv.slice(2);
assert(input && ["seed", "hold", "inspect"].includes(mode), "usage: <seed|hold|inspect> <owned database path>");
const database = resolve(input);
const wal = database + "-wal";
const mainBytes = () => statSync(database).size;
const walBytes = () => existsSync(wal) ? statSync(wal).size : 0;
const lockStart = 0x40000000;
if (mode === "seed") {
  assert(!existsSync(database) && !existsSync(wal) && !existsSync(database + "-shm"));
  using db = new DatabaseSync(database);
  db.exec("PRAGMA page_size=65536; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE payload(id INTEGER PRIMARY KEY, body BLOB); CREATE TABLE proof(marker TEXT PRIMARY KEY);");
  const insert = db.prepare("INSERT INTO payload(body) VALUES (zeroblob(?))");
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < 132; i++) insert.run(8 * 1024 * 1024);
  db.exec("COMMIT");
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
  assert(mainBytes() > lockStart + 512);
  console.log(JSON.stringify({ phase: mode, mainBytes: mainBytes(), walBytes: walBytes() }));
} else if (mode === "hold") {
  using db = new DatabaseSync(database);
  assert(mainBytes() > lockStart + 512);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.prepare("PRAGMA schema_version").get();
  db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK");
  db.exec("BEGIN EXCLUSIVE; INSERT INTO proof VALUES ('retained-WAL-205701'); COMMIT");
  assert(walBytes() > 32);
  console.log(JSON.stringify({ phase: mode, pid: process.pid, mainBytes: mainBytes(), walBytes: walBytes(), lockMode: db.prepare("PRAGMA locking_mode").get().locking_mode }));
  process.stdin.resume();
  await once(process.stdin, "end");
} else {
  using db = new DatabaseSync(database, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS rows FROM payload").get().rows, 132);
  assert.equal(db.prepare("SELECT marker FROM proof").get().marker, "retained-WAL-205701");
  assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
  console.log(JSON.stringify({ phase: mode, mainBytes: mainBytes(), walBytes: walBytes(), rows: 132, marker: true, quickCheck: "ok" }));
}
