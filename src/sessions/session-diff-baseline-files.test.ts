import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  readMainDatabasePosixLocks,
  readSqliteShmPosixLocks,
} from "../infra/sqlite-posix-locks.test-support.js";
import * as execRunner from "../process/exec-runner.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { parseDiffInventoryZ } from "./session-diff-parser.js";
import { collectCheckoutDiff, collectCheckoutDiffBaseline } from "./session-diff.runtime.js";

// mock-isolation: a read-only checkout baseline must work without the workspace mutation module.
vi.mock("../agents/workspace-filesystem.js", () => {
  throw new Error("Read-only Git loaded workspace mutation support");
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

function git(root: string, ...args: string[]) {
  execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

function repository(): string {
  const root = tempDirs.make("session-diff-fingerprints-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@openclaw.test");
  git(root, "config", "commit.gpgsign", "false");
  return root;
}

function commit(root: string, message: string) {
  git(root, "add", ".");
  git(root, "commit", "-qm", message);
}

function storedFingerprint(
  name: string,
  descriptor: string,
  bytes: Buffer = Buffer.alloc(0),
  status = "added",
  oldPath = "",
  untracked = true,
): string {
  return createHash("sha256")
    .update([name, oldPath, status, untracked ? "untracked" : "tracked", descriptor].join("\0"))
    .update(bytes)
    .digest("hex");
}

it
  .skipIf(process.platform !== "linux" && process.platform !== "darwin")
  .each(["database", "hardlink", "memory-reindex"])(
  "preserves live SQLite locks for a %s candidate",
  async (kind) => {
    const root = repository();
    const state = path.join(root, "state");
    await fs.mkdir(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const directory = kind === "hardlink" ? tempDirs.make("session-diff-live-db-") : root;
    const databaseName =
      kind === "memory-reindex"
        ? "agent.sqlite.memory-reindex-11111111-2222-3333-4444-555555555555"
        : "agent.sqlite";
    const pathname = path.join(directory, databaseName);
    const { DatabaseSync } = requireNodeSqlite();
    const writer = new DatabaseSync(pathname);
    try {
      writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE notes(body TEXT); BEGIN; SELECT * FROM notes;",
      );
      if (kind === "hardlink") {
        await fs.link(pathname, path.join(root, "notes.txt"));
        await fs.link(`${pathname}-shm`, path.join(root, "mapping.txt"));
      }
      const locks = () => ({
        main: readMainDatabasePosixLocks(pathname),
        shm: readSqliteShmPosixLocks(`${pathname}-shm`),
      });
      const held = locks();
      expect(held.main).not.toEqual([]);
      expect(held.shm).not.toEqual([]);

      const baseline = await collectCheckoutDiffBaseline({ cwd: root });

      expect(locks()).toEqual(held);
      expect(baseline).toMatchObject({ files: [], truncated: true });
      const files = (await fs.readdir(root)).filter((name) => name !== ".git" && name !== "state");
      const diff = await collectCheckoutDiff({
        cwd: root,
        sessionId: "s1",
        baseline: {
          version: 1,
          root,
          sessionId: "s1",
          files: files.map((name) => ({ path: name, fingerprint: "old" })),
        },
      });
      expect(diff.files.map((file) => file.path).toSorted()).toEqual(files.toSorted());
      expect(locks()).toEqual(held);
    } finally {
      writer.close();
    }
  },
);

it("retains unchanged content when modification time changes during the display read", async () => {
  const root = repository();
  const file = path.join(root, "work.sqlite.ts");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const bytes = Buffer.from([0, 1, 255, 2, 0, 3]);
  await fs.writeFile(file, bytes, { mode: 0o640 });
  const stat = await fs.stat(file);
  const open = fs.open.bind(fs);
  let touched = false;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(async (...readArgs) => {
        const result = await read(...readArgs);
        await fs.utimes(file, stat.atime, new Date("2000-01-01T00:00:00Z"));
        touched = true;
        return result;
      });
    }
    return handle;
  });

  const baseline = await collectCheckoutDiffBaseline({ cwd: root });

  expect(touched).toBe(true);
  expect(baseline?.files).toEqual([
    {
      path: "work.sqlite.ts",
      fingerprint: storedFingerprint("work.sqlite.ts", `${stat.mode}\0${stat.size}`, bytes),
    },
  ]);
  expect(baseline?.truncated).toBeUndefined();
});

it("accepts only complete records in a bounded Git inventory", () => {
  const object = "b".repeat(40);
  const header = `:100644 100644 ${object} ${object} R100\0`;
  const first = `${header}old\tname\0new\nname\0`;
  for (const suffix of ["source", "source\0", "source\0dest"]) {
    const { entries, removedObjects } = parseDiffInventoryZ(first + header + suffix);
    expect(entries).toEqual([{ path: "new\nname", status: "renamed", oldPath: "old\tname" }]);
    expect([...removedObjects]).toEqual([["old\tname", `100644\0${object}`]]);
  }
});

it.skipIf(process.platform === "win32")(
  "preserves legacy matches while requiring object evidence for deletions and renames",
  async () => {
    const root = repository();
    await fs.writeFile(path.join(root, "old.txt"), "tracked bytes\n");
    await fs.writeFile(path.join(root, "deleted.txt"), "deleted bytes\n");
    commit(root, "base");
    git(root, "mv", "old.txt", "renamed.txt");
    await fs.unlink(path.join(root, "deleted.txt"));
    await fs.mkdir(path.join(root, "~"));
    const bytes = Buffer.from("literal path bytes\n");
    await fs.writeFile(path.join(root, "~", "draft.txt"), bytes);
    await fs.symlink("~/draft.txt", path.join(root, "link"));
    const renamed = await fs.stat(path.join(root, "renamed.txt"));
    const literal = await fs.stat(path.join(root, "~", "draft.txt"));
    const source = (name: string) =>
      execFileSync("git", ["-C", root, "rev-parse", "HEAD:" + name], {
        encoding: "utf8",
      }).trim();

    const baseline = await collectCheckoutDiffBaseline({ cwd: root });

    const unchanged = {
      link: storedFingerprint("link", "symlink:~/draft.txt"),
      "~/draft.txt": storedFingerprint("~/draft.txt", `${literal.mode}\0${literal.size}`, bytes),
    };
    const rename = (prefix: string) =>
      storedFingerprint(
        "renamed.txt",
        `${prefix}${renamed.mode}\0${renamed.size}`,
        Buffer.from("tracked bytes\n"),
        "renamed",
        "old.txt",
        false,
      );
    const deletion = (content: string) =>
      storedFingerprint("deleted.txt", content, undefined, "deleted", "", false);
    expect(
      Object.fromEntries(baseline?.files.map((entry) => [entry.path, entry.fingerprint]) ?? []),
    ).toEqual({
      ...unchanged,
      "deleted.txt": deletion(`100644\0${source("deleted.txt")}`),
      "renamed.txt": rename(`100644\0${source("old.txt")}\0`),
    });
    expect(baseline?.truncated).toBeUndefined();
    const legacy = { ...unchanged, "deleted.txt": deletion("deleted"), "renamed.txt": rename("") };
    const snapshot = {
      version: 1 as const,
      root,
      sessionId: "s1",
      files: Object.entries(legacy).map(([name, fingerprint]) => ({ path: name, fingerprint })),
    };
    const diff = await collectCheckoutDiff({
      cwd: root,
      sessionId: "s1",
      baseline: snapshot,
    });
    expect(diff).toMatchObject({
      files: [
        { path: "deleted.txt", status: "deleted" },
        { path: "renamed.txt", status: "renamed", oldPath: "old.txt" },
      ],
      additions: 0,
      deletions: 1,
    });
    git(root, "checkout", "-qb", "task");
    git(root, "restore", "--source=HEAD", "--staged", "old.txt");
    await fs.writeFile(path.join(root, "old.txt"), "replacement\nsecond line\n");
    git(root, "commit", "-qm", "replace source", "--", "old.txt");
    git(root, "rm", "-q", "old.txt");
    expect(
      await collectCheckoutDiff({
        cwd: root,
        sessionId: "s1",
        scope: "uncommitted",
        baseline: snapshot,
      }),
    ).toMatchObject({
      files: [
        { path: "deleted.txt", status: "deleted", deletions: 1 },
        { path: "old.txt", status: "deleted", deletions: 2 },
      ],
      additions: 0,
      deletions: 3,
    });
  },
);

it("keeps the per-file and aggregate byte caps while rejecting hardlinks", async () => {
  const root = repository();
  const fourMiB = Buffer.alloc(4 * 1024 * 1024);
  await fs.writeFile(path.join(root, "00-oversized.bin"), Buffer.alloc(fourMiB.length + 1));
  const outside = path.join(tempDirs.make("session-diff-outside-"), "retained.txt");
  await fs.writeFile(outside, "outside bytes\n");
  await fs.link(outside, path.join(root, "01-hardlink.txt"));
  const included = ["10-a.bin", "11-b.bin", "12-c.bin", "13-d.bin"];
  for (const name of included) {
    await fs.writeFile(path.join(root, name), fourMiB);
  }
  await fs.writeFile(path.join(root, "20-over-budget.txt"), "x");
  await fs.writeFile(path.join(root, "30-empty.txt"), "");

  const baseline = await collectCheckoutDiffBaseline({ cwd: root });

  expect(baseline?.files.map((entry) => entry.path)).toEqual([...included, "30-empty.txt"]);
  expect(baseline?.truncated).toBe(true);
  await expect(fs.readFile(outside, "utf8")).resolves.toBe("outside bytes\n");
});

it("bounds each baseline comparison and stores identical removals just once", async () => {
  const root = repository();
  const object = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
    input: "tracked\n",
    encoding: "utf8",
  }).trim();
  const populate = (prefix: string) => {
    const paths = ["00-shared", ...Array.from({ length: 500 }, (_, i) => prefix + i)];
    execFileSync("git", ["-C", root, "update-index", "--index-info"], {
      input: paths.map((file) => "100644 " + object + "\t" + file + "\n").join(""),
    });
    git(root, "commit", "-qm", prefix);
    git(root, "add", "-u");
  };
  populate("managed");
  git(root, "checkout", "-qb", "task");
  populate("working");
  for (let i = 0; i < 101; i++) {
    await fs.writeFile(path.join(root, "draft" + i), "before\n");
  }
  const captured = await collectCheckoutDiffBaseline({ cwd: root, baseCommit: "main" });
  const paths = captured?.files.map((entry) => entry.path) ?? [];
  expect(captured?.truncated).toBe(true);
  expect(paths.filter((name) => name === "00-shared")).toHaveLength(1);
  for (const prefix of ["managed", "working"]) {
    expect(paths.filter((name) => name.startsWith(prefix))).toHaveLength(499);
  }
  expect(paths.filter((name) => name.startsWith("draft"))).toHaveLength(100);
  expect(new Set(paths).size).toBe(1099);
  for (const scope of ["all", "uncommitted"] as const) {
    expect(
      await collectCheckoutDiff({
        cwd: root,
        baseCommit: "main",
        sessionId: "s1",
        scope,
        summaryOnly: true,
        baseline: captured && { ...captured, sessionId: "s1" },
      }),
    ).toMatchObject({ files: [], additions: 0, deletions: 0, truncated: true });
  }
});

it("shares one content budget across the managed base, working edits and drafts", async () => {
  const root = repository();
  const working = path.join(root, "working.txt");
  await fs.writeFile(working, "original\n");
  commit(root, "base");
  git(root, "checkout", "-qb", "topic");
  await fs.writeFile(working, "branch\n");
  const bytes = Buffer.alloc(4 * 1024 * 1024);
  for (const name of ["a.bin", "b.bin", "c.bin", "d.bin"]) {
    await fs.writeFile(path.join(root, name), bytes);
  }
  commit(root, "large branch");
  await fs.writeFile(working, "original\n");
  await fs.writeFile(path.join(root, "draft.txt"), "earlier\n");
  const captured = await collectCheckoutDiffBaseline({ cwd: root, baseCommit: "main" });
  expect(captured?.truncated).toBe(true);
  expect(captured?.files.map((row) => row.path)).toEqual([
    "a.bin",
    "b.bin",
    "c.bin",
    "draft.txt",
    "working.txt",
  ]);
});

it.each([
  { baseCommit: undefined, tracked: true },
  { baseCommit: "HEAD", tracked: true },
  { baseCommit: undefined, tracked: false },
])(
  "ignores pre-session edits without repeating unrelated Git work ($baseCommit, tracked=$tracked)",
  async ({ baseCommit, tracked }) => {
    const root = repository();
    await fs.writeFile(path.join(root, "base.txt"), "base\n");
    commit(root, "base");
    git(root, "checkout", "-qb", "feature");
    await fs.writeFile(path.join(root, "feature.txt"), "added on branch\n");
    commit(root, "feature");
    if (tracked) {
      await fs.appendFile(path.join(root, "feature.txt"), "pre-session edit\n");
    }
    await fs.writeFile(path.join(root, "draft.txt"), "pre-session draft\n");
    const opens = vi.spyOn(fs, "open");
    const captured = await collectCheckoutDiffBaseline({ cwd: root });
    const feature = path.join(root, "feature.txt");
    expect(opens.mock.calls.filter(([file]) => file === feature)).toHaveLength(1);
    const bytes = await fs.readFile(feature);
    const descriptor = `${(await fs.stat(feature)).mode}\0${bytes.length}`;
    expect(
      captured?.files.filter((file) => file.path === "feature.txt").map((file) => file.fingerprint),
    ).toEqual(
      (tracked ? ["added", "modified"] : ["added"]).map((status) =>
        storedFingerprint("feature.txt", descriptor, bytes, status, "", false),
      ),
    );
    const baseline = captured && {
      ...captured,
      root: captured.root.replaceAll(path.sep, "/"),
      sessionId: "s1",
    };
    const commands = vi.spyOn(execRunner, "runCommandWithTimeout");
    const sessionPaths = async (scope: "all" | "uncommitted", saved = baseline) =>
      (
        await collectCheckoutDiff({
          cwd: root,
          scope,
          baseline: saved,
          sessionId: "s1",
          baseCommit,
        })
      ).files.map((file) => file.path);

    await expect(sessionPaths("uncommitted")).resolves.toEqual([]);
    expect(commands.mock.calls.filter(([argv]) => argv.includes("symbolic-ref"))).toHaveLength(
      baseCommit ? 0 : 1,
    );
    const comparisons = () =>
      commands.mock.calls.filter(([argv]) => argv.includes("--raw") && !argv.includes("--numstat"));
    expect(comparisons()).toHaveLength(0);
    commands.mockClear();
    const legacy =
      tracked && baseline ? { ...baseline, files: baseline.files.slice(0, -1) } : baseline;
    await expect(sessionPaths("uncommitted", legacy)).resolves.toEqual([]);
    expect(commands.mock.calls.filter(([argv]) => argv.includes("symbolic-ref"))).toHaveLength(1);
    expect(comparisons()).toHaveLength(tracked ? 1 : 0);
    await expect(sessionPaths("all")).resolves.toEqual([]);

    await fs.appendFile(path.join(root, "feature.txt"), "session edit\n");
    await fs.appendFile(path.join(root, "draft.txt"), "session draft\n");

    for (const scope of ["all", "uncommitted"] as const) {
      await expect(sessionPaths(scope)).resolves.toEqual(["draft.txt", "feature.txt"]);
    }
  },
);
