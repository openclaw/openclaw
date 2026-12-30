import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

test(
  "mixed housekeeping cannot starve eligible installation eviction",
  { skip: process.platform === "win32" },
  async (t) => {
    assert.equal(process.env.OPENCLAW_PR_DEFER_CACHE_COLLECTION, undefined);
    // openclaw-temp-dir: allow dependency-free fixture with exact cleanup.
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), `openclaw-pr-anchor-v3.${process.pid}.budget-`)),
    );
    const created = lstatSync(root);
    t.after(() => {
      const current = lstatSync(root);
      assert.equal(current.dev, created.dev);
      assert.equal(current.ino, created.ino);
      rmSync(root, { recursive: true });
      assert.equal(existsSync(root), false);
    });
    const api = await import("../../scripts/pr-lib/cache-lifetime.mjs");
    const cache = join(root, "cache");
    api.withDependencyCacheLock(cache, () => {});
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
    const identity = (path) => {
      const stat = lstatSync(path, { bigint: true });
      return ["dev", "ino", "uid", "mode"].map((key) => String(stat[key]));
    };
    const key = (index) => index.toString(16).padStart(64, "0");
    const entries = new Map();
    const install = (index, settled, lastUsed) => {
      const path = join(cache, key(index));
      mkdirSync(path, { mode: 0o700 });
      db.prepare("INSERT INTO installations VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        key(index),
        ...identity(path),
        settled,
        lastUsed,
      );
      entries.set(index, path);
      return path;
    };
    try {
      for (let index = 0; index < 7; index++) {
        install(index, 1, index + 10);
      }
      const current = install(100, 1, 50);
      const held = install(101, 0, 2);
      db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)").run(
        key(101),
        root,
        ...identity(root),
      );
      const anchor = join(root, `openclaw-pr-anchor-v3.${process.pid}.finished`);
      mkdirSync(anchor, { mode: 0o700 });
      const lease = join(cache, `lifetime-${process.pid}-abcdef`);
      closeSync(openSync(lease, "wx", 0o600));
      db.prepare("INSERT INTO operation_lifetimes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)").run(
        anchor,
        ...identity(anchor),
        lease,
        ...identity(lease),
      );
      install(8, 0, 100);
      db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)").run(
        key(8),
        anchor,
        ...identity(anchor),
      );
      db.prepare("UPDATE owner SET sequence = 100 WHERE id = 1").run();
      const stages = [];
      for (let index = 0; index < 6; index++) {
        const stage = join(cache, `install-${process.pid}-${index}`);
        mkdirSync(stage, { mode: 0o700 });
        stages.push(stage);
        db.prepare(
          "INSERT INTO dependency_transitions VALUES (?, ?, 'install', ?, ?, ?, ?, ?, ?, ?)",
        ).run(stage, key(200 + index), anchor, ...identity(anchor).slice(0, 2), ...identity(stage));
      }
      const protectedPaths = [
        root,
        current,
        held,
        ...[4, 5, 6, 8].map((index) => entries.get(index)),
      ];
      const protectedIdentities = protectedPaths.map(identity);
      const paths = [...entries.values(), anchor, ...stages];
      const retired = api.withDependencyCacheLock(cache, (lock) =>
        api.collectUnusedDependencyCaches(lock, current),
      );
      for (const path of retired) {
        rmSync(path, { recursive: true });
      }
      assert.equal(paths.length - paths.filter(existsSync).length, 4);
      assert.equal(existsSync(anchor), false);
      assert.equal(existsSync(entries.get(4)), true, "current must not displace newest-four key 4");
      assert.equal(
        existsSync(entries.get(3)),
        false,
        "eligible installation starved behind housekeeping",
      );
      assert.equal(
        existsSync(entries.get(2)),
        true,
        "selection must reflect newly settled entries",
      );
      assert.equal(stages.filter(existsSync).length, 4);
      assert.deepEqual(protectedPaths.map(identity), protectedIdentities);
      assert.equal(
        db.prepare("SELECT settled FROM installations WHERE key = ?").get(key(8)).settled,
        1,
      );
      assert.equal(db.prepare("SELECT count(*) AS n FROM holds").get().n, 1);
      const published = join(cache, key(205));
      db.prepare("UPDATE dependency_transitions SET entry_key = ? WHERE kind = 'install'").run(
        key(205),
      );
      renameSync(stages[2], published);
      const replay = () =>
        api.withDependencyCacheLock(cache, (lock) =>
          api.collectUnusedDependencyCaches(lock, published),
        );
      const recorded = identity(published);
      const update = db.prepare("UPDATE dependency_transitions SET ino = ? WHERE path = ?");
      update.run(identity(stages[3])[1], stages[2]);
      assert.throws(replay, /publication identity changed/);
      update.run(recorded[1], stages[2]);
      const other = join(root, "other-publication");
      renameSync(stages[3], other);
      assert.throws(replay, /ambiguous/);
      renameSync(other, stages[3]);
      assert.deepEqual(identity(published), recorded);
      const detached = replay();
      for (const path of detached) {
        rmSync(path, { recursive: true });
      }
      assert.deepEqual(stages.filter(existsSync), []);
      assert.equal(existsSync(published), false, "same-key prerequisites need all four slots");
      assert.equal(detached.length, 0);
      assert.equal(existsSync(held), true);
    } finally {
      db.close();
    }
  },
);
