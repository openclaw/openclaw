import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runGit, type GitResult } from "../agents/worktrees/git.js";
import { readCheckoutDiffRevision } from "../gateway/control-ui-session-diff-revision.js";
import { onTrustedInternalDiagnosticEvent } from "../infra/diagnostic-events.js";
import type { DiffReadTiming } from "../infra/diff-read-timing.js";
import * as gitWorkerContext from "../infra/git-worker-context.js";
import { runGitWorkerOperation } from "../infra/git-worker.js";
import * as execRunner from "../process/exec-runner.js";
import * as processExec from "../process/exec.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import {
  loadSessionDiffBranchMetadata,
  resolveSessionDiffBase,
  resolveSessionDiffEmptyTree,
} from "./session-diff-revisions.js";
import { loadCheckoutDiff } from "./session-diff.js";

vi.mock("../agents/worktrees/git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/worktrees/git.js")>()),
  runGit: vi.fn(),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const execute = promisify(execFile);
const gitIdentity = [
  "user.name=Test",
  "user.email=test@example.invalid",
  "commit.gpgsign=false",
].flatMap((setting) => ["-c", setting]);
const gitIn = async (cwd: string, ...args: string[]) =>
  (await execute("git", ["-C", cwd, ...gitIdentity, ...args])).stdout;

async function seedRepository(root: string, files: Record<string, string>) {
  await gitIn(root, "init", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  await gitIn(root, "add", ".");
  await gitIn(root, "commit", "-m", "base");
}

async function withCheckout(
  prefix: string,
  run: (fixture: {
    root: string;
    git: (...args: string[]) => Promise<string>;
    write: (file: string, content: string) => Promise<void>;
    timing: DiffReadTiming;
    read: () => ReturnType<typeof loadCheckoutDiff>;
  }) => Promise<void>,
) {
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
  await drainGlobalSingletonLifecycleState("restart");
  const root = await fs.realpath(tempDirs.make(prefix));
  const timing: DiffReadTiming = { durations: {} };
  const stopDiagnostics = onTrustedInternalDiagnosticEvent(() => undefined, {
    includeTrusted: ["diagnostic.phase.completed"],
  });
  try {
    await run({
      root,
      timing,
      git: (...args) => gitIn(root, ...args),
      write: async (file, content) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), content);
      },
      read: () => loadCheckoutDiff({ cwd: root, sessionKey: "fixture" }, timing),
    });
  } finally {
    stopDiagnostics();
    await drainGlobalSingletonLifecycleState("restart");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}

function gitResult(stdout: string, code = 0): GitResult {
  return { ...createCommandResult({ stdout, code }), timeoutMs: 120_000 };
}

it.skipIf(process.platform === "win32").each([false, true])(
  "validates large-index diffs with sparse checkout %s",
  (sparse) =>
    withCheckout("openclaw-large-index-diff-", async ({ root, git, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      if (sparse) {
        await git("sparse-checkout", "set", "--no-cone", "tracked.txt");
      }
      await write("tracked.txt", "after\n");
      const actual = await vi.importActual<typeof import("../agents/worktrees/git.js")>(
        "../agents/worktrees/git.js",
      );
      vi.mocked(runGit).mockReset().mockImplementation(actual.runGit);
      const environment = Object.entries(process.env)
        .filter(([key]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$)/i.test(key))
        .toSorted(([left], [right]) => left.localeCompare(right));
      vi.spyOn(gitWorkerContext, "gitFilesystemEnvironmentRevision").mockReturnValue(
        createHash("sha256").update(JSON.stringify(environment)).digest("hex"),
      );
      const lstat = fsSync.lstatSync;
      vi.spyOn(fsSync, "lstatSync").mockImplementation((file, options) => {
        const stat = lstat(file, options);
        if (file === path.join(root, ".git/index") && stat) {
          Object.defineProperty(stat, "size", { value: 2_000_000n });
        }
        return stat;
      });
      const directories = vi.spyOn(fsSync, "opendirSync");
      const first = await readCheckoutDiffRevision(root);
      expect(first).not.toBeNull();
      expect(await readCheckoutDiffRevision(root)).toEqual(first);
      expect(directories.mock.calls.filter(([directory]) => directory === root)).toHaveLength(
        sparse ? 2 : 0,
      );
      expect(
        vi.mocked(runGit).mock.calls.filter(([, args]) => args.includes("status")),
      ).toHaveLength(sparse ? 1 : 2);
      await write("tracked.txt", "later\n");
      const changed = await readCheckoutDiffRevision(root);
      expect(changed).not.toEqual(first);
      await write("untracked.txt", "new\n");
      expect(await readCheckoutDiffRevision(root)).not.toEqual(changed);
    }),
);

it.skipIf(process.platform === "win32").each([false, true])(
  "skips metadata and tree walks for summary revisions when the index exceeds the entry budget with sparse checkout %s",
  (sparse) =>
    withCheckout("openclaw-large-index-summary-diff-", async ({ root, git, write, timing }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      const blob = (
        await execute("git", ["-C", root, "rev-parse", "HEAD:tracked.txt"])
      ).stdout.trim();
      const indexInfo = Array.from(
        { length: 10_001 },
        (_, i) => `100644 ${blob}\tdir-${Math.floor(i / 100)}/file-${i}.txt`,
      ).join("\n");
      const update = execute("git", ["-C", root, "update-index", "--index-info"]);
      update.child.stdin?.end(`${indexInfo}\n`);
      await update;
      await git("commit", "-q", "-m", "many");
      if (sparse) {
        await git("sparse-checkout", "set", "--no-cone", "tracked.txt");
      }
      await write("tracked.txt", "after\n");
      const actual = await vi.importActual<typeof import("../agents/worktrees/git.js")>(
        "../agents/worktrees/git.js",
      );
      vi.mocked(runGit).mockReset().mockImplementation(actual.runGit);
      const environment = Object.entries(process.env)
        .filter(([key]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$)/i.test(key))
        .toSorted(([left], [right]) => left.localeCompare(right));
      vi.spyOn(gitWorkerContext, "gitFilesystemEnvironmentRevision").mockReturnValue(
        createHash("sha256").update(JSON.stringify(environment)).digest("hex"),
      );
      const directories = vi.spyOn(fsSync, "opendirSync");
      const revision = await readCheckoutDiffRevision(root, { summaryOnly: true }, timing);
      if (sparse) {
        expect(revision).not.toBeNull();
        expect(directories.mock.calls.filter(([directory]) => directory === root)).toHaveLength(1);
      } else {
        expect(revision).toBeNull();
        expect(timing.revisionUnavailableReason).toBe("oversized");
        expect(directories).not.toHaveBeenCalled();
        expect(
          vi.mocked(runGit).mock.calls.filter(([, args]) => args.includes("status")),
        ).toHaveLength(0);
      }
    }),
);

it.skipIf(process.platform === "win32")(
  "detects tracked edits between summaries when a real index exceeds 1 MiB with fewer than 10,000 entries",
  () =>
    withCheckout("openclaw-long-path-summary-diff-", async ({ root, git, write, timing }) => {
      const longDir = Array.from({ length: 8 }, (_, i) => `segment-${i}-${"a".repeat(36)}`).join(
        "/",
      );
      await fs.mkdir(path.join(root, longDir), { recursive: true });
      const trackedFiles = Array.from({ length: 2_600 }, (_, i) => `${longDir}/file-${i}.txt`);
      await Promise.all(
        trackedFiles.map((file) => fs.writeFile(path.join(root, file), "before\n")),
      );
      await git("init", "-b", "main");
      await git("add", ".");
      await git("commit", "-q", "-m", "base");
      expect(fsSync.statSync(path.join(root, ".git/index")).size).toBeGreaterThan(1_048_576);
      const first = await loadCheckoutDiff(
        { cwd: root, sessionKey: "fixture", summaryOnly: true },
        timing,
      );
      expect(first.files).toEqual([]);
      await write(trackedFiles[0]!, "after\n");
      const second = await loadCheckoutDiff(
        { cwd: root, sessionKey: "fixture", summaryOnly: true },
        timing,
      );
      expect(second.files.map((file) => file.path)).toEqual([trackedFiles[0]]);
    }),
);

const gitCommands = () => vi.mocked(runGit).mock.calls.map(([, args]) => args);

async function readRevisionsWithRealGit() {
  const actual = await vi.importActual<typeof import("../agents/worktrees/git.js")>(
    "../agents/worktrees/git.js",
  );
  vi.mocked(runGit).mockReset().mockImplementation(actual.runGit);
  const environment = Object.entries(process.env)
    .filter(([key]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$)/i.test(key))
    .toSorted(([left], [right]) => left.localeCompare(right));
  vi.spyOn(gitWorkerContext, "gitFilesystemEnvironmentRevision").mockReturnValue(
    createHash("sha256").update(JSON.stringify(environment)).digest("hex"),
  );
}

it.skipIf(process.platform === "win32").each(["unset", "true"])(
  "leaves runtime scratch out of the diff revision without hiding real changes (core.ignoreCase %s)",
  (ignoreCase) =>
    withCheckout("openclaw-scratch-revision-", async ({ root, git, write, read }) => {
      await seedRepository(root, {
        "tracked.txt": "before\n",
        ".openclaw/tmp/fixture.txt": "base\n",
      });
      if (ignoreCase !== "unset") {
        await git("config", "core.ignoreCase", ignoreCase);
      }
      await readRevisionsWithRealGit();
      const clean = await readCheckoutDiffRevision(root);
      expect(clean).toMatchObject({ worktreeStatus: { clean: true, untrackedPaths: [] } });

      await write(".openclaw/tmp/run/out.txt", "scratch\n");
      vi.mocked(runGit).mockClear();
      expect(await readCheckoutDiffRevision(root)).toEqual(clean);
      const commands = gitCommands();
      expect(commands.filter((args) => args.includes("--untracked-files=no"))).toHaveLength(1);
      expect(commands.filter((args) => args.includes("ls-files"))).toHaveLength(1);

      await write("notes.txt", "kept\n");
      const untracked = await readCheckoutDiffRevision(root);
      expect(untracked).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: ["notes.txt"] },
      });

      await write(".openclaw/tmp/fixture.txt", "edited\n");
      expect(await readCheckoutDiffRevision(root)).not.toEqual(untracked);
      expect((await read()).files.map((file) => file.path)).toEqual([
        ".openclaw/tmp/fixture.txt",
        "notes.txt",
      ]);
    }),
);

it.skipIf(process.platform === "win32").each(["folder", "symbolic link"] as const)(
  "leaves a subfolder session's runtime scratch out of the diff revision, session folder as %s",
  (kind) =>
    withCheckout("openclaw-subfolder-scratch-revision-", async ({ root, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      const nested = path.join(root, "nested");
      await write("nested/.openclaw/tmp/run/out.txt", "scratch\n");
      await write("nested/notes.txt", "kept\n");
      const session =
        kind === "symbolic link"
          ? path.join(tempDirs.make("openclaw-session-link-"), "nested")
          : nested;
      if (kind === "symbolic link") {
        await fs.symlink(nested, session);
      }
      await readRevisionsWithRealGit();
      expect(await readCheckoutDiffRevision(session)).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: ["nested/notes.txt"] },
      });
      const listing = gitCommands().find((args) => args.includes("ls-files")) ?? [];
      expect(listing).toContain("/nested/.openclaw/tmp/");
    }),
);

it.skipIf(process.platform === "win32")(
  "prunes only the session folder's scratch when its name carries glob characters",
  () =>
    withCheckout("openclaw-glob-scratch-revision-", async ({ root, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      for (const folder of ["docs[1]", "docs1"]) {
        await write(`${folder}/.openclaw/tmp/run/out.txt`, "scratch\n");
      }
      await write("docs[1]/notes.txt", "kept\n");
      await readRevisionsWithRealGit();
      expect(await readCheckoutDiffRevision(path.join(root, "docs[1]"))).toMatchObject({
        worktreeStatus: {
          clean: false,
          untrackedPaths: ["docs1/.openclaw/tmp/run/out.txt", "docs[1]/notes.txt"],
        },
      });
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps the single status read while the scratch folder holds nothing",
  () =>
    withCheckout("openclaw-empty-scratch-revision-", async ({ root, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      await fs.mkdir(path.join(root, ".openclaw", "tmp"), { recursive: true });
      await readRevisionsWithRealGit();
      await write("notes.txt", "kept\n");
      vi.mocked(runGit).mockClear();
      expect(await readCheckoutDiffRevision(root)).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: ["notes.txt"] },
      });
      const commands = gitCommands();
      expect(commands.filter((args) => args.includes("--untracked-files=all"))).toHaveLength(1);
      expect(commands.filter((args) => args.includes("ls-files"))).toHaveLength(0);
      expect(commands.filter((args) => args[0] === "config")).toHaveLength(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps ordinary untracked files visible under literal Git pathspecs",
  () =>
    withCheckout("openclaw-literal-pathspecs-revision-", async ({ root, write, read }) => {
      vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
      await seedRepository(root, { "tracked.txt": "before\n" });
      await readRevisionsWithRealGit();
      await write("notes.txt", "kept\n");
      const revision = await readCheckoutDiffRevision(root);
      expect(revision).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: ["notes.txt"] },
      });
      await write("tracked.txt", "edited\n");
      expect(await readCheckoutDiffRevision(root)).not.toEqual(revision);
      expect((await read()).files.map((file) => file.path)).toEqual(["notes.txt", "tracked.txt"]);
    }),
);

it.skipIf(process.platform === "win32")(
  "prunes runtime scratch in a checkout wider than the spelling scan reads only while Git keeps case distinct",
  () =>
    withCheckout("openclaw-wide-revision-", async ({ root, git, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n", ".gitignore": "wide-*\n" });
      await git("config", "core.ignoreCase", "false");
      for (let index = 0; index < 10_000; index++) {
        fsSync.writeFileSync(path.join(root, `wide-${index}.txt`), "");
      }
      await readRevisionsWithRealGit();
      const wide = await readCheckoutDiffRevision(root);
      await write(".openclaw/tmp/run/out.txt", "scratch\n");
      vi.mocked(runGit).mockClear();
      expect(await readCheckoutDiffRevision(root)).toEqual(wide);
      expect(gitCommands().filter((args) => args.includes("--untracked-files=no"))).toHaveLength(1);

      await git("config", "core.ignoreCase", "true");
      vi.mocked(runGit).mockClear();
      expect(await readCheckoutDiffRevision(root)).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: [".openclaw/tmp/run/out.txt"] },
      });
      const commands = gitCommands();
      expect(commands.filter((args) => args.includes("--untracked-files=all"))).toHaveLength(1);
      expect(commands.filter((args) => args.includes("ls-files"))).toHaveLength(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps the single status read when a runtime path sits behind a symbolic link",
  () =>
    withCheckout("openclaw-link-revision-", async ({ root, write }) => {
      await seedRepository(root, { "tracked.txt": "before\n" });
      const outside = await fs.realpath(tempDirs.make("openclaw-outside-scratch-"));
      await fs.mkdir(path.join(outside, "tmp"), { recursive: true });
      await fs.writeFile(path.join(outside, "tmp", "out.txt"), "scratch\n");
      await fs.symlink(outside, path.join(root, ".openclaw"));
      await write("notes.txt", "kept\n");
      await readRevisionsWithRealGit();
      vi.mocked(runGit).mockClear();
      expect(await readCheckoutDiffRevision(root)).toMatchObject({
        worktreeStatus: { clean: false, untrackedPaths: [".openclaw", "notes.txt"] },
      });
      const commands = gitCommands();
      expect(commands.filter((args) => args.includes("--untracked-files=all"))).toHaveLength(1);
      expect(commands.filter((args) => args.includes("ls-files"))).toHaveLength(0);
    }),
);

it.each([undefined, "--show-object-format", "unknown-format"])(
  "reads Git's empty tree for format %s without retaining failures",
  async (objectFormat) => {
    vi.mocked(runGit).mockReset().mockResolvedValueOnce(gitResult("", 128));
    await expect(resolveSessionDiffEmptyTree("repo", objectFormat)).resolves.toBeNull();
    vi.mocked(runGit).mockResolvedValueOnce(gitResult("format-specific-empty-tree\n"));
    await expect(resolveSessionDiffEmptyTree("repo", objectFormat)).resolves.toEqual({
      base: "format-specific-empty-tree",
    });
  },
);

it.each([
  ["feature", "origin/trunk", ["origin/trunk", "main"], "trunk"],
  ["trunk", "origin/trunk", ["origin/trunk", "main"], "HEAD"],
  ["release/v2", "origin/release/v2", ["origin/release/v2", "origin/main"], "HEAD"],
  ["feature", null, ["main", "master", "origin/main", "origin/master"], "main"],
  ["feature", null, ["master", "origin/main", "origin/master"], "master"],
  ["feature", null, ["origin/main", "origin/master"], "origin/main"],
  ["feature", null, ["origin/master"], "origin/master"],
  [undefined, null, ["origin/main", "origin/master"], "HEAD"],
  ["main", null, ["origin/main", "origin/master"], "HEAD"],
  ["master", null, ["origin/main", "origin/master"], "HEAD"],
  ["feature", null, [], "HEAD"],
] as const)(
  "resolves branch %s with default %s and refs %j to %s",
  async (branch, symbolicDefault, refs, baseRef) => {
    const qualify = (ref: string) =>
      `refs/${ref.startsWith("origin/") ? "remotes" : "heads"}/${ref}`;
    const gitOut = async (_root: string, args: string[]) =>
      args[0] === "symbolic-ref"
        ? symbolicDefault && qualify(symbolicDefault)
        : refs.some((ref) => qualify(ref) === args[1])
          ? `${args[1]}-base\n`
          : null;
    const base = baseRef === "HEAD" ? "head-sha" : `${qualify(symbolicDefault ?? baseRef)}-base`;
    await expect(
      resolveSessionDiffBase({ branch, gitOut, head: "head-sha", root: "/repo" }),
    ).resolves.toEqual({ base, baseRef });
  },
);

it("does not admit commits added after the checkout revision was captured", async () => {
  const root = tempDirs.make("openclaw-captured-history-");
  const git = (...args: string[]) => gitIn(root, ...args);
  await seedRepository(root, { "file.txt": "base\n" });
  const base = (await git("rev-parse", "HEAD")).trim();
  await git("checkout", "-b", "feature");
  await fs.appendFile(path.join(root, "file.txt"), "captured\n");
  await git("commit", "-am", "captured change");
  const head = (await git("rev-parse", "HEAD")).trim();
  await fs.appendFile(path.join(root, "file.txt"), "later\n");
  await git("commit", "-am", "later change");
  const metadata = await loadSessionDiffBranchMetadata({
    root,
    base,
    head,
    gitOut: async (_root, args) => git(...args),
  });
  expect(metadata.aheadCount).toBe(1);
  expect(metadata.commits?.map((commit) => commit.subject)).toEqual(["captured change"]);
  expect(metadata.mergeBase?.subject).toBe("base");
});

function observeCommands() {
  const text = vi.spyOn(execRunner, "runCommandBuffersWithTimeout");
  const buffered = vi.spyOn(processExec, "runCommandBuffered");
  return () => [...text.mock.calls, ...buffered.mock.calls];
}

it.skipIf(process.platform === "win32").each(["all", "uncommitted"] as const)(
  "reuses a clean status inventory for %s and still observes later edits",
  (scope) =>
    withCheckout("openclaw-diff-index-refresh-", async ({ root, write }) => {
      await seedRepository(root, { "file.txt": "original\n" });
      const indexPath = path.join(root, ".git", "index");
      const originalIndex = await fs.readFile(indexPath);
      await fs.utimes(path.join(root, "file.txt"), new Date(0), new Date(0));
      const read = () => loadCheckoutDiff({ cwd: root, sessionKey: "fixture", scope });

      const commands = observeCommands();
      expect(await read()).toMatchObject({ files: [], additions: 0, deletions: 0 });
      expect(commands().filter(([argv]) => argv.includes("status"))).toHaveLength(1);
      expect(
        commands().filter(([argv]) => argv.includes("diff") || argv.includes("ls-files")),
      ).toHaveLength(0);
      expect(await fs.readFile(indexPath)).toEqual(originalIndex);

      await write("file.txt", "changed\n");
      await write("new.txt", "new\n");
      expect((await read()).files).toMatchObject([
        { path: "file.txt", status: "modified", additions: 1, deletions: 1 },
        { path: "new.txt", untracked: true, additions: 1 },
      ]);
      expect(commands().filter(([argv]) => argv.includes("ls-files"))).toHaveLength(0);
    }),
);

it("binds a clean inventory to its checkout, HEAD, and selected comparison", () =>
  withCheckout("openclaw-clean-diff-scope-", async ({ root, git, write }) => {
    await seedRepository(root, { "file.txt": "base\n" });
    const base = (await git("rev-parse", "HEAD")).trim();
    await git("checkout", "-b", "feature");
    await write("file.txt", "feature\n");
    await git("commit", "-am", "feature");
    const head = (await git("rev-parse", "HEAD")).trim();
    const worktreeStatus = { root, head, clean: true, untrackedPaths: [] };
    const clean = await runGitWorkerOperation({
      type: "checkout.diff",
      input: { cwd: root, scope: "uncommitted", worktreeStatus },
    });
    expect(clean).toMatchObject({ files: [], aheadCount: 1, commits: [{ subject: "feature" }] });
    const commands = observeCommands();
    for (const input of [{ scope: "all" as const }, { scope: "commit" as const, commit: head }]) {
      const diff = await runGitWorkerOperation({
        type: "checkout.diff",
        input: { cwd: root, worktreeStatus, ...input },
      });
      expect(diff.files[0]).toMatchObject({ path: "file.txt", additions: 1, deletions: 1 });
    }
    expect(commands().filter(([argv]) => argv.includes("ls-files"))).toHaveLength(0);
    await write("file.txt", "unstaged\n");
    for (const stale of [
      { ...worktreeStatus, head: base },
      { ...worktreeStatus, root: path.join(root, "other") },
    ]) {
      const diff = await runGitWorkerOperation({
        type: "checkout.diff",
        input: { cwd: root, scope: "uncommitted", worktreeStatus: stale },
      });
      expect(diff.files[0]?.patch).toContain("+unstaged");
    }
  }));

it.skipIf(process.platform === "win32")(
  "briefly reuses missing checkout results and observes a recreated checkout after expiry",
  () =>
    withCheckout("openclaw-missing-diff-", async ({ root, timing }) => {
      const cwd = path.join(root, "checkout");
      const read = () => {
        timing.durations = {};
        return loadCheckoutDiff({ cwd, sessionKey: "fixture" }, timing);
      };
      expect(await read()).toMatchObject({ files: [], unavailableReason: "not_git" });
      expect(timing.missReason).toBe("no-revision-missing");
      expect(await read()).toMatchObject({ files: [], unavailableReason: "not_git" });
      expect(timing.outcome).toBe("cache-hit");
      expect(timing.durations["worker-queue"]).toBe(0);
      await fs.mkdir(cwd);
      await promisify(execFile)("git", ["-C", cwd, "init", "-b", "main"]);
      await fs.writeFile(path.join(cwd, "created.txt"), "created\n");
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1_001);
      const recreated = await read();
      expect(recreated.unavailableReason).toBeUndefined();
      expect(recreated.files).toEqual([
        expect.objectContaining({ path: "created.txt", additions: 1, status: "added" }),
      ]);
    }),
);

it.skipIf(process.platform === "win32")(
  "reuses managed diffs from nested and aliased linked worktrees while an index writer holds its lock",
  () =>
    withCheckout("openclaw-linked-diff-", async ({ root }) => {
      const origin = path.join(root, "origin");
      const checkout = path.join(root, "checkout");
      const git = (...args: string[]) => gitIn(origin, ...args);
      await fs.mkdir(origin);
      await seedRepository(origin, { "tracked.txt": "before\n", ".gitignore": "ignored/\n" });
      await git("worktree", "add", "--detach", checkout, "HEAD");
      await fs.mkdir(path.join(checkout, "nested"));
      await fs.mkdir(path.join(checkout, "ignored"));
      await fs.symlink(checkout, path.join(root, "alias"));
      await fs.appendFile(path.join(checkout, "tracked.txt"), "after\n");
      await fs.writeFile(path.join(origin, ".git/worktrees/checkout/index.lock"), "writer\n");
      const commands = observeCommands();
      for (const cwd of [path.join(checkout, "nested"), path.join(root, "alias")]) {
        const timing: DiffReadTiming = { durations: {} };
        const read = () =>
          loadCheckoutDiff({ cwd, sessionKey: "fixture", refreshIndex: true }, timing);
        const first = await read();
        expect(first.files[0]?.patch).toContain("+after");
        expect(commands().filter(([argv]) => argv.includes("symbolic-ref"))).toHaveLength(0);
        await fs.writeFile(path.join(checkout, "ignored/build.txt"), "rebuilt\n");
        expect(await read()).toEqual(first);
        expect(timing.outcome).toBe("cache-hit");
        await fs.appendFile(path.join(checkout, "tracked.txt"), "later\n");
        expect((await read()).files[0]?.patch).toContain("+later");
        expect(timing.missReason).toBe("revision-changed-worktree-mtime");
      }
      const excludes = path.join(root, "ignore rules");
      await fs.appendFile(path.join(origin, ".git/config"), "\n# unrelated config\n".repeat(4096));
      await fs.writeFile(excludes, "external-ignore.txt\n");
      await fs.writeFile(path.join(checkout, "external-ignore.txt"), "untracked\n");
      await git("config", "core.excludesFile", "../ignore rules");
      const configuredTiming: DiffReadTiming = { durations: {} };
      const readConfigured = () =>
        loadCheckoutDiff({ cwd: checkout, sessionKey: "fixture" }, configuredTiming);
      const configured = await readConfigured();
      expect(configured.files.map((file) => file.path)).not.toContain("external-ignore.txt");
      expect(await readConfigured()).toEqual(configured);
      expect(configuredTiming.outcome).toBe("cache-hit");
      await fs.writeFile(excludes, "");
      expect((await readConfigured()).files.map((file) => file.path)).toContain(
        "external-ignore.txt",
      );
      await git("config", "filter.fixture.clean", "cat");
      const timing: DiffReadTiming = { durations: {} };
      expect(
        (await loadCheckoutDiff({ cwd: checkout, sessionKey: "fixture" }, timing)).files.find(
          (file) => file.path === "tracked.txt",
        )?.patch,
      ).toContain("+later");
      expect(timing.missReason).toBe("no-revision-config");
    }),
);

it.skipIf(process.platform === "win32")(
  "caches opaque nested repositories and refreshes gitlink dirtiness",
  () =>
    withCheckout("openclaw-nested-repo-diff-", async ({ root }) => {
      const nested = path.join(root, "clone");
      const git = gitIn;
      await git(root, "init", "-b", "main");
      await git(root, "commit", "--allow-empty", "-m", "base");
      await fs.mkdir(nested);
      const nestedFile = path.join(nested, "content/file.txt");
      await seedRepository(nested, { "content/file.txt": "before\n" });
      for (const summaryOnly of [false, true]) {
        const timing: DiffReadTiming = { durations: {} };
        const read = () =>
          loadCheckoutDiff({ cwd: root, sessionKey: "fixture", summaryOnly }, timing);
        const opaque = await read();
        expect(opaque.files).toEqual([
          {
            path: "clone/",
            status: "added",
            additions: 0,
            deletions: 0,
            untracked: true,
            truncated: true,
          },
        ]);
        expect(await read()).toEqual(opaque);
        expect(timing.outcome).toBe("cache-hit");
        await fs.appendFile(nestedFile, "inside clone\n");
        expect(await read()).toEqual(opaque);
        expect(timing.outcome).toBe("cache-hit");
      }
      await git(nested, "commit", "-am", "nested changes");
      await git(root, "add", "clone");
      await git(root, "commit", "-m", "gitlink");
      const baseCommit = (await git(root, "rev-parse", "HEAD")).trim();
      const nestedBase = (await git(nested, "rev-parse", "HEAD")).trim();
      const timing: DiffReadTiming = { durations: {} };
      const read = () => loadCheckoutDiff({ cwd: root, sessionKey: "fixture" }, timing);
      const gitlink = { path: "clone", status: "modified", truncated: true };
      const dirtyGitlink = [{ ...gitlink, additions: 0, deletions: 0 }];
      const changedGitlink = [{ ...gitlink, additions: 1, deletions: 1 }];
      expect((await read()).files).toEqual([]);
      await fs.appendFile(nestedFile, "dirty gitlink\n");
      const dirty = await read();
      expect(dirty.files).toEqual(dirtyGitlink);
      expect(await read()).toEqual(dirty);
      expect(timing.outcome).toBe("cache-hit");
      await git(nested, "commit", "-am", "new gitlink head");
      expect((await read()).files).toEqual(changedGitlink);
      await git(root, "add", "clone");
      await git(root, "commit", "-m", "updated gitlink");
      expect((await read()).files).toEqual([]);
      await fs.appendFile(nestedFile, "third commit\n");
      await git(nested, "commit", "-am", "third gitlink head");
      const nestedThird = (await git(nested, "rev-parse", "HEAD")).trim();
      await git(nested, "checkout", "--detach", nestedBase);
      const readFromBase = () =>
        loadCheckoutDiff({ cwd: root, sessionKey: "fixture", baseCommit }, timing);
      const atBase = await readFromBase();
      expect(atBase.files).toEqual(dirtyGitlink);
      expect(await readFromBase()).toEqual(atBase);
      expect(timing.outcome).toBe("cache-hit");
      await git(nested, "checkout", "--detach", nestedThird);
      expect((await readFromBase()).files).toEqual(changedGitlink);
    }),
);

it.skipIf(process.platform === "win32")(
  "reuses committed diffs across ignored and index churn but refreshes patch eligibility and attributes",
  () =>
    withCheckout("openclaw-diff-cache-", async ({ root, git, write, timing, read }) => {
      await seedRepository(root, {
        "nested/tracked.txt": "before\n",
        ".gitignore": ".gitattributes\nignored.txt\n",
      });
      await git("checkout", "-b", "feature");
      await write("nested/tracked.txt", "before\nafter\n");
      await git("commit", "-am", "feature change");
      const linked = path.join(tempDirs.make("openclaw-diff-hardlink-"), "linked.txt");
      await fs.link(path.join(root, "nested/tracked.txt"), linked);
      const withheld = await read();
      expect(withheld.files[0]?.truncated).toBe(true);
      expect(withheld.files[0]?.patch).toBeUndefined();
      await read();
      await fs.unlink(linked);
      const full = await read();
      expect(full.files[0]?.patch).toContain("+after");
      await read();
      const commands = observeCommands();
      expect(await read()).toEqual(full);
      expect(commands()).toHaveLength(0);
      await write("ignored.txt", "rebuilt output\n");
      await fs.utimes(path.join(root, ".git/index"), new Date(0), new Date(0));
      expect(await read()).toEqual(full);
      expect(commands().filter(([argv]) => !argv.includes("status"))).toHaveLength(0);
      await write("nested/tracked.txt", "before\nafter\nunstaged\n");
      await read();
      expect(timing.missReason).toBe("revision-changed-worktree-mtime");
      await write("nested/tracked.txt", "before\nafter\n");
      expect(await read()).toEqual(full);
      expect(timing.missReason).toBe("revision-changed-worktree-mtime");
      await write("nested/tracked.txt", "before\nafter\nstaged\n");
      await git("add", "nested/tracked.txt");
      await read();
      expect(timing.missReason).toBe("revision-changed-index");
      await write("nested/tracked.txt", "before\nafter\nstaged\nunstaged\n");
      await read();
      expect(timing.missReason).toBe("revision-changed-worktree-mtime");
      await write("nested/.gitattributes", "tracked.txt -diff\n");
      const changed = await read();
      expect(changed.files[0]?.binary).toBe(true);
      expect(changed.files[0]?.patch).toBeUndefined();
    }),
);

it("overlaps base resolution with tracked and untracked collection for uncommitted summary diffs", () =>
  withCheckout("openclaw-uncommitted-summary-diff-", async ({ git, root, write }) => {
    await seedRepository(root, { "tracked.txt": "line1\n" });
    await git("checkout", "-b", "feature");
    await write("tracked.txt", "line1\nline2\n");
    await write("new.txt", "alpha\nbeta\n");

    const originalRun = execRunner.runCommandBuffersWithTimeout;
    const originalBuffered = processExec.runCommandBuffered;
    let activeBase = 0;
    let activeInventory = 0;
    let overlappedBaseAndInventory = false;
    const classify = (argv: readonly string[]): "base" | "inventory" | undefined => {
      if (argv.includes("symbolic-ref") || argv.includes("merge-base")) {
        return "base";
      }
      if (argv.includes("diff") || argv.includes("ls-files")) {
        return "inventory";
      }
      return undefined;
    };
    const observe = async <T>(argv: readonly string[], run: () => Promise<T>) => {
      const kind = classify(argv);
      if (kind === "base") {
        activeBase++;
      } else if (kind === "inventory") {
        activeInventory++;
      }
      if (activeBase > 0 && activeInventory > 0) {
        overlappedBaseAndInventory = true;
      }
      try {
        return await run();
      } finally {
        if (kind === "base") {
          activeBase--;
        } else if (kind === "inventory") {
          activeInventory--;
        }
      }
    };
    vi.spyOn(execRunner, "runCommandBuffersWithTimeout").mockImplementation((argv, opts) =>
      observe(argv, () => originalRun(argv, opts)),
    );
    vi.spyOn(processExec, "runCommandBuffered").mockImplementation((argv, opts) =>
      observe(argv, () => originalBuffered(argv, opts)),
    );
    const diff = await loadCheckoutDiff({
      cwd: root,
      sessionKey: "fixture",
      scope: "uncommitted",
      summaryOnly: true,
    });
    expect(diff.baseRef).toBe("main");
    expect(diff.files).toEqual([
      { path: "new.txt", status: "added", additions: 2, deletions: 0, untracked: true },
      { path: "tracked.txt", status: "modified", additions: 1, deletions: 0 },
    ]);
    expect(overlappedBaseAndInventory).toBe(true);
  }));
