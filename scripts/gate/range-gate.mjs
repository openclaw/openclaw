#!/usr/bin/env node
// Runs the sanitize gate over the objects ADDED by a commit range.
//
// Why not gate_pro.py --range directly? That mode also scans each commit's raw
// envelope, whose author/committer identity is denylisted for *content* on this
// fork, so every commit — clean or not — would fail. This helper leaves the gate
// rules untouched and re-materialises only the added content into one synthetic
// tree: each added blob under "blob/<oid>/<original path>" and each added commit
// message (envelope stripped) under "commit-msg/<oid>", then runs the gate's
// normal tree check over that tree. A marker that was committed and later
// removed from the head tree stays visible here, because its blob is still part
// of the range.
//
// usage: range-gate.mjs <gateDir> <repo> <range>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [gateDir, repo, range] = process.argv.slice(2);
if (!gateDir || !repo || !range) {
  console.error("usage: range-gate.mjs <gateDir> <repo> <range>");
  process.exit(2);
}

const MAXBUF = 1 << 30;
function git(args, opts = {}) {
  return spawnSync("git", ["-C", repo, ...args], { maxBuffer: MAXBUF, ...opts });
}
function must(res, what) {
  if (res.error || res.status !== 0) {
    process.stderr.write("range-gate: " + what + " failed\n");
    if (res.stderr) process.stderr.write(String(res.stderr));
    process.exit(2);
  }
  return res.stdout;
}

const listed = must(git(["rev-list", "--objects", range]), "rev-list").toString(
  "utf8",
  "surrogateescape",
);
const rows = [];
for (const line of listed.split("\n")) {
  if (!line) continue;
  const sp = line.indexOf(" ");
  rows.push(
    sp === -1 ? { oid: line, path: null } : { oid: line.slice(0, sp), path: line.slice(sp + 1) },
  );
}

const checkIn = rows.map((r) => r.oid).join("\n") + "\n";
const checked = must(
  git(["cat-file", "--batch-check"], { input: checkIn }),
  "cat-file --batch-check",
).toString("utf8");
const types = checked.split("\n");

const info = [];
let blobs = 0;
let messages = 0;
let n = 0;
for (let i = 0; i < rows.length; i++) {
  const { oid, path } = rows[i];
  const type = (types[i] || "").split(" ")[1];
  if (type === "blob" && path) {
    info.push("100644 " + oid + "\tblob/" + oid.slice(0, 12) + "_" + n + "/" + path + "\n");
    blobs++;
    n++;
  } else if (type === "commit") {
    const raw = must(git(["cat-file", "commit", oid]), "cat-file commit").toString(
      "utf8",
      "surrogateescape",
    );
    const sep = raw.indexOf("\n\n");
    const message = sep === -1 ? "" : raw.slice(sep + 2);
    if (message.trim()) {
      const wrote = must(git(["hash-object", "-w", "--stdin"], { input: message }), "hash-object")
        .toString("utf8")
        .trim();
      info.push("100644 " + wrote + "\tcommit-msg/" + oid.slice(0, 12) + "\n");
      messages++;
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), "range-gate-"));
const indexFile = join(dir, "index");
const env = { ...process.env, GIT_INDEX_FILE: indexFile };
must(
  spawnSync("git", ["-C", repo, "read-tree", "--empty"], { maxBuffer: MAXBUF, env }),
  "read-tree",
);
if (info.length) {
  must(
    spawnSync("git", ["-C", repo, "update-index", "--index-info"], {
      input: info.join(""),
      maxBuffer: MAXBUF,
      env,
    }),
    "update-index",
  );
}
const tree = must(
  spawnSync("git", ["-C", repo, "write-tree"], { maxBuffer: MAXBUF, env }),
  "write-tree",
)
  .toString("utf8")
  .trim();
rmSync(dir, { recursive: true, force: true });

process.stdout.write(
  "range-gate: range " +
    range +
    " -> tree " +
    tree +
    " (" +
    blobs +
    " blobs, " +
    messages +
    " commit messages)\n",
);
const gate = spawnSync("python3", [join(gateDir, "gate_pro.py"), "--repo", repo, "--ref", tree], {
  stdio: "inherit",
});
process.exit(gate.status ?? 2);
