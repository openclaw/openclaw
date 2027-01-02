import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, loadavg } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fixtureFileUrl, importFixtureHistory } from "./fixture-git.mts";
import { resolveFixturePath } from "./fixture-path.mts";

const usage = "Usage: node scripts/perf/publication-ref-completeness-fixture.mjs <new-root>";
const packCount = 1609;
const lines = (rows) => rows.join("\n") + "\n";
const read = (file) => readFileSync(file, "utf8");
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
const log = (value) => console.log(JSON.stringify(value));

function* branches(base) {
  for (let i = 0; i < 13180; i++) {
    const ref =
      i < 3164
        ? "refs/heads/session-" + i
        : i < 8485
          ? "refs/remotes/session/branch-" + i
          : "refs/openclaw/snapshot-" + i;
    let branch = "";
    for (let step = 0; step < 20; step++) {
      const message = "branch " + i + " commit " + step;
      branch +=
        "commit " +
        ref +
        "\n" +
        "committer Fixture <fixture@example.invalid> " +
        (1800000000 + step) +
        " +0000\n" +
        "data " +
        message.length +
        "\n" +
        message +
        "\n" +
        (step === 0 ? "from " + base + "\n" : "") +
        "\n";
    }
    yield branch;
  }
}

function fixtureGit(root) {
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "1700000000 +0000",
    GIT_COMMITTER_DATE: "1700000000 +0000",
  };
  const invoke = (command, args, input, extra) => {
    const result = spawnSync(command, args, {
      input,
      encoding: "utf8",
      env: extra ? { ...env, ...extra } : env,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.signal) {
      throw new Error(command + " terminated by " + result.signal);
    }
    return result;
  };
  function git(cwd, args, input, extra) {
    const result = invoke("git", ["-C", cwd, ...args], input, extra);
    assert.equal(result.status, 0, result.stderr || "git " + args[0] + " failed");
    return result.stdout.trim();
  }
  return { env, git, invoke };
}

async function prepare(root, { env, git }) {
  const repo = join(root, "base");
  const origin = join(root, "origin.git");
  const url = fixtureFileUrl(origin);
  git(root, ["init", "--bare", "--initial-branch=main", origin]);
  git(origin, ["config", "uploadpack.allowFilter", "true"]);
  git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(origin, ["config", "gc.auto", "0"]);
  function makeTree(contents) {
    const blob = git(origin, ["hash-object", "-w", "--stdin"], contents);
    return git(origin, ["mktree"], "100644 blob " + blob + "\tfile.txt\n");
  }
  const tree = makeTree("synthetic base\n");
  const base = git(origin, ["commit-tree", tree], "base\n");
  git(origin, ["update-ref", "refs/heads/main", base]);
  git(root, ["clone", "--filter=blob:none", "--no-checkout", url, repo]);
  const run = (args, input) => git(repo, args, input);
  run(["config", "gc.auto", "0"]);
  run(["config", "gc.autoPackLimit", "0"]);
  run(["config", "maintenance.auto", "false"]);
  const second = run(["commit-tree", tree], "second root\n");
  run(["update-ref", "refs/heads/second-root", second]);
  let parent = second;
  for (let layer = 0; layer < 3; layer++) {
    for (let i = 0; i < 30; i++) {
      parent = run(["commit-tree", tree, "-p", parent], "graph " + layer + " " + i + "\n");
    }
    run(["update-ref", "refs/heads/graph", parent]);
    run(["commit-graph", "write", "--reachable", "--split=no-merge"]);
  }
  await importFixtureHistory(root, repo, env, branches(base));
  const objects = run([
    "rev-list",
    "--all",
    "--objects",
    "--missing=allow-any",
    "--no-object-names",
  ]).split("\n");
  const objectDirectory = join(repo, ".git/objects");
  const packs = join(objectDirectory, "pack");
  const initial = readdirSync(packs);
  for (let i = 0; i < packCount; i++) {
    const group = [];
    for (let j = i; j < objects.length; j += packCount) {
      group.push(objects[j]);
    }
    const id = run(
      ["pack-objects", "--window=0", "--threads=1", join(packs, "pack")],
      lines(group),
    );
    writeFileSync(join(packs, "pack-" + id + ".promisor"), "");
  }
  for (const file of initial) {
    unlinkSync(join(packs, file));
  }
  for (let i = 0; i < 321; i++) {
    run(["update-ref", "refs/tags/tag-" + i, base]);
  }
  for (let i = 0; i < 15; i++) {
    run(["update-ref", "refs/fixture/trees-" + i, tree]);
    const blob = run(["hash-object", "-w", "--stdin"], "ref blob " + i + "\n");
    run(["update-ref", "refs/fixture/blobs-" + i, blob]);
  }
  run(["pack-refs", "--all"]);
  const shallow = join(repo, ".git/shallow");
  writeFileSync(shallow, lines([base, second]));
  const target = git(
    origin,
    ["commit-tree", makeTree("new synthetic target\n"), "-p", base],
    "target\n",
  );
  git(origin, ["update-ref", "refs/heads/main", target]);
  writeFileSync(join(root, "target.txt"), target);
  writeFileSync(join(root, "base.txt"), base);
  const objectFormat = run(["rev-parse", "--show-object-format"]);
  const graphs = join(objectDirectory, "info/commit-graphs");
  const names = readdirSync(packs);
  const indexes = names.filter((name) => name.endsWith(".idx"));
  const shape = {
    refs: run(["for-each-ref", "--format=%(refname)"]).split("\n").length,
    packs: names.filter((name) => name.endsWith(".pack")).length,
    packEntries: objects.length,
    commitGraphLayers: readdirSync(graphs).filter((name) => /^graph-.*\.graph$/u.test(name)).length,
    shallowRoots: 2,
    partialFilter: run(["config", "remote.origin.partialclonefilter"]),
    packIndexBytes: indexes.reduce((size, name) => size + statSync(join(packs, name)).size, 0),
    objectFormat,
    gitVersion: run(["--version"]),
  };
  assert(shape.refs >= 13000 && shape.packs >= 1500);
  assert(!names.includes("multi-pack-index"));
  save(join(root, "shape.json"), shape);
  log(shape);
  return {
    repo,
    url,
    base,
    target,
    objectFormat,
    objectDirectory,
    packs,
    graphs,
    shallow,
    indexes,
  };
}

function offeredHaves(packet) {
  if (!statSync(packet, { throwIfNoEntry: false })) {
    return 0;
  }
  const needle = "fetch> have ";
  const buffer = Buffer.alloc(256 * 1024);
  const fd = openSync(packet, "r");
  let count = 0;
  let overlap = "";
  try {
    for (;;) {
      const length = readSync(fd, buffer);
      if (!length) {
        return count;
      }
      const text = overlap + buffer.toString("latin1", 0, length);
      for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
        count++;
      }
      overlap = text.slice(1 - needle.length);
    }
  } finally {
    closeSync(fd);
  }
}

function metrics(perf, native, packet) {
  const cpu = native.match(/([\d.]+) user\s+([\d.]+) sys/u);
  const rss = native.match(/(\d+)\s+maximum resident set size/u);
  assert(cpu && rss, "Expected macOS time -l CPU and memory counters");
  const phases = {};
  for (const line of perf.split("\n")) {
    const fields = line.split("|").map((field) => field.trim());
    if (fields[3] !== "region_leave") {
      continue;
    }
    const name = fields[8]?.match(/label:(.*)$/u)?.[1];
    if (name) {
      phases[name] = (phases[name] ?? 0) + Number(fields[6]) * 1000;
    }
  }
  const counts = Array.from(perf.matchAll(/write_pack_file\/wrote:(\d+)/gu), (match) =>
    Number(match[1]),
  );
  return {
    cpuMs: (Number(cpu[1]) + Number(cpu[2])) * 1000,
    rss: Number(rss[1]),
    phases,
    receivedObjects: counts.length ? counts.reduce((a, b) => a + b, 0) : null,
    offeredHaves: offeredHaves(packet),
  };
}

function measure(
  root,
  { repo, url, base, target, objectFormat, objectDirectory, packs, graphs, shallow, indexes },
  { git, invoke },
) {
  const results = [];
  const refs = join(repo, ".git/packed-refs");
  const originalRefs = read(refs);
  const listRefs = () => git(repo, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"]);
  const originalListing = listRefs();
  const originalShallow = read(shallow);
  const graph = () =>
    new Map(readdirSync(graphs).map((name) => [name, readFileSync(join(graphs, name))]));
  const originalGraph = graph();
  const initialPacks = new Set(readdirSync(packs));
  const midxPath = join(packs, "multi-pack-index");
  const fetch = [
    "-c",
    "core.hooksPath=" + devNull,
    "-c",
    "core.fsmonitor=false",
    "fetch",
    "--no-auto-maintenance",
    "--no-tags",
    "--no-write-fetch-head",
    "--recurse-submodules=no",
    "--negotiation-tip=" + base,
    "--filter=blob:none",
    "--",
    url,
    target,
  ];

  function timed(label, argv, { cwd = repo, input, extra } = {}) {
    const trace = join(root, label + ".perf"),
      packet = join(root, label + ".packet"),
      receipt = join(root, label + ".time");
    const started = performance.now();
    const { status: code, stderr } = invoke(
      "/usr/bin/time",
      ["-l", "-o", receipt, "git", "-C", cwd, ...argv],
      input,
      {
        GIT_TRACE2_PERF: trace,
        GIT_TRACE_PACKET: packet,
        ...extra,
      },
    );
    const wallMs = performance.now() - started;
    const row = {
      label,
      argv,
      code,
      wallMs,
      ...metrics(read(trace), read(receipt), packet),
      stderr,
      loadAfter: loadavg(),
    };
    results.push(row);
    save(join(root, "results.json"), results);
    log(row);
    assert.equal(code, 0, stderr || label);
  }

  function assertAbsent() {
    const result = invoke("git", ["-C", repo, "cat-file", "-e", target]);
    assert.equal(result.status, 1, result.stderr || "Target unexpectedly present in source");
  }

  function sample(label, { expectedRefs = originalRefs, mode } = {}) {
    const staging = mode ? mkdtempSync(join(root, "staging-")) : undefined;
    const cwd = staging ?? repo;
    const direct = mode === "direct";
    const extra = direct ? { GIT_OBJECT_DIRECTORY: objectDirectory } : undefined;
    try {
      if (staging) {
        git(root, ["init", "--bare", "--object-format=" + objectFormat, staging]);
        writeFileSync(join(staging, "shallow"), originalShallow);
        if (!direct) {
          writeFileSync(join(staging, "objects/info/alternates"), objectDirectory + "\n");
        }
      }
      const argv =
        mode && mode !== "default" ? ["-c", "core.alternateRefsCommand=true", ...fetch] : fetch;
      timed(label, argv, { cwd, extra });
      assert.equal(git(cwd, ["cat-file", "-t", target], undefined, extra), "commit");
      git(cwd, ["merge-base", "--is-ancestor", base, target], undefined, extra);
      if (staging) {
        assert.equal(read(join(staging, "shallow")), originalShallow);
        assert.equal(git(staging, ["for-each-ref", "--format=%(refname)"], undefined, extra), "");
        assert(!existsSync(join(staging, "FETCH_HEAD")));
        if (direct) {
          assert.equal(git(repo, ["cat-file", "-t", target]), "commit");
        } else {
          assertAbsent();
        }
      }
      assert.equal(read(refs), expectedRefs);
      if (expectedRefs === originalRefs) {
        assert.equal(listRefs(), originalListing);
      }
      assert.equal(read(shallow), originalShallow);
      assert.equal(git(repo, ["rev-parse", "HEAD"]), base);
    } finally {
      try {
        for (const name of readdirSync(packs)) {
          if (!initialPacks.has(name) && name !== "multi-pack-index") {
            unlinkSync(join(packs, name));
          }
        }
        assertAbsent();
      } finally {
        if (staging) {
          rmSync(staging, { recursive: true });
        }
      }
    }
  }

  for (let i = 0; i < 5; i++) {
    sample("baseline-" + i);
  }
  timed("write-midx", ["multi-pack-index", "write"]);
  const midx = readFileSync(midxPath);
  writeFileSync(join(root, "saved-midx"), midx);
  try {
    for (let i = 0; i < 5; i++) {
      sample("midx-" + i);
      unlinkSync(midxPath);
      sample("aa-" + i);
      writeFileSync(midxPath, midx);
    }
  } finally {
    rmSync(midxPath, { force: true });
  }
  for (const mode of ["reachable", "stdin-packs"]) {
    timed(
      "graph-" + mode + "-shallow",
      ["commit-graph", "write", "--" + mode, "--split=no-merge"],
      {
        input: mode === "stdin-packs" ? lines(indexes) : undefined,
      },
    );
  }
  log({ graphChanged: !isDeepStrictEqual(originalGraph, graph()) });
  for (let i = 0; i < 5; i++) {
    sample("graph-" + i);
  }
  const pruned = lines([
    "# pack-refs with: peeled fully-peeled sorted",
    ...originalRefs
      .split("\n")
      .filter(
        (line) => line.endsWith(" refs/heads/main") || line.endsWith(" refs/remotes/origin/main"),
      ),
  ]);
  try {
    writeFileSync(refs, pruned);
    for (let i = 0; i < 5; i++) {
      sample("pruned-" + i, { expectedRefs: pruned });
    }
  } finally {
    writeFileSync(refs, originalRefs);
  }
  const modes = ["default", "suppressed", "direct"];
  for (let i = 0; i < 5; i++) {
    for (const mode of i % 2 ? modes.toReversed() : modes) {
      sample("staging-" + mode + "-" + i, { mode });
    }
  }
  log({ complete: true, fixture: repo, restoredRefsAndShallow: true });
}

async function main() {
  const [out, ...rest] = process.argv.slice(2);
  if (out === "--help" && !rest.length) {
    console.log(usage);
    return;
  }
  if (!out || rest.length) {
    throw new Error(usage);
  }
  assert.equal(process.platform, "darwin", "Native CPU/RSS receipts require macOS time -l");
  const root = resolveFixturePath(isAbsolute(out) ? out : process.cwd() + sep + out);
  mkdirSync(root);
  const tools = fixtureGit(root);
  measure(root, await prepare(root, tools), tools);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  console.error("[publication-ref-completeness-fixture] FAILED (exit 1)");
  process.exitCode = 1;
}
