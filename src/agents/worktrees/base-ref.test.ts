import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as gitExec from "../../infra/git-exec.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
  recordCommandProcessFailure,
} from "../../process/exec-result.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import {
  resolveWorktreeBase,
  withWorktreeBasePreparation,
  type WorktreeBasePreparation,
} from "./base-ref.js";
import { trackBaseLookupCallers } from "./base-ref.test-support.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { createWorktreeBranchGitFixture, git, gitIdentity } from "./git-fixture.test-support.js";
import { requireGit } from "./git.js";
import * as preparation from "./service-preparation.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";

const lookupTempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("worktree default-base preparation", () => {
  let root: string;
  let repo: string;
  let createRemote: (mainCommit?: string) => Promise<string>;
  let createChildCommit: (tree?: string, message?: string) => Promise<string>;

  beforeEach(async () => {
    root = lookupTempDirs.make("openclaw-worktree-branches-", await fs.realpath(os.tmpdir()));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "global.gitconfig"));
    ({ repo, createRemote, createChildCommit } = await createWorktreeBranchGitFixture(root));
    setRuntimeConfigSnapshot({});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("coalesces default discovery and refreshes settled refs after their freshness window", async ({
    signal,
  }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const remote = await createRemote();
    const head = await git(repo, "rev-parse", "HEAD");
    const nested = path.join(repo, "nested");
    await fs.mkdir(nested);
    const callers = 40;
    const admission = trackBaseLookupCallers(repo, callers);
    const release = createDeferred();
    const execute = gitExec.executeGitCommand;
    let discoveries = 0;
    let fetches = 0;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      admission.observeCommand(args);
      if (args[0] === "ls-remote" && ++discoveries === 1) {
        await release.promise;
      }
      if (args[0] === "fetch") {
        fetches++;
      }
      return await execute(cwd, args, options);
    });
    const pending = Array.from({ length: callers }, (_, index) =>
      admission.run(index, () => resolveWorktreeBase(index % 2 ? `${nested}${path.sep}..` : repo)),
    );
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          admission.ready,
          Promise.all(pending),
          "base lookup did not reach every caller",
        ),
        signal,
      );
      release.resolve();
      expect(await Promise.all(pending)).toMatchObject(
        Array.from({ length: callers }, () => ({
          commit: head,
          gitOperand: "refs/remotes/origin/main",
          recordRef: "origin/main",
          fetchSucceeded: true,
        })),
      );
      expect({ discoveries, fetches }).toEqual({ discoveries: 1, fetches: 1 });
      await expect(resolveWorktreeBase(repo, "main")).resolves.toMatchObject({ commit: head });
      expect({ discoveries, fetches }).toEqual({ discoveries: 1, fetches: 1 });

      const next = await git(
        remote,
        ...gitIdentity,
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "next default",
      );
      await git(remote, "update-ref", "refs/heads/next", next);
      await git(remote, "symbolic-ref", "HEAD", "refs/heads/next");
      clock.mockReturnValue(now + 30_000);
      await expect(resolveWorktreeBase(repo)).resolves.toMatchObject({
        commit: next,
        recordRef: "origin/next",
      });
      expect({ discoveries, fetches }).toEqual({ discoveries: 2, fetches: 2 });
      expect(await git(repo, "rev-parse", "main")).toBe(head);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });

  it("keeps an explicit default branch after origin renames its default", async () => {
    const remote = await createRemote();
    await git(repo, "fetch", "origin");
    await git(repo, "remote", "set-head", "origin", "main");
    const main = await git(repo, "rev-parse", "origin/main");
    // Origin's default moves to `next` while the clone still records `main`.
    const next = await createChildCommit(undefined, "next");
    await git(repo, "push", "-q", "origin", `${next}:refs/heads/next`);
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/next");
    await expect(resolveWorktreeBase(repo, "origin/main")).resolves.toMatchObject({
      commit: main,
      recordRef: "origin/main",
    });
  });

  it("keeps a local default branch that has commits origin lacks", async () => {
    await createRemote();
    await git(repo, "fetch", "origin");
    await git(repo, "remote", "set-head", "origin", "main");
    const local = await createChildCommit(undefined, "local work");
    await git(repo, "update-ref", "refs/heads/main", local);
    await expect(resolveWorktreeBase(repo, "main")).resolves.toMatchObject({
      commit: local,
      recordRef: "main",
    });
  });

  it("resolves refs/heads/<default> as the local branch", async () => {
    await createRemote();
    await git(repo, "fetch", "origin");
    await git(repo, "remote", "set-head", "origin", "main");
    const local = await git(repo, "rev-parse", "main");
    const advanced = await createChildCommit();
    await git(repo, "push", "-q", "origin", `${advanced}:refs/heads/main`);
    await expect(resolveWorktreeBase(repo, "refs/heads/main")).resolves.toMatchObject({
      commit: local,
      recordRef: "refs/heads/main",
    });
  });

  it("resolves refs/remotes/origin/<default> next to a tag named origin/<default>", async () => {
    await createRemote();
    await git(repo, "fetch", "origin");
    await git(repo, "remote", "set-head", "origin", "main");
    const main = await git(repo, "rev-parse", "origin/main");
    await git(repo, "tag", "origin/main", await createChildCommit(undefined, "tag"));
    await expect(resolveWorktreeBase(repo, "refs/remotes/origin/main")).resolves.toMatchObject({
      commit: main,
    });
  });

  it("confirms an unchanged default from origin's advertisement without fetching", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const remote = await createRemote();
    const head = await git(repo, "rev-parse", "HEAD");
    const execute = gitExec.executeGitCommand;
    const network: string[] = [];
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "ls-remote" || args[0] === "fetch") {
        network.push(args[0]);
      }
      return await execute(cwd, args, options);
    });
    const resolveAt = async (offsetMs: number) => {
      clock.mockReturnValue(now + offsetMs);
      return await resolveWorktreeBase(repo);
    };

    await expect(resolveAt(0)).resolves.toMatchObject({ commit: head, fetchSucceeded: true });
    expect(network).toEqual(["ls-remote", "fetch"]);
    // A confirmed default keeps a fetched default's freshness window.
    await expect(resolveAt(30_000)).resolves.toMatchObject({
      commit: head,
      recordRef: "origin/main",
      fetchSucceeded: true,
    });
    await resolveAt(59_000);
    expect(network).toEqual(["ls-remote", "fetch", "ls-remote"]);

    // A default branch switch to a commit already tracked locally still moves origin/HEAD.
    await git(remote, "update-ref", "refs/heads/next", head);
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/next");
    await git(repo, "update-ref", "refs/remotes/origin/next", head);
    await expect(resolveAt(60_000)).resolves.toMatchObject({ recordRef: "origin/next" });
    expect(await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/next",
    );
    expect(network).toEqual(["ls-remote", "fetch", "ls-remote", "ls-remote"]);

    const advanced = await git(
      remote,
      ...gitIdentity,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "remote update",
    );
    await git(remote, "update-ref", "refs/heads/next", advanced);
    const unrelated = await createChildCommit("HEAD^{tree}", "unrelated session");
    await git(repo, "update-ref", "refs/heads/unrelated", unrelated);
    const pack = execFileSync("git", ["pack-objects", path.join(repo, ".git/objects/pack/pack")], {
      cwd: repo,
      input: `${unrelated}\n`,
      encoding: "utf8",
    }).trim();
    await fs.unlink(path.join(repo, ".git/objects", unrelated.slice(0, 2), unrelated.slice(2)));
    const accesses = path.join(root, "refresh.pack-access");
    vi.stubEnv("GIT_TRACE_PACK_ACCESS", accesses);
    const packets = path.join(root, "refresh.packets");
    vi.stubEnv("GIT_TRACE_PACKET", packets);
    await expect(resolveAt(90_000)).resolves.toMatchObject({
      commit: advanced,
      fetchSucceeded: true,
    });
    expect(await fs.readFile(accesses, "utf8").catch(() => "")).not.toContain(pack);
    vi.stubEnv("GIT_TRACE_PACK_ACCESS", undefined);
    const negotiation = await fs.readFile(packets, "utf8");
    expect(negotiation).toContain(`have ${head}`);
    expect(negotiation).not.toContain(`have ${unrelated}`);
    vi.stubEnv("GIT_TRACE_PACKET", undefined);
    expect(network).toEqual(["ls-remote", "fetch", "ls-remote", "ls-remote", "ls-remote", "fetch"]);

    // An explicit fetch/ref bypasses preparation reuse, including a force-pushed rewind.
    await git(remote, "update-ref", "refs/heads/next", head);
    await git(repo, "fetch", "origin", "+refs/heads/next:refs/remotes/origin/next");
    await expect(resolveWorktreeBase(repo, "origin/next")).resolves.toMatchObject({ commit: head });
    await expect(resolveAt(120_000)).resolves.toMatchObject({ commit: head, fetchSucceeded: true });
    expect(network.slice(-1)).toEqual(["ls-remote"]);
    await git(remote, "update-ref", "refs/heads/next", advanced);
    await git(repo, "config", "remote.origin.fetch", "+refs/heads/next:refs/remotes/custom/next");
    await resolveAt(150_000);
    expect(await git(repo, "for-each-ref", "--format=%(refname)", "refs/remotes/custom")).toBe("");
    await git(remote, "update-ref", "refs/heads/next", head);
    await expect(resolveAt(180_000)).resolves.toMatchObject({ commit: head, fetchSucceeded: true });
    expect(network.slice(-4)).toEqual(["ls-remote", "fetch", "ls-remote", "fetch"]);
  });

  it("removes only its own temporary packs when a default fetch fails, then finishes a killed fetch's publish", async () => {
    const remote = await createRemote();
    await git(repo, "fetch", "-q", "origin");
    const head = await git(repo, "rev-parse", "HEAD");
    const tree = await git(repo, "rev-parse", "HEAD^{tree}");
    // index-pack writes its temporary pack, then rejects this commit (no committer) and stops.
    const malformed = execFileSync(
      "git",
      ["-C", remote, "hash-object", "-t", "commit", "--literally", "-w", "--stdin"],
      { input: `tree ${tree}\nparent ${head}\nauthor A <a@b> 0 +0000\n\nbad\n`, encoding: "utf8" },
    ).trim();
    await git(remote, "update-ref", "refs/heads/main", malformed);
    await git(repo, "config", "transfer.fsckObjects", "true");
    await git(repo, "config", "fetch.unpackLimit", "1");
    const objects = path.join(repo, ".git/objects");
    // Another writer's temporary pack in the shared store must survive.
    await fs.writeFile(path.join(objects, "pack/tmp_pack_foreign"), "in progress");

    await expect(resolveWorktreeBase(repo)).resolves.toMatchObject({
      commit: head,
      fetchSucceeded: false,
    });
    // Neither this fetch's tmp_pack_* nor its private object directory remains.
    expect(
      [...(await fs.readdir(objects)), ...(await fs.readdir(path.join(objects, "pack")))].filter(
        (name) => name.startsWith("tmp_"),
      ),
    ).toEqual(["tmp_pack_foreign"]);

    const blob = execFileSync("git", ["-C", remote, "hash-object", "-w", "--stdin"], {
      input: "fetched after a failure\n",
      encoding: "utf8",
    }).trim();
    const fetchedTree = execFileSync("git", ["-C", remote, "mktree"], {
      input: `100644 blob ${blob}\tfetched.txt\n`,
      encoding: "utf8",
    }).trim();
    const advanced = await git(
      remote,
      ...gitIdentity,
      "commit-tree",
      fetchedTree,
      "-p",
      head,
      "-m",
      "advanced",
    );
    await git(remote, "update-ref", "refs/heads/main", advanced);
    // A killed fetch left its private directory with a finished pack and a temporary pack.
    const orphaned = await git(
      remote,
      ...gitIdentity,
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "killed",
    );
    const killed = path.join(objects, `tmp_objdir-openclaw-fetch-${spawnSync("true").pid}-abc123`);
    await fs.mkdir(path.join(killed, "pack"), { recursive: true });
    await fs.writeFile(path.join(killed, "pack/tmp_pack_killed"), "partial");
    execFileSync(
      "git",
      ["-C", remote, "pack-objects", "-q", "--revs", path.join(killed, "pack/pack")],
      {
        input: `${orphaned}\n^${head}\n`,
      },
    );
    await expect(resolveWorktreeBase(repo)).resolves.toMatchObject({
      commit: advanced,
      fetchSucceeded: true,
    });
    expect(await git(repo, "cat-file", "-t", blob)).toBe("blob");
    expect(await git(repo, "cat-file", "-t", orphaned)).toBe("commit");
    expect(
      [...(await fs.readdir(objects)), ...(await fs.readdir(path.join(objects, "pack")))].filter(
        (name) => name.startsWith("tmp_"),
      ),
    ).toEqual(["tmp_pack_foreign"]);
  });

  it.for([
    { format: "sha1", mapping: "single" },
    { format: "sha1", mapping: "mixed" },
    { format: "sha256", mapping: "mixed" },
    { format: "sha1", mapping: "uncached" },
  ])(
    "shares a shallow $format/$mapping refresh without blocking another worktree registration",
    async ({ format, mapping }, { signal }) => {
      const source = path.join(root, "source");
      await git(root, "init", "--bare", `--object-format=${format}`, source);
      await git(source, "config", "uploadpack.allowFilter", "true");
      const tree = execFileSync("git", ["mktree"], {
        cwd: source,
        input: "",
        encoding: "utf8",
      }).trim();
      const base = await git(source, ...gitIdentity, "commit-tree", tree, "-m", "base");
      await git(source, "update-ref", "refs/heads/main", base);
      await git(source, "symbolic-ref", "HEAD", "refs/heads/main");
      const clone = path.join(root, "partial");
      await git(
        root,
        "clone",
        "--depth=1",
        "--filter=blob:none",
        "--no-checkout",
        pathToFileURL(source).href,
        clone,
      );
      const linked = path.join(root, "linked");
      await git(clone, "worktree", "add", "--detach", "--no-checkout", linked, base);
      const target = await git(
        source,
        ...gitIdentity,
        "commit-tree",
        tree,
        "-p",
        base,
        "-m",
        "advance",
      );
      await git(source, "update-ref", "refs/heads/main", target);
      const included = path.join(root, "transport.config");
      await fs.writeFile(included, '[url "../"]\n  insteadOf = synthetic:\n');
      await git(clone, "config", "remote.origin.url", "synthetic:source");
      await git(
        clone,
        "config",
        `includeIf.gitdir:${clone.replaceAll(path.sep, "/")}/.git/.path`,
        included,
      );
      if (mapping !== "single") {
        await git(clone, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
        for (const id of [101, 102, 103]) {
          await git(
            clone,
            "config",
            "--add",
            "remote.origin.fetch",
            `+refs/pull/${id}/head:refs/remotes/origin/pr-${id}`,
          );
          await git(source, "update-ref", `refs/pull/${id}/head`, target);
          await git(clone, "update-ref", `refs/remotes/origin/pr-${id}`, base);
        }
      }
      if (mapping === "uncached") {
        await git(clone, "update-ref", "-d", "refs/remotes/origin/main");
      }
      const shallow = await fs.readFile(path.join(clone, ".git/shallow"), "utf8");
      const entered = createDeferred();
      const release = createDeferred();
      const admission = trackBaseLookupCallers(linked, 2);
      const execute = gitExec.executeGitCommand;
      let fetches = 0;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        admission.observeCommand(args);
        if (args[0] === "fetch") {
          fetches++;
          entered.resolve();
          await release.promise;
        }
        return await execute(cwd, args, options);
      });
      const pending = [0, 1].map((index) =>
        admission.run(index, () => resolveWorktreeBase(linked)),
      );
      try {
        await withinTest(Promise.all([entered.promise, admission.ready]), signal);
        // Registration must complete while the shared refresh is still waiting on transport.
        const registered = path.join(root, "concurrent");
        await withinTest(
          requireGit(clone, [
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            "concurrent",
            registered,
            base,
          ]),
          signal,
        );
        expect(await git(registered, "rev-parse", "HEAD")).toBe(base);
        release.resolve();
        expect(await Promise.all(pending)).toMatchObject([
          { commit: target, fetchSucceeded: true },
          { commit: target, fetchSucceeded: true },
        ]);
        expect(fetches).toBe(1);
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
      }
      expect(await git(clone, "rev-parse", "origin/main")).toBe(target);
      if (mapping !== "single") {
        expect(
          await git(clone, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/pr-*"),
        ).toBe([base, base, base].join("\n"));
      }
      expect(await git(linked, "rev-parse", "HEAD")).toBe(base);
      expect(await fs.readFile(path.join(clone, ".git/shallow"), "utf8")).toBe(shallow);
      expect(await git(clone, "merge-base", base, target)).toBe(base);
    },
  );

  it("closes an unused base preparation without allowing later Git effects", async () => {
    let expired: WorktreeBasePreparation | undefined;
    const execute = vi.spyOn(gitExec, "executeGitCommand");
    await withWorktreeBasePreparation(
      { repoRoot: repo, commonDir: path.join(repo, ".git") },
      async (resolve) => {
        expired = resolve;
      },
    );
    await expect(expired!({})).rejects.toThrow("Worktree base preparation is closed");
    expect(execute).not.toHaveBeenCalled();
  });

  it.for([
    ...["aborted", "revoked"].flatMap((mode) =>
      [
        "settled",
        "uncertain-result",
        "uncertain-error",
        "uncertain-metadata",
        "outcome-unknown",
      ].map((outcome) => ({ mode, outcome, command: "fetch" })),
    ),
    { mode: "active", outcome: "uncertain-result", command: "fetch" },
    { mode: "active", outcome: "failed", command: "fetch" },
    { mode: "aborted", outcome: "failed", command: "fetch" },
    { mode: "aborted", outcome: "uncertain-result", command: "ls-remote" },
    { mode: "aborted", outcome: "uncertain-result", command: "symbolic-ref" },
    { mode: "aborted", outcome: "cancelled-result", command: "remote" },
    { mode: "aborted", outcome: "cancelled-result", command: "update-head" },
    { mode: "aborted", outcome: "cancelled-result", command: "verify" },
    { mode: "aborted", outcome: "uncertain-result", command: "remote" },
    { mode: "aborted", outcome: "cancelled-result", command: "config" },
    { mode: "aborted", outcome: "uncertain-result", command: "config" },
    { mode: "aborted", outcome: "uncertain-result", command: "verify" },
    { mode: "aborted", outcome: "exit-failure", command: "remote" },
    { mode: "aborted", outcome: "output-limit", command: "remote" },
    { mode: "aborted", outcome: "exit-failure", command: "fetch" },
    { mode: "aborted", outcome: "output-limit", command: "fetch" },
    { mode: "aborted", outcome: "exit-failure", command: "ls-remote" },
    { mode: "aborted", outcome: "cancelled-before-spawn", command: "remote" },
    { mode: "aborted", outcome: "cancelled-before-spawn", command: "fetch" },
  ])(
    "settles shared default fetching after its owner is $mode ($command, $outcome)",
    async ({ mode, outcome, command }, { signal }) => {
      await createRemote();
      const entered = createDeferred();
      const joined = createDeferred();
      const release = createDeferred();
      const controller = new AbortController();
      const failure = new Error("default lookup authority ended");
      const fetchFailure = new Error("settled Git failure");
      const uncertain =
        outcome === "uncertain-metadata"
          ? recordCommandProcessFailure(new Error("fetch process settlement failed"), {
              pid: 123,
              code: null,
              cleanup: "uncertain",
              termination: "signal",
            })
          : outcome === "outcome-unknown"
            ? new SqliteWorkerError("fetch owner outcome unknown", "outcome-unknown")
            : new CommandProcessCleanupError();
      let revoked = false;
      const assertCurrent = () => {
        if (revoked) {
          throw failure;
        }
      };
      const execute = gitExec.executeGitCommand;
      let discoveries = 0;
      let fetches = 0;
      let gated = false;
      const failedCounts = {
        discoveries: ["remote", "config", "symbolic-ref"].includes(command) ? 0 : 1,
        fetches: ["fetch", "update-head", "verify"].includes(command) ? 1 : 0,
      };
      // A landed fetch tracks origin's advertised tip, so recovery confirms it without fetching.
      const fetchLanded = ["update-head", "verify"].includes(command);
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        if (args[0] === "ls-remote") {
          discoveries++;
        }
        if (args[0] === "fetch") {
          fetches++;
        }
        const selectedCommand =
          command === "update-head"
            ? args[0] === "symbolic-ref" && args.length === 3 && !args[1]!.startsWith("-")
            : command === "verify"
              ? args[0] === "rev-parse" && args[2]?.endsWith("^{commit}")
              : args[0] === command;
        if (selectedCommand && !gated) {
          gated = true;
          entered.resolve();
          await release.promise;
          if (
            [
              "uncertain-result",
              "cancelled-result",
              "cancelled-before-spawn",
              "exit-failure",
              "output-limit",
            ].includes(outcome)
          ) {
            return {
              stdout: "",
              stderr: "",
              code: outcome === "exit-failure" ? 1 : null,
              signal: null,
              killed: false,
              termination: outcome === "exit-failure" ? "exit" : "signal",
              cleanup:
                outcome === "uncertain-result"
                  ? "uncertain"
                  : outcome === "cancelled-before-spawn"
                    ? "normal"
                    : "cooperative",
              killIssuedByAbort: ["cancelled-result", "output-limit"].includes(outcome),
              outputLimitExceeded: outcome === "output-limit",
              timeoutMs: options?.timeoutMs ?? 60_000,
            };
          }
          if (outcome === "failed") {
            throw fetchFailure;
          }
          if (outcome !== "settled") {
            throw uncertain;
          }
        }
        return await execute(cwd, args, options);
      });
      const first = resolveWorktreeBase(repo, undefined, controller.signal, assertCurrent);
      const firstResult = first.catch((error: unknown) => error);
      let second: ReturnType<typeof resolveWorktreeBase> | undefined;
      let secondResult: Promise<unknown> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, first, "first fetch did not start"),
          signal,
        );
        second = withWorktreeBasePreparation(
          { repoRoot: repo, commonDir: path.join(repo, ".git") },
          (resolve) => {
            joined.resolve();
            return resolve({});
          },
        );
        secondResult = second.catch((error: unknown) => error);
        await withinTest(
          awaitGateBeforeSettlement(joined.promise, second, "second lookup did not join"),
          signal,
        );
        if (mode === "aborted") {
          controller.abort(failure);
        } else if (mode === "revoked") {
          revoked = true;
        }
        release.resolve();
        const [firstOutcome, secondOutcome] = await withinTest(
          Promise.all([firstResult, secondResult]),
          signal,
        );
        if (["settled", "cancelled-result", "cancelled-before-spawn"].includes(outcome)) {
          expect(firstOutcome).toBeInstanceOf(Error);
          if (outcome === "settled") {
            expect(firstOutcome).toBe(failure);
          }
          expect(secondOutcome).toMatchObject({
            commit: await git(repo, "rev-parse", "HEAD"),
            recordRef: "origin/main",
            fetchSucceeded: true,
          });
          expect({ discoveries, fetches }).toEqual({
            discoveries: failedCounts.discoveries + 1,
            fetches: failedCounts.fetches + Number(!fetchLanded),
          });
        } else if (outcome === "exit-failure" || outcome === "output-limit") {
          expect(firstOutcome).toBeInstanceOf(Error);
          expect(secondOutcome).toBe(firstOutcome);
          expect({ discoveries, fetches }).toEqual(failedCounts);
        } else if (outcome === "failed") {
          expect(firstOutcome).toBe(fetchFailure);
          expect(secondOutcome).toBe(fetchFailure);
          expect({ discoveries, fetches }).toEqual(failedCounts);
        } else {
          expect(hasWorktreeUnknownOutcome(firstOutcome)).toBe(true);
          expect(hasWorktreeUnknownOutcome(secondOutcome)).toBe(true);
          if (outcome === "uncertain-metadata") {
            expect(firstOutcome).toMatchObject({ cause: uncertain });
            expect(readCommandProcessFailure(firstOutcome)).toEqual(
              readCommandProcessFailure(uncertain),
            );
          } else if (outcome !== "uncertain-result") {
            expect(firstOutcome).toBe(uncertain);
          }
          expect({ discoveries, fetches }).toEqual(failedCounts);
        }
      } finally {
        release.resolve();
        await Promise.allSettled([firstResult, secondResult]);
      }
    },
  );

  it("bounds a recovering follower without cancelling the replacement owner", async ({
    signal,
  }) => {
    await createRemote();
    const repository = { repoRoot: repo, commonDir: path.join(repo, ".git") };
    const owner = new AbortController();
    const deadline = new AbortController();
    const expired = new Error("creation waiting budget expired");
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 10 ? deadline.signal : timeout(ms),
    );
    const entered = createDeferred();
    const release = createDeferred();
    const replacementEntered = createDeferred();
    const releaseReplacement = createDeferred();
    const execute = gitExec.executeGitCommand;
    let discoveries = 0;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await execute(cwd, args, options);
      if (args[0] === "ls-remote") {
        if (++discoveries === 1) {
          entered.resolve();
          await release.promise;
        } else {
          replacementEntered.resolve();
          await releaseReplacement.promise;
        }
      }
      return result;
    });
    const first = resolveWorktreeBase(repo, undefined, owner.signal).catch(
      (error: unknown) => error,
    );
    const pending: Promise<unknown>[] = [first];
    try {
      await withinTest(entered.promise, signal);
      const replacement = withWorktreeBasePreparation(repository, (resolve) => resolve({}));
      pending.push(replacement);
      const follower = withWorktreeBasePreparation(repository, (resolve) =>
        resolve({ waitBudget: { remainingMs: 10 } }),
      ).catch((error: unknown) => error);
      pending.push(follower);
      owner.abort(new Error("first owner cancelled"));
      release.resolve();
      await withinTest(replacementEntered.promise, signal);
      deadline.abort(expired);
      expect(await withinTest(follower, signal)).toBe(expired);
      expect(discoveries).toBe(2);
      releaseReplacement.resolve();
      await expect(replacement).resolves.toMatchObject({
        commit: await git(repo, "rev-parse", "HEAD"),
        fetchSucceeded: true,
      });
      expect(discoveries).toBe(2);
    } finally {
      release.resolve();
      releaseReplacement.resolve();
      await Promise.allSettled(pending);
    }
  });

  it.for(["survivors", "late", "follower", "all", "closed", "budget"] as const)(
    "retains consumer authority while recovering a settled default attempt (%s)",
    async (mode, { signal }) => {
      const localHead = await git(repo, "rev-parse", "HEAD");
      const remoteHead = await createChildCommit();
      await createRemote(remoteHead);
      const entered = createDeferred();
      const release = createDeferred();
      const releaseLate = createDeferred();
      const owner = new AbortController();
      const follower = new AbortController();
      const failure = new Error("consumer cancelled");
      const repository = { repoRoot: repo, commonDir: path.join(repo, ".git") };
      const execute = gitExec.executeGitCommand;
      let discoveries = 0;
      let fetches = 0;
      let activeRemote = 0;
      let maxActiveRemote = 0;
      let forwards = 0;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        discoveries += Number(args[0] === "ls-remote");
        forwards += Number(args[0] === "merge");
        if (args[0] !== "fetch" && args[0] !== "ls-remote") {
          return await execute(cwd, args, options);
        }
        const first = args[0] === "fetch" && ++fetches === 1;
        maxActiveRemote = Math.max(maxActiveRemote, ++activeRemote);
        try {
          // Complete a real fetch before cancellation. Its settled result still
          // belongs to the first consumer until the production boundary consumes it.
          const result = await execute(cwd, args, options);
          if (first) {
            entered.resolve();
            await release.promise;
          }
          return result;
        } finally {
          activeRemote--;
        }
      });
      let firstResult: Promise<unknown> | undefined;
      const first = withWorktreeBasePreparation(repository, async (resolve) => {
        firstResult = resolve({ signal: owner.signal, localDefault: "fast-forward" }).catch(
          (error: unknown) => error,
        );
        if (mode === "closed") {
          // Return without borrowing the pending result: the scope closes while
          // its finally still joins the physical attempt's settlement.
          await entered.promise;
          return undefined;
        }
        return await firstResult;
      });
      const pending: Promise<unknown>[] = [first];
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, first, "first fetch did not start"),
          signal,
        );
        const joined = Array.from({ length: mode === "survivors" ? 8 : 1 }, () =>
          withWorktreeBasePreparation(repository, async (resolve) => {
            if (mode === "late") {
              await releaseLate.promise;
            }
            return await resolve({
              signal: follower.signal,
              waitBudget: { remainingMs: mode === "budget" ? 0 : 30_000 },
            });
          }).catch((error: unknown) => error),
        );
        pending.push(...joined);
        if (mode === "follower" || mode === "all") {
          follower.abort(failure);
        }
        if (mode !== "follower" && mode !== "closed") {
          owner.abort(failure);
        }
        release.resolve();
        const firstOutcome = await withinTest(firstResult!, signal);
        releaseLate.resolve();
        const outcomes = await withinTest(Promise.all(joined), signal);
        if (mode === "follower") {
          expect(firstOutcome).toMatchObject({ commit: remoteHead });
          expect(outcomes).toEqual([failure]);
        } else {
          if (mode === "closed") {
            expect(firstOutcome).toMatchObject({ message: "Worktree base preparation is closed" });
          } else {
            expect(firstOutcome).toBe(failure);
          }
          if (mode === "all") {
            expect(outcomes).toEqual([failure]);
          } else if (mode === "budget") {
            expect(outcomes[0]).toMatchObject({
              message:
                "Workspace creation timed out waiting for repository preparation. Retry creating the workspace.",
            });
          } else {
            expect(outcomes).toEqual(
              joined.map(() =>
                expect.objectContaining({ commit: remoteHead, fetchSucceeded: true }),
              ),
            );
          }
        }
        // Cancellation before source publication leaves the next owner to fetch its default.
        const attempts = ["follower", "all", "budget"].includes(mode) ? 1 : 2;
        expect({ discoveries, fetches, maxActiveRemote }).toEqual({
          discoveries: attempts,
          fetches: attempts,
          maxActiveRemote: 1,
        });
        // Surviving preserve-only consumers never inherit the retired owner's
        // permission to fast-forward the source checkout.
        expect(forwards).toBe(mode === "follower" ? 1 : 0);
        expect(await git(repo, "rev-parse", "main")).toBe(
          mode === "follower" ? remoteHead : localHead,
        );
      } finally {
        release.resolve();
        releaseLate.resolve();
        await Promise.allSettled(pending);
      }
    },
  );
});

describe("managed worktree creation groups", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const tempDirs = useWorktreeStateRoots();
  let root: string;
  let repo: string;
  let service: ManagedWorktreeService;

  const create = (name: string) => service.create({ repoRoot: repo, name });
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
  function joinAllocations(count: number) {
    const allocate = preparation.createWithWorktreeAllocation;
    const joined = createDeferred();
    let callers = 0;
    vi.spyOn(preparation, "createWithWorktreeAllocation").mockImplementation(async (...args) => {
      if (++callers === count) {
        joined.resolve();
      }
      await joined.promise;
      return await allocate(...args);
    });
  }
  function observeReads() {
    const execute = gitExec.executeGitCommand;
    const counts = { discoveries: 0, fetches: 0, statusReads: 0 };
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "ls-remote") {
        counts.discoveries++;
      }
      if (args[0] === "fetch") {
        counts.fetches++;
      }
      if (args[0] === "status" && path.resolve(cwd) === path.resolve(repo)) {
        counts.statusReads++;
      }
      return await execute(cwd, args, options);
    });
    return counts;
  }
  async function advanceRemote() {
    const remote = path.join(root, "remote.git");
    const args = ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote update"];
    const commit = await git(remote, ...gitIdentity, ...args);
    await git(remote, "update-ref", "refs/heads/main", commit);
    return commit;
  }

  beforeEach(async () => {
    root = tempDirs.make("openclaw-worktree-creation-group-");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "global.gitconfig"));
    repo = await initializeRepository(root);
    service = new ManagedWorktreeService({
      env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
      getConfig: () => ({}),
    });
  });

  it.each(["branch", "detached", "inherited origin options"])(
    "creates from local HEAD without origin on a %s checkout",
    async (checkout) => {
      const originalHead = await head(repo);
      await git(repo, "remote", "remove", "origin");
      if (checkout === "inherited origin options") {
        await fs.writeFile(
          path.join(root, "global.gitconfig"),
          '[remote "origin"]\n\tprune = true\n',
        );
      }
      await git(repo, "switch", "-c", "local-work");
      await fs.writeFile(path.join(repo, "README.md"), "local commit\n");
      await git(repo, "add", "README.md");
      await git(repo, ...gitIdentity, "commit", "-m", "local work");
      const expectedHead = await head(repo);
      if (checkout === "detached") {
        await git(repo, "checkout", "--detach", expectedHead);
      }
      if (checkout === "inherited origin options") {
        await fs.writeFile(path.join(repo, "staged.txt"), "staged work\n");
        await git(repo, "add", "staged.txt");
        await fs.writeFile(path.join(repo, "README.md"), "unsaved work\n");
        await fs.writeFile(path.join(repo, "untracked.txt"), "untracked work\n");
      }
      const status = await git(repo, "status", "--porcelain");
      joinAllocations(2);
      const execute = gitExec.executeGitCommand;
      const remoteCommands: string[] = [];
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        if (
          ["remote", "ls-remote", "fetch", "merge"].includes(args[0]!) &&
          args[1] !== "--get-url"
        ) {
          remoteCommands.push(args[0]!);
        }
        return await execute(cwd, args, options);
      });

      const records = await Promise.all([create("local-first"), create("local-second")]);

      for (const record of records) {
        expect(record.baseRef).toBe("HEAD");
        expect(await head(record.path)).toBe(expectedHead);
        expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe(
          "local commit\n",
        );
      }
      expect(await head(repo)).toBe(expectedHead);
      expect(await git(repo, "status", "--porcelain")).toBe(status);
      if (checkout === "inherited origin options") {
        expect(await fs.readFile(path.join(repo, "README.md"), "utf8")).toBe("unsaved work\n");
        expect(await fs.readFile(path.join(repo, "staged.txt"), "utf8")).toBe("staged work\n");
        expect(await fs.readFile(path.join(repo, "untracked.txt"), "utf8")).toBe(
          "untracked work\n",
        );
        const explicit = await service.create({
          repoRoot: repo,
          name: "explicit",
          baseRef: "main",
        });
        expect(await head(explicit.path)).toBe(originalHead);
      }
      expect(remoteCommands).toEqual(["remote"]);
    },
  );

  it.each(["inherited URL", "relative URL", "legacy", "implicit path", "implicit rewrite"])(
    "retains Git's origin destination from %s",
    async (destination) => {
      const expectedHead = await advanceRemote();
      await git(repo, "remote", "remove", "origin");
      await fs.writeFile(path.join(root, "global.gitconfig"), '[remote "origin"]\nprune = true\n');
      if (destination === "inherited URL") {
        await git(repo, "config", "--global", "remote.origin.url", "../remote.git");
      } else if (destination === "relative URL" || destination === "implicit path") {
        await fs.rename(path.join(root, "remote.git"), path.join(repo, "origin"));
        if (destination === "relative URL") {
          await git(repo, "config", "remote.origin.url", "origin");
        }
      } else if (destination === "implicit rewrite") {
        await git(repo, "config", "url.../remote.git.insteadOf", "origin");
      } else {
        await fs.mkdir(path.join(repo, ".git", "remotes"));
        await fs.writeFile(path.join(repo, ".git", "remotes", "origin"), "URL: ../remote.git\n");
      }

      const created = await create("git-origin");

      expect(created.baseRef).toBe("origin/main");
      expect(await head(created.path)).toBe(expectedHead);
    },
  );

  it("shares one dirty local-default decision across a burst of twenty creates", async () => {
    const localHead = await head(repo);
    const remoteHead = await advanceRemote();
    await fs.writeFile(path.join(repo, "README.md"), "local work\n");
    joinAllocations(20);
    const reads = observeReads();
    const enqueue = gitExec.enqueueGitRefMutation;
    const failures: unknown[] = [];
    vi.spyOn(gitExec, "enqueueGitRefMutation").mockImplementation(async (...args) => {
      try {
        return await enqueue(...args);
      } catch (error) {
        failures.push(error);
        throw error;
      }
    });

    const records = await Promise.all(
      Array.from({ length: 20 }, (_, index) => create(`burst-${index}`)),
    );

    expect(new Set(records.map((record) => record.baseRef))).toEqual(new Set(["origin/main"]));
    expect(await head(repo)).toBe(localHead);
    expect(await git(repo, "rev-parse", "origin/main")).toBe(remoteHead);
    expect(await fs.readFile(path.join(repo, "README.md"), "utf8")).toBe("local work\n");
    expect(failures).toEqual([]);
    expect(reads).toEqual({ discoveries: 1, fetches: 1, statusReads: 1 });
  });

  it("shares a prepared default past fetch settlement", async ({ signal }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const expectedHead = await head(repo);
    const secondAdmitted = createDeferred();
    const releaseSecond = createDeferred();
    const allocate = preparation.createWithWorktreeAllocation;
    const caller = new AsyncLocalStorage<"first" | "second">();
    vi.spyOn(preparation, "createWithWorktreeAllocation").mockImplementation(async (...args) => {
      if (caller.getStore() === "first") {
        await secondAdmitted.promise;
      } else if (caller.getStore() === "second") {
        secondAdmitted.resolve();
        await releaseSecond.promise;
      }
      return await allocate(...args);
    });
    const reads = observeReads();
    const first = caller.run("first", () => create("cohort-first"));
    const second = caller.run("second", () => create("cohort-second"));
    try {
      await withinTest(
        awaitGateBeforeSettlement(secondAdmitted.promise, first, "second creator not admitted"),
        signal,
      );
      const createdFirst = await withinTest(first, signal);
      expect(reads.discoveries).toBe(1);
      const late = await create("cohort-late");
      expect(await head(late.path)).toBe(expectedHead);
      expect(reads.discoveries).toBe(1);
      // An overlapping creation must not extend the freshness window indefinitely.
      clock.mockReturnValue(now + 30_000);
      await create("cohort-expired");
      expect(reads.discoveries).toBe(2);
      releaseSecond.resolve();
      const createdSecond = await withinTest(second, signal);
      expect(reads.discoveries).toBe(2);
      expect(await head(createdFirst.path)).toBe(expectedHead);
      expect(await head(createdSecond.path)).toBe(expectedHead);
      expect(
        await git(createdSecond.path, "rev-parse", "--symbolic-full-name", "@{upstream}"),
      ).toBe("refs/remotes/origin/main");
      const repeated = await create("cohort-second");
      expect(repeated.id).toBe(createdSecond.id);
      expect(reads.discoveries).toBe(2);
      await create("cohort-fresh");
      expect(reads.discoveries).toBe(2);
    } finally {
      secondAdmitted.resolve();
      releaseSecond.resolve();
      await Promise.allSettled([first, second]);
    }
  });

  it("reuses a recent default, then refreshes after its freshness window", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const original = await create("original");
    const oldHead = await head(original.path);
    const newHead = await advanceRemote();
    clock.mockReturnValue(now + 29_000);
    const recent = await create("recent");
    expect(await head(recent.path)).toBe(oldHead);
    clock.mockReturnValue(now + 30_000);
    const refreshed = await create("refreshed");
    expect(await head(refreshed.path)).toBe(newHead);
  });
});
