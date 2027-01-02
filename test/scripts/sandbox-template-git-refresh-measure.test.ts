import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const source = resolve("scripts/perf/sandbox-template-git-refresh-measure.mjs");
const observer = resolve("scripts/perf/sandbox-template-git-checkout.c");

function fixture() {
  const base = dirs.make("git-refresh-");
  const repo = join(base, "fixture");
  const root = join(base, "scratch");
  const bin = join(base, "tools");
  const output = join(base, "report");
  const script = join(base, "measure.mjs");
  const bun = execFileSync(
    requirePinnedBun(),
    ["--no-install", "-e", "process.stdout.write(process.execPath)"],
    { encoding: "utf8", timeout: 15000 },
  );
  execFileSync(bun, ["build", source, "--target=bun", "--packages=external", "--outfile", script]);
  symlinkSync(resolve("node_modules"), join(base, "node_modules"), "dir");
  execFileSync("cc", [
    "-O2",
    "-std=c17",
    "-Wall",
    "-Wextra",
    "-Werror",
    observer,
    "-o",
    join(base, "sandbox-template-git-checkout"),
  ]);
  mkdirSync(bin);
  for (const name of ["git", "uname"]) {
    symlinkSync(
      execFileSync("/bin/sh", ["-c", 'command -v "$1"', "lookup", name], {
        encoding: "utf8",
      }).trim(),
      join(bin, name),
    );
  }
  const env = {
    PATH: bin,
    HOME: base,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-C", repo, ...args],
      { env, encoding: "utf8" },
    ).trim();
  mkdirSync(join(repo, "src/group-100"), { recursive: true });
  writeFileSync(join(repo, "src/group-100/file-10000.txt"), "retained\n");
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lock\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "source.txt"), "base\n");
  git("init", "--quiet", "--template=", "-b", "fixture-base");
  git("add", ".");
  git("commit", "-qm", "base");
  for (const tag of ["initial", "source-one", "source-two"]) {
    git("checkout", "-qb", "fixture-" + tag, "fixture-base");
    writeFileSync(join(repo, "source.txt"), tag + "\n");
    git("commit", "-qam", tag);
  }
  function tool(name: string, body: string) {
    writeFileSync(join(bin, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o700 });
  }
  tool("mount", 'test "$4" = loop,nodev,nosuid && test -f "$5" && test -d "$6"');
  tool("umount", 'test -d "$1" && echo done > "$HOME/unmounted"');
  tool("mkfs.btrfs", 'test -f "$1"');
  tool("findmnt", "echo btrfs rw");
  tool(
    "btrfs",
    [
      'case "$1 $2" in',
      '"subvolume create") /bin/mkdir "$3";;',
      '"subvolume snapshot") /bin/cp -a "$3" "$4";;',
      '"subvolume delete") test -d "$3";;',
      '"filesystem sync") test ! -e "$HOME/started" || exit 42; echo start > "$HOME/started";;',
      "*) exit 43;;",
      "esac",
    ].join("\n"),
  );
  const args = ["--no-install", script, "--fixture", repo, "--root", root, "--output", output];
  const run = (...extra: string[]) =>
    spawnSync(bun, [...args, ...extra], { env, encoding: "utf8", timeout: 15000 });
  const report = () => JSON.parse(readFileSync(join(output, "results.json"), "utf8"));
  return { root, output, bun, args, env, git, run, report, tool };
}

describe.runIf(process.platform === "linux")("sandbox template Git refresh", () => {
  it("rejects occupied paths and the wrong ancestry before allocating the image", () => {
    const { root, run, git, report } = fixture();
    expect(run("--database-gib", "1.5").stderr).toContain("whole number");
    mkdirSync(root);
    const owned = join(root, "keep");
    writeFileSync(owned, "private");
    expect(run().stderr).toContain("empty root");
    expect(readFileSync(owned, "utf8")).toBe("private");
    unlinkSync(owned);
    git("commit", "--allow-empty", "-qm", "child instead of sibling");
    const same = run();
    expect(same.status).toBe(1);
    expect(same.stderr).toContain("Regenerate");
    expect(existsSync(join(root, "disk.img"))).toBe(false);
    expect(report()).toMatchObject({ complete: false, metrics: [], measurements: [] });
  });
  it("retains a validated sample and checkout I/O when the next flush fails", () => {
    const { root, run, report, git } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("failed (42)");
    expect(result.stderr.match(/FAILED \(exit 1\)/gu)).toHaveLength(1);
    const row = report();
    expect(row.complete).toBe(false);
    expect(row.measurements).toHaveLength(1);
    const [sample] = row.measurements;
    expect(sample).toMatchObject({
      arm: "small-control1-baseline",
      commit: git("rev-parse", "fixture-source-one"),
      changedPaths: 1,
    });
    expect(sample.identity.snapshot).toEqual(expect.objectContaining({ size: 9 }));
    expect(sample.packBytes).toBeGreaterThan(0);
    const checkout = row.metrics.find(
      (m: { arm: string; phase: string }) => m.arm === sample.arm && m.phase === "checkout",
    );
    expect(checkout.wallMs).toBeGreaterThan(0);
    expect(checkout.io.rchar).toBeGreaterThan(0);
    expect(checkout.io.write_bytes).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toEqual(sample);
    expect(existsSync(join(root, "home/unmounted"))).toBe(true);
  }, 20000);
  async function interrupt(
    { bun, args, env, report, root }: ReturnType<typeof fixture>,
    ready: () => boolean,
    ...extra: string[]
  ) {
    const probe = spawn(bun, [...args, ...extra], { env, timeout: 10000, killSignal: "SIGKILL" });
    const done = once(probe, "close");
    let stderr = "";
    probe.stderr.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    try {
      await expect.poll(ready, { interval: 5, timeout: 5000 }).toBe(true);
    } finally {
      probe.kill("SIGTERM");
      await done;
    }
    expect(probe.exitCode, stderr).toBe(143);
    expect(stderr.match(/FAILED \(exit 143\)/gu)).toHaveLength(1);
    expect(existsSync(join(root, "home/unmounted"))).toBe(true);
    expect(report()).toMatchObject({ complete: false, measurements: [] });
  }

  it("rolls back an interrupted storage load before seed creation", async () => {
    const probe = fixture();
    const file = join(probe.root, "btrfs/synthetic-sessions.sqlite");
    // Wait for dirty pages to spill so the signal lands inside the real transaction.
    await interrupt(
      probe,
      () => (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 4 * 1024 * 1024,
      "--database-gib",
      "1",
    );
    const count = execFileSync(
      probe.bun,
      [
        "--no-install",
        "-e",
        'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1], {readonly: true}); console.log(db.query("SELECT count(*) AS n FROM sessions").get().n);',
        file,
      ],
      { env: probe.env, encoding: "utf8", timeout: 5000 },
    );
    expect(count.trim()).toBe("0");
    expect(probe.report()).not.toHaveProperty("database");
    expect(existsSync(join(probe.root, "btrfs/seed"))).toBe(false);
  }, 20000);

  it("drains a stalled command and its descendant before unmounting", async () => {
    const probe = fixture();
    const marker = join(probe.root, "home/pids");
    probe.tool("btrfs", '/bin/sleep 12 &\necho "$$ $!" > "$HOME/pids"\nwait');
    await interrupt(
      probe,
      () => existsSync(marker) && /^\d+ \d+$/u.test(readFileSync(marker, "utf8").trim()),
    );
    for (const pid of readFileSync(marker, "utf8").trim().split(" ")) {
      expect(existsSync("/proc/" + pid)).toBe(false);
    }
  }, 15000);
});
