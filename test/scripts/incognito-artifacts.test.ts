import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { createSync as createTar } from "tar/raw";
import { afterEach, expect, test } from "vitest";
import { assertNoIncognitoArtifacts } from "../../scripts/e2e/lib/upgrade-survivor/incognito-artifacts.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const marker = "synthetic-private-transcript-marker";

test.each(["plain", "gzip", "zstd", "sqlite", "archive", "database-name"])(
  "rejects incognito leakage in %s artifacts",
  (kind) => {
    const root = tempDirs.make("incognito-artifacts-");
    const payload = Buffer.from(marker);
    const file = path.join(
      root,
      kind === "database-name" ? "incognito-openclaw-agent.sqlite-wal" : "snapshot",
    );
    if (kind === "sqlite" || kind === "archive") {
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE transcript_events(event_zstd BLOB)");
      db.prepare("INSERT INTO transcript_events VALUES (?)").run(zstdCompressSync(payload));
      db.close();
      if (kind === "archive") {
        createTar({ cwd: root, file: path.join(root, "backup.tar.gz"), gzip: true }, ["snapshot"]);
        fs.unlinkSync(file);
      }
    } else {
      fs.writeFileSync(
        file,
        kind === "gzip"
          ? gzipSync(payload)
          : kind === "zstd"
            ? zstdCompressSync(payload)
            : kind === "plain"
              ? payload
              : "",
      );
    }
    expect(() => assertNoIncognitoArtifacts([root], marker)).toThrow(
      kind === "database-name" ? "Incognito database artifact" : "Incognito content persisted",
    );
  },
);

test("accepts durable backups and inspects their compressed SQLite content", () => {
  const root = tempDirs.make("incognito-artifacts-");
  const db = new DatabaseSync(path.join(root, "snapshot"));
  db.exec("CREATE TABLE transcript_events(event_zstd BLOB)");
  db.prepare("INSERT INTO transcript_events VALUES (?)").run(
    zstdCompressSync(Buffer.from("durable")),
  );
  db.close();
  createTar({ cwd: root, file: path.join(root, "backup.tar.gz"), gzip: true }, ["snapshot"]);
  fs.unlinkSync(path.join(root, "snapshot"));
  expect(assertNoIncognitoArtifacts([root], marker)).toMatchObject({ archives: 1, databases: 1 });
});

test.skipIf(process.platform === "win32")(
  "inspects dangling links without skipping reachable content",
  () => {
    const root = tempDirs.make("incognito-artifact-links-");
    const durable = path.join(root, "durable");
    const link = path.join(root, "package.json");
    fs.writeFileSync(durable, "durable");
    fs.symlinkSync("removed-capture/node_modules/undici/package.json", link);
    expect(() => assertNoIncognitoArtifacts([root], marker)).not.toThrow();

    for (const target of [marker, "missing/incognito-openclaw-agent.sqlite"]) {
      fs.unlinkSync(link);
      fs.symlinkSync(target, link);
      expect(() => assertNoIncognitoArtifacts([root], marker)).toThrow(
        target === marker ? "Incognito content persisted" : "Incognito database artifact",
      );
    }
    fs.unlinkSync(link);
    fs.symlinkSync("durable", link);
    fs.writeFileSync(durable, marker);
    expect(() => assertNoIncognitoArtifacts([link], marker)).toThrow("Incognito content persisted");
    expect(() => assertNoIncognitoArtifacts([path.join(root, "missing-file")], marker)).toThrow(
      /ENOENT/,
    );
  },
);
