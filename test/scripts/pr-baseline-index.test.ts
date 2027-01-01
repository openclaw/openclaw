import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createBaselineFixture } from "./pr-baseline-native.test-support.js";

const cases = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;
type Fixture = ReturnType<typeof createBaselineFixture>;

function indexProbe(f: Fixture, fail = false) {
  const binary = spawnSync("sh", ["-c", "command -v git"], {
    env: f.env,
    encoding: "utf8",
  }).stdout.trim();
  const calls = f.local("index-calls.jsonl");
  const proxy = f.local("index-probe");
  writeFileSync(
    proxy,
    `#!/usr/bin/env python3
import base64,json,os,sys
args=sys.argv[1:]
if args and args[0] in ('read-tree','update-index','write-tree','cat-file'):
 record={'command':args[0],'args':args,'index':os.environ.get('GIT_INDEX_FILE')}
 if args==['update-index','-z','--index-info']:
  payload=sys.stdin.buffer.read()
  record['input']=base64.b64encode(payload).decode()
 with open(${JSON.stringify(calls)},'a') as out: out.write(json.dumps(record)+'\\n')
 if 'input' in record:
  if ${fail ? "True" : "False"}: sys.stderr.write('fixture index failure\\n');sys.exit(86)
  import subprocess
  sys.exit(subprocess.run([${JSON.stringify(binary)},*args],input=payload).returncode)
os.execv(${JSON.stringify(binary)},[${JSON.stringify(binary)},*args])
`,
    { mode: 0o755 },
  );
  return {
    env: { OPENCLAW_PR_GIT: proxy },
    calls: () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as { command: string; args: string[]; index: string; input?: string },
        ),
  };
}

function batches(probe: ReturnType<typeof indexProbe>) {
  const updates = probe.calls().filter((call) => call.command === "update-index");
  expect(updates.length).toBeGreaterThan(0);
  const indexes = [...new Set(updates.map((call) => call.index))];
  return {
    calls: updates.length,
    payloads: indexes.map((index) =>
      Buffer.concat(
        updates
          .filter((call) => call.index === index)
          .map((call) => Buffer.from(call.input!, "base64")),
      ),
    ),
  };
}

describePosix("baseline index batches", () => {
  it("batches merge inputs while preserving real Git results", () => {
    const count = 24;
    const paths = Array.from({ length: count }, (_, index) => `docs/merge-${index}.md`);
    const content = (index: number, first = "first", last = "last") =>
      `${first} ${index}\n2\n3\n4\n5\n6\n${last} ${index}\n`;
    const f = createBaselineFixture(cases.make("pr-merge-batches-"), 1, "IMPORTANT", (repo) => {
      paths.forEach((path, index) => writeFileSync(join(repo, path), content(index)));
    });
    paths.forEach((path, index) => writeFileSync(join(f.worktree, path), content(index, "source")));
    f.prepGit("commit", "-qam", "fix: source merge fixture");
    f.approve();
    const source = f.prepGit("rev-parse", "HEAD");
    paths.forEach((path, index) =>
      writeFileSync(join(f.repo, path), content(index, "first", "baseline")),
    );
    f.git(f.repo, "commit", "-qam", "test: baseline merge fixture");
    const baseline = f.git(f.repo, "rev-parse", "HEAD");
    const fork = f.prepGit("merge-base", source, baseline);
    const inputs = new Set(
      [fork, source, baseline].flatMap((revision) =>
        paths.map((path) => f.prepGit("rev-parse", `${revision}:${path}`)),
      ),
    );
    const probe = indexProbe(f);
    const result = f.run(
      "prepare-baseline-refresh",
      ["--expected-head", source, "--baseline", baseline],
      probe.env,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    paths.forEach((path, index) => {
      expect(f.prepGit("show", `HEAD:${path}`)).toBe(content(index, "source", "baseline").trim());
    });
    const reads = probe.calls().filter(({ command }) => command === "cat-file");
    expect(reads.filter(({ args }) => args[1] === "blob" && inputs.has(args[2]!))).toEqual([]);
    expect(reads.some(({ args }) => args[1] === "--batch-check")).toBe(true);
    expect(reads.some(({ args }) => args[1] === "--batch")).toBe(true);
  });

  it("preserves real Git tree parity for ordered mixed records", () => {
    const initial: Record<string, string | Buffer> = {
      "docs/edit café.md": "first\n2\n3\n4\nlast\n",
      "docs/delete me.md": "delete\n",
      "docs/executable": "base executable\n",
      "docs/binary": Buffer.from("base\0binary"),
      "docs/resolved-delete": "base delete\n",
      "docs/resolved-add": "base add\n",
    };
    const f = createBaselineFixture(cases.make("pr-index-mixed-"), 1, "IMPORTANT", (repo) => {
      for (const [path, bytes] of Object.entries(initial)) {
        writeFileSync(join(repo, path), bytes);
      }
    });
    writeFileSync(join(f.worktree, "docs/edit café.md"), "source\n2\n3\n4\nlast\n");
    writeFileSync(join(f.worktree, "docs/new 空間.md"), "new file\n");
    writeFileSync(join(f.worktree, "docs/binary"), Buffer.from("source\0binary"));
    writeFileSync(join(f.worktree, "docs/resolved-delete"), "source delete\n");
    rmSync(join(f.worktree, "docs/delete me.md"));
    rmSync(join(f.worktree, "docs/resolved-add"));
    chmodSync(join(f.worktree, "docs/executable"), 0o755);
    f.prepGit("add", "-A");
    f.prepGit("commit", "-qm", "fix: mixed fixture");
    f.approve();
    const source = f.prepGit("rev-parse", "HEAD");
    writeFileSync(join(f.repo, "docs/edit café.md"), "first\n2\n3\n4\nbaseline\n");
    writeFileSync(join(f.repo, "docs/executable"), "upstream executable\n");
    writeFileSync(join(f.repo, "docs/binary"), Buffer.from("upstream\0binary"));
    writeFileSync(join(f.repo, "docs/resolved-delete"), "upstream delete\n");
    writeFileSync(join(f.repo, "docs/resolved-add"), "upstream add\n");
    f.git(f.repo, "commit", "-qam", "test: upstream fixture");
    const baseline = f.git(f.repo, "rev-parse", "HEAD");
    const fork = f.prepGit("merge-base", source, baseline);
    const entry = (revision: string, path: string) => {
      const match = /^(\d+) blob ([a-f0-9]+)\t/u.exec(f.prepGit("ls-tree", revision, "--", path));
      return match ? { mode: match[1], oid: match[2] } : null;
    };
    const resolutions = [
      ["docs/binary", Buffer.from("resolved\0binary")],
      ["docs/resolved-delete", null],
      ["docs/resolved-add", Buffer.from("replacement\n")],
    ] as const;
    f.writeLocal(
      "resolutions.json",
      JSON.stringify({
        version: 1,
        pr: 42,
        sourceHead: source,
        baselineHead: baseline,
        forkBase: fork,
        resolutions: resolutions.map(([path, bytes], index) => {
          const file = `resolved-${index}`;
          if (bytes) {
            f.writeLocal(file, bytes);
          }
          return {
            path,
            base: entry(fork, path),
            source: entry(source, path),
            baseline: entry(baseline, path),
            resolved: bytes
              ? { mode: "100644", file, sha256: createHash("sha256").update(bytes).digest("hex") }
              : null,
          };
        }),
      }),
    );
    const probe = indexProbe(f);
    const result = f.run(
      "prepare-baseline-refresh",
      [
        "--expected-head",
        source,
        "--baseline",
        baseline,
        "--resolutions",
        f.local("resolutions.json"),
      ],
      probe.env,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const batch = batches(probe);
    const payload = batch.payloads[0]!;
    const records = payload.toString().split("\0").filter(Boolean);
    const replacement = records.findIndex((line) => line.endsWith("\tdocs/resolved-add"));
    expect(records[replacement]).toMatch(/^0 /u);
    expect(records[replacement + 1]).toMatch(/^100644 .*\tdocs\/resolved-add$/u);
    const env = { ...f.env, GIT_INDEX_FILE: f.local("parity-index") };
    const git = (args: string[], input?: Buffer) => {
      const output = spawnSync("git", args, { cwd: f.worktree, env, input, encoding: "utf8" });
      expect(output.status, output.stderr).toBe(0);
      return output.stdout.trim();
    };
    git(["read-tree", baseline]);
    for (const record of records) {
      git(["update-index", "-z", "--index-info"], Buffer.from(`${record}\0`));
    }
    expect(git(["write-tree"])).toBe(f.prepGit("rev-parse", "HEAD^{tree}"));
    expect(f.prepGit("show", "HEAD:docs/edit café.md")).toBe("source\n2\n3\n4\nbaseline");
    expect(f.prepGit("show", "HEAD:docs/new 空間.md")).toBe("new file");
    expect(f.prepGit("ls-tree", "HEAD", "--", "docs/executable")).toMatch(/^100755 /u);
    expect(f.prepGit("ls-tree", "HEAD", "--", "docs/delete me.md", "docs/resolved-delete")).toBe(
      "",
    );
    expect(batch.calls).toBe(batch.payloads.length);
  });

  it("uses one index update per replay for input larger than a pipe buffer", () => {
    const f = createBaselineFixture(cases.make("pr-index-large-"), 1_100, "IMPORTANT", (repo) => {
      writeFileSync(join(repo, "docs/upstream.md"), "base\n");
    });
    const source = f.prepGit("rev-parse", "HEAD");
    const baseline = f.advanceMain("upstream", ["docs/upstream.md"]);
    const probe = indexProbe(f);
    const result = f.run(
      "prepare-baseline-refresh",
      ["--expected-head", source, "--baseline", baseline],
      probe.env,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const batch = batches(probe);
    for (const payload of batch.payloads) {
      expect(payload.length).toBeGreaterThan(64 * 1024);
      expect(payload.toString().split("\0").filter(Boolean)).toHaveLength(1_100);
    }
    expect(f.prepGit("show", "HEAD:docs/fix-1099.md")).toBe("corrected");
    expect(f.prepGit("show", "HEAD:docs/upstream.md")).toBe("upstream");
    expect(batch.calls).toBe(batch.payloads.length);
  });

  it("rejects a failed batch before writing a tree or publishing preparation state", () => {
    const f = createBaselineFixture(cases.make("pr-index-failure-"), 2, "IMPORTANT", (repo) => {
      writeFileSync(join(repo, "docs/upstream.md"), "base\n");
    });
    const source = f.prepGit("rev-parse", "HEAD");
    const baseline = f.advanceMain("upstream", ["docs/upstream.md"]);
    const before = f.snapshot(["review.json", "correction-review.json", "prep-context.env"]);
    const probe = indexProbe(f, true);
    const result = f.run(
      "prepare-baseline-refresh",
      ["--expected-head", source, "--baseline", baseline],
      probe.env,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fixture index failure");
    expect(probe.calls().map((call) => call.command)).not.toContain("write-tree");
    expect(f.prepGit("rev-parse", "HEAD")).toBe(source);
    f.expectSnapshot(before);
    f.expectAbsent("prepare-baseline.json", "review-transition.json");
  });
});
