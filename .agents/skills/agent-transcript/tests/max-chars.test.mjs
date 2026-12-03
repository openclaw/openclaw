import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/agent-transcript", import.meta.url));

test("append-body rejects invalid limits without overwriting the destination", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "transcript-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = join(dir, "session.jsonl");
  const body = join(dir, "body.md");
  writeFileSync(session, JSON.stringify({ type: "user", text: "synthetic conversation" }));
  writeFileSync(body, "original");
  const args = [
    cli,
    "append-body",
    "--session",
    session,
    "--body",
    body,
    "--out",
    body,
    "--max-chars",
  ];
  for (const value of [[], ["typo"], ["-1"], ["Infinity"]]) {
    const result = spawnSync(process.execPath, [...args, ...value], { encoding: "utf8" });
    assert.match(result.stderr, /--max-chars requires/);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(body, "utf8"), "original");
  }
  assert.equal(spawnSync(process.execPath, [...args, "16"]).status, 0);
  assert.match(readFileSync(body, "utf8"), /transcript truncated to 16 chars/);
});
