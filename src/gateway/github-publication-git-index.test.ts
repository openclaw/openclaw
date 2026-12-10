import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as exec from "../process/exec.js";
import { runCommandBuffered } from "../process/exec.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { resolveGitHubPublicationFailure } from "./github-publication-failure.js";
import {
  GitHubPublicationUnsupportedGitError,
  resolveGitHubPublicationFailure,
} from "./github-publication-failure.js";
import {
  assertGitHubPublicationRefCasCompleted,
  recoverGitHubPublicationBranchAndIndex,
  updateGitHubPublicationBranchAndIndex,
} from "./github-publication-git-index.js";
import { assertGitHubPublicationIndexHasNoFilters } from "./github-publication-git-metadata.js";
import {
  assertSafeGitPublicationWorkspace,
  captureGitHubPublicationWorkspaceSnapshot,
  captureSettledGitHubPublicationWorkspaceSnapshot,
  githubPublicationPushArgs,
  githubPublicationUpdateRefArgs,
  requireGitHubPublicationCommit,
  runPublicationCommand,
} from "./github-publication-git-transport.js";

let testState: OpenClawTestState;
let f: Awaited<ReturnType<typeof createFixture>>;
let directoryIndex = 0;
const commitId = expect.stringMatching(/^[a-f0-9]{40}$/u);
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const rejectRefUpdate = async () => {
  throw new Error("update-ref must not run");
};
const rejects = (operation: Promise<unknown>, message: string) =>
  expect(operation).rejects.toThrow(message);

beforeEach(async () => {
  testState = await createOpenClawTestState({
    prefix: "openclaw-publication-index-",
    env: { XDG_CONFIG_HOME: undefined },
  });
  directoryIndex = 0;
  f = await createFixture();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await testState.cleanup();
});

async function makeDirectory(label: string): Promise<string> {
  const directory = testState.path(`${label}-${directoryIndex++}`);
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

async function git(
  cwd: string,
  args: string[],
  input?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const result = await runCommandBuffered(["git", ...args], {
    cwd,
    env,
    ...(input === undefined ? {} : { input }),
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  if (result.code !== 0) {
    throw new Error(result.stderr.toString("utf8") || `git ${args[0]} failed`);
  }
  return result.stdout.toString("utf8").trim();
}

async function createFixture() {
  const cwd = await makeDirectory("git");
  const commit = (tree: string, parent: string, message: string) =>
    git(cwd, ["commit-tree", tree, "-p", parent], message);
  const run = (...args: string[]) => git(cwd, args);
  const write = (name: string, value: string, mode?: number) =>
    fs.writeFile(path.join(cwd, name), value, { mode });
  await git(cwd, ["init", "--initial-branch=main"]);
  await git(cwd, ["config", "user.name", "OpenClaw Test"]);
  await git(cwd, ["config", "user.email", "openclaw@example.test"]);
  await write("artifact.txt", "base\n");
  await run("add", "artifact.txt");
  await run("commit", "-m", "base");
  const previousHead = await run("rev-parse", "HEAD");
  await write("artifact.txt", "accepted\n");
  await run("add", "artifact.txt");
  const sourceIndexTree = await run("write-tree");
  const headCommit = await commit(
    sourceIndexTree,
    previousHead,
    `published\n\nOpenClaw-Publication: ${REQUEST_ID}\n`,
  );
  const params = {
    cwd,
    previousHead,
    sourceIndexTree,
    workspaceTree: sourceIndexTree,
    headCommit,
    requestId: REQUEST_ID,
    branch: "main",
    env: process.env,
    assertCurrent: () => undefined,
    assertCustody: () => undefined,
    run: async (
      argv: string[],
      options?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv },
    ) => await git(cwd, argv.slice(1), options?.input, options?.env),
  };
  return {
    ...params,
    commit,
    git: run,
    snapshot: () => captureGitHubPublicationWorkspaceSnapshot({ cwd }),
    write,
    file: (...parts: string[]) => path.join(cwd, ...parts),
    update: (
      overrides: Partial<Parameters<typeof updateGitHubPublicationBranchAndIndex>[0]> = {},
    ) => updateGitHubPublicationBranchAndIndex({ ...params, ...overrides }),
    recover: (
      overrides: Partial<Parameters<typeof recoverGitHubPublicationBranchAndIndex>[0]> = {},
    ) =>
      recoverGitHubPublicationBranchAndIndex({
        ...params,
        sourceHeadCommit: previousHead,
        ...overrides,
      }),
    state: async () => ({
      head: await run("rev-parse", "HEAD"),
      tree: await run("write-tree"),
      status: await run("status", "--porcelain"),
      artifact: await fs.readFile(path.join(cwd, "artifact.txt"), "utf8"),
    }),
  };
}

const moveHead = async () => {
  await f.git("update-ref", "refs/heads/main", f.headCommit, f.previousHead);
};

async function interruptAcceptedUpdate() {
  await rejects(
    f.update({
      updateRef: async () => {
        await moveHead();
        throw new Error("response lost");
      },
    }),
    "workspace recovery is pending",
  );
}

describe("GitHub publication index update", () => {
  it.each(["full", "shallow", "uncached", "unregistered", "contents", "trees"])(
    "reuses commits and isolates cached-base fetches (%s)",
    async (mode) => {
      const shallow = mode === "shallow";
      const hydrateContents = mode === "contents" || mode === "trees";
      await f.git("config", "uploadpack.allowFilter", "true");
      const clone = await makeDirectory("partial");
      const url = pathToFileURL(f.cwd).href;
      await git(clone, [
        "clone",
        ...(mode === "unregistered"
          ? []
          : [`--filter=${mode === "trees" ? "tree:0" : "blob:none"}`]),
        "--no-checkout",
        ...(shallow ? ["--depth=1"] : []),
        url,
        ".",
      ]);
      if (mode !== "unregistered" && !hydrateContents) {
        await git(clone, ["config", `remote.${url}.promisor`, "true"]);
      }
      if (mode !== "full") {
        await git(clone, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
      }
      if (mode === "uncached") {
        await git(clone, ["update-ref", "-d", "refs/remotes/origin/main"]);
      }
      const workspace = mode === "full" ? await makeDirectory("linked") : clone;
      if (workspace !== clone) {
        await git(clone, ["worktree", "add", "--detach", "--no-checkout", workspace, "HEAD"]);
      }
      const tree = await f.git("rev-parse", "HEAD^{tree}");
      const local = await git(clone, ["commit-tree", tree, "-p", f.previousHead], "local\n", {
        ...process.env,
        GIT_AUTHOR_NAME: "Publication Test",
        GIT_AUTHOR_EMAIL: "publication@example.test",
        GIT_COMMITTER_NAME: "Publication Test",
        GIT_COMMITTER_EMAIL: "publication@example.test",
        // Create a fixture-local commit without hydrating the treeless clone.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(f.cwd, ".git/objects"),
      });
      await git(clone, ["update-ref", "refs/heads/unrelated-session", local]);
      const unrelatedPack = await git(
        clone,
        ["pack-objects", path.join(clone, ".git/objects/pack/pack")],
        `${local}\n`,
      );
      await fs.unlink(path.join(clone, ".git/objects", local.slice(0, 2), local.slice(2)));
      const accesses = testState.path("fetch.pack-access");
      const packets = testState.path("fetch.packet");
      let fetches = 0;
      let allowFetch = false;
      const run: typeof runPublicationCommand = async (argv, options) => {
        if (argv.includes("fetch")) {
          fetches++;
        }
        const args = argv.map((arg) => arg.replace("https://github.com/example/project.git", url));
        if (mode === "contents" && argv.includes("--stdin")) {
          // A concurrent preparation has already completed this captured content batch.
          const hydrated = await runPublicationCommand(args, {
            ...options,
            env: { ...options?.env, GIT_ALLOW_PROTOCOL: "file" },
          });
          expect(hydrated.code).toBe(0);
          await fs.writeFile(packets, "");
        }
        return await runPublicationCommand(args, {
          ...options,
          env: {
            ...options?.env,
            GIT_ALLOW_PROTOCOL: allowFetch ? "file" : "",
            GIT_TRACE_PACKET: packets,
            GIT_TRACE_PACK_ACCESS: accesses,
          },
        });
      };
      const prepare = (sha: string, contents = false) =>
        requireGitHubPublicationCommit(
          run,
          "example/project",
          sha,
          "github.com",
          workspace,
          process.env,
          "Publication commit unavailable",
          { baseBranch: "main", contents },
        );
      const missing = await git(clone, ["rev-list", "--objects", "--missing=print", local]);
      if (mode !== "unregistered") {
        expect(missing).toContain("?");
      }
      await prepare(local);
      expect(fetches).toBe(0);
      expect(await git(clone, ["rev-list", "--objects", "--missing=print", local])).toBe(missing);

      if (hydrateContents) {
        await git(clone, ["config", "fetch.unpackLimit", "1"]);
        const packDirectory = path.join(clone, ".git/objects/pack");
        const previousPacks = new Set(await fs.readdir(packDirectory));
        allowFetch = true;
        await prepare(f.previousHead, true);
        expect(await git(clone, ["show", `${f.previousHead}:artifact.txt`])).toBe("base");
        const packs = (await fs.readdir(packDirectory)).filter(
          (file) => file.endsWith(".pack") && !previousPacks.has(file),
        );
        expect(fetches).toBe(mode === "trees" ? 2 : 1);
        if (mode === "contents") {
          expect(await fs.readFile(packets, "utf8")).not.toMatch(/>\s+want [0-9a-f]{40}/u);
        }
        expect(packs).toHaveLength(fetches);
        for (const pack of packs) {
          await expect(
            fs.access(path.join(packDirectory, pack.replace(/\.pack$/u, ".promisor"))),
          ).resolves.toBeUndefined();
        }
        return;
      }

      // The source already owns this unadvertised commit, but the clone does not.
      await f.git("update-ref", "refs/heads/publication", f.headCommit);
      await fs.writeFile(accesses, "");
      allowFetch = true;
      await prepare(f.headCommit);
      expect(fetches).toBe(1);
      expect(await git(clone, ["rev-parse", `refs/openclaw/fetched/${f.headCommit}`])).toBe(
        f.headCommit,
      );
      const trace = await fs.readFile(packets, "utf8");
      expect(trace).toContain(`fetch> have ${f.previousHead}`);
      if (mode !== "uncached" && mode !== "unregistered") {
        expect(trace).not.toContain(`fetch> have ${local}`);
        expect(await fs.readFile(accesses, "utf8")).not.toContain(`pack-${unrelatedPack}.pack`);
      }
      expect(await git(clone, ["cat-file", "-t", f.headCommit])).toBe("commit");
      if (mode === "unregistered") {
        expect(await git(clone, ["show", `${f.headCommit}:artifact.txt`])).toBe("accepted");
      }
      expect(await git(clone, ["rev-parse", "HEAD"])).toBe(f.previousHead);
      if (shallow) {
        expect(await fs.readFile(path.join(clone, ".git/shallow"), "utf8")).toBe(
          `${f.previousHead}\n`,
        );
      }
      await expect(fs.access(path.join(clone, ".git", "FETCH_HEAD"))).rejects.toThrow();
    },
  );

  it("inherits the admitted environment while preserving explicit overrides and deletions", async () => {
    vi.stubEnv("OPENCLAW_PUBLICATION_INHERITED", "before-admission");
    vi.stubEnv("OPENCLAW_PUBLICATION_OVERRIDE", "inherited");
    vi.stubEnv("OPENCLAW_PUBLICATION_REMOVED", "inherited");
    const keys = [
      "OPENCLAW_PUBLICATION_INHERITED",
      "OPENCLAW_PUBLICATION_OVERRIDE",
      "OPENCLAW_PUBLICATION_REMOVED",
      "GIT_NO_REPLACE_OBJECTS",
      "OPENCLAW_CLI",
    ];
    try {
      for (const env of [
        undefined,
        { OPENCLAW_PUBLICATION_OVERRIDE: "explicit", OPENCLAW_PUBLICATION_REMOVED: undefined },
      ]) {
        const result = await runPublicationCommand(
          [
            process.execPath,
            "-e",
            `console.log(JSON.stringify(${JSON.stringify(keys)}.map(key => process.env[key] ?? null)))`,
          ],
          {
            env,
            beforeRun: () => {
              process.env.OPENCLAW_PUBLICATION_INHERITED = "admitted";
            },
          },
        );
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout.toString("utf8"))).toEqual([
          "admitted",
          env ? "explicit" : "inherited",
          env ? null : "inherited",
          "1",
          "1",
        ]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["reset", "created"] as const)(
    "pins a conditional push when the remote branch was %s after admission",
    async (change) => {
      const remote = await makeDirectory("remote");
      await git(remote, ["init", "--bare", "--initial-branch=main"]);
      await fs.mkdir(f.file(".github/workflows"), { recursive: true });
      await f.write(
        ".github/workflows/example.yml",
        "name: synthetic\non: workflow_dispatch\njobs: {}\n",
      );
      await f.git("add", "-A");
      const workflowTree = await f.git("write-tree");
      const observedHead = await f.commit(workflowTree, f.previousHead, "maintainer workflow\n");
      await f.write("artifact.txt", "guest code\n");
      await f.git("add", "artifact.txt");
      const candidateTree = await f.git("write-tree");
      const candidate = await f.commit(candidateTree, observedHead, "guest code\n");
      await f.git("merge-base", "--is-ancestor", observedHead, candidate);
      if (change === "reset") {
        await f.git("push", remote, `${observedHead}:refs/heads/publication`);
        await git(remote, ["update-ref", "refs/heads/publication", f.previousHead]);
      } else {
        await f.git("push", remote, `${f.previousHead}:refs/heads/publication`);
      }
      const expectedHead = change === "reset" ? observedHead : "";
      const push = githubPublicationPushArgs(remote, candidate, "publication", expectedHead).slice(
        1,
      );
      await expect(git(f.cwd, push)).rejects.toThrow();
      expect(await git(remote, ["rev-parse", "refs/heads/publication"])).toBe(f.previousHead);
      if (expectedHead) {
        await git(remote, ["update-ref", "refs/heads/publication", expectedHead]);
      } else {
        await git(remote, ["update-ref", "-d", "refs/heads/publication"]);
      }
      await git(f.cwd, push);
      expect(await git(remote, ["rev-parse", "refs/heads/publication"])).toBe(candidate);
    },
  );

  it("publishes and recovers with worktree-scoped hooks without executing them", async () => {
    const remote = await makeDirectory("remote");
    const hooks = await makeDirectory("hooks");
    const marker = path.join(hooks, "invoked");
    const hookEnv = { ...process.env, OPENCLAW_PUBLICATION_HOOK_MARKER: marker };
    const run = (argv: string[]) => f.run(argv, { env: hookEnv });
    await git(remote, ["init", "--bare"]);
    for (const hook of ["pre-push", "post-index-change", "reference-transaction"]) {
      await fs.writeFile(
        path.join(hooks, hook),
        '#!/bin/sh\nprintf invoked > "$OPENCLAW_PUBLICATION_HOOK_MARKER"\nexit 97\n',
        { mode: 0o755 },
      );
    }
    await f.git("config", "--local", "extensions.worktreeConfig", "true");
    await f.git("config", "--worktree", "core.hooksPath", hooks);

    await expect(
      assertSafeGitPublicationWorkspace(
        f.cwd,
        async (argv, options) =>
          await runCommandBuffered(argv, {
            ...options,
            cwd: options?.cwd ?? f.cwd,
            timeoutMs: 10_000,
            maxOutputBytes: 64 * 1024,
          }),
      ),
    ).resolves.toBeUndefined();

    await rejects(
      f.update({
        env: hookEnv,
        updateRef: async () => {
          await run(githubPublicationUpdateRefArgs("main", f.headCommit, f.previousHead));
          throw new Error("response lost");
        },
      }),
      "workspace recovery is pending",
    );
    await fs.rm(f.file(".git", "index.lock"));
    const hardenedGit = ["git", "-c", `core.hooksPath=${os.devNull}`, "-c", "core.fsmonitor=false"];
    await run([...hardenedGit, "update-index", "--force-remove", "artifact.txt"]);
    await run([...hardenedGit, "add", "artifact.txt"]);
    await f.recover({
      run: async (argv, options) =>
        await git(f.cwd, argv.slice(1), options?.input, options?.env ?? hookEnv),
    });
    await expect(fs.access(marker)).rejects.toThrow();
    await run(githubPublicationPushArgs(remote, f.headCommit, "publication", ""));

    expect(await git(remote, ["rev-parse", "refs/heads/publication"])).toBe(f.headCommit);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it("rejects global attribute filters when system attributes are disabled", async () => {
    vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
    const globalAttributes = path.join(testState.home, ".config", "git", "attributes");
    await fs.mkdir(path.dirname(globalAttributes), { recursive: true });
    await f.snapshot();
    await fs.writeFile(globalAttributes, "*.secret filter=redact\n");

    await rejects(f.snapshot(), "unsupported Git clean filter");
  });

  it("reports unsupported Git instead of a workspace change when Git lacks the attribute variables", async () => {
    // Git before 2.42 answers `git var GIT_ATTR_*` with usage and exit 129
    // (observed on Debian 12's Git 2.39.5); every other probe still runs real Git.
    const runUnsupportedGitVar = async (
      argv: string[],
      options: { cwd: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
    ) => {
      if (
        argv[0] === "git" &&
        argv[1] === "var" &&
        (argv[2] === "GIT_ATTR_GLOBAL" || argv[2] === "GIT_ATTR_SYSTEM")
      ) {
        return {
          code: 129,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("usage: git var (-l | <variable>)\n"),
          termination: "exit" as const,
          error: undefined,
        };
      }
      return await runPublicationCommand(argv, options);
    };
    const error: unknown = await assertGitHubPublicationIndexHasNoFilters(
      f.cwd,
      path.join(f.cwd, ".git", "index"),
      runUnsupportedGitVar,
      64 * 1024,
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GitHubPublicationUnsupportedGitError);
    expect(resolveGitHubPublicationFailure(error)).toEqual({
      code: "unavailable",
      nextAction: expect.stringContaining("2.42"),
    });
  });

  it("settles the accepted branch and index after publication authority ends", async () => {
    let current = true;
    await f.update({
      assertCurrent: () => {
        if (!current) {
          throw new Error("publication permission ended");
        }
      },
      updateRef: async () => {
        await moveHead();
        current = false;
      },
    });

    expect(await f.state()).toEqual({
      head: f.headCommit,
      tree: f.workspaceTree,
      status: "",
      artifact: "accepted\n",
    });
    expect(
      (await fs.readdir(f.file(".git"))).filter(
        (entry) => entry === "index.lock" || entry.startsWith("index.openclaw-"),
      ),
    ).toEqual([]);
  });

  it("rejects concurrent staged changes without moving HEAD or rewriting the index", async () => {
    await f.write("concurrent.txt", "keep staged\n");
    await f.git("add", "concurrent.txt");

    await rejects(f.update({ updateRef: rejectRefUpdate }), "workspace index changed");

    expect(await f.git("rev-parse", "HEAD")).toBe(f.previousHead);
    expect(await f.git("diff", "--cached", "--name-only")).toContain("concurrent.txt");
  });

  it.each([false, true])(
    "recovers the retained index when ambiguous CAS moved=%s",
    async (moved) => {
      const indexPath = f.file(".git", "index");
      const indexBefore = await fs.readFile(indexPath);
      await rejects(
        f.update({
          updateRef: async () => {
            if (moved) {
              await moveHead();
            }
            throw new Error("response lost");
          },
        }),
        "workspace recovery is pending",
      );
      expect(await f.git("rev-parse", "HEAD")).toBe(moved ? f.headCommit : f.previousHead);
      if (!moved) {
        expect(await fs.readFile(indexPath)).toEqual(indexBefore);
        expect((await fs.stat(f.file(".git", "index.lock"))).size).toBeGreaterThan(0);
        await f.update({ updateRef: moveHead });
      } else {
        await f.recover();
        expect(await f.git("write-tree")).toBe(f.workspaceTree);
        await expect(fs.stat(f.file(".git", "index.lock"))).rejects.toThrow();
      }
      expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
      expect(await f.git("status", "--porcelain")).toBe("");
    },
  );

  it("does not install a recovered index after custody changes during Git probes", async () => {
    await interruptAcceptedUpdate();

    let current = true;
    await rejects(
      f.recover({
        assertCustody: () => {
          if (!current) {
            throw new Error("publication authority changed");
          }
        },
        run: async (argv, options) => {
          const result = await git(f.cwd, argv.slice(1), options?.input, options?.env);
          if (argv[1] === "show") {
            current = false;
          }
          return result;
        },
      }),
      "publication authority changed",
    );
    await expect(fs.stat(f.file(".git", "index.lock"))).resolves.toBeDefined();
  });

  it("does not claim another Git operation's byte-identical index lock", async () => {
    const foreignIndex = f.file("foreign-index");
    await git(f.cwd, ["read-tree", f.headCommit], undefined, {
      ...process.env,
      GIT_INDEX_FILE: foreignIndex,
    });
    await fs.rename(foreignIndex, f.file(".git", "index.lock"));

    await rejects(f.update({ updateRef: rejectRefUpdate }), "locked by another operation");

    expect(await f.git("rev-parse", "HEAD")).toBe(f.previousHead);
    expect((await fs.stat(f.file(".git", "index.lock"))).size).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "settles a definite ref CAS rejection (custody revoked: %s)",
    async (revoked) => {
      let current = true;
      await rejects(
        f.update({
          assertCustody() {
            if (!current) {
              throw new Error("Publication custody revoked");
            }
          },
          updateRef: async () => {
            const result = await runCommandBuffered(
              ["git", "update-ref", "refs/heads/main", f.headCommit, "f".repeat(40)],
              { cwd: f.cwd },
            );
            current = !revoked;
            assertGitHubPublicationRefCasCompleted(result);
          },
        }),
        "workspace branch changed before commit",
      );

      if (revoked) {
        await expect(fs.stat(f.file(".git", "index.lock"))).resolves.toBeDefined();
      } else {
        await expect(fs.stat(f.file(".git", "index.lock"))).rejects.toThrow();
      }
      const recoveries = (await fs.readdir(f.file(".git"))).filter((name) =>
        name.startsWith("index.openclaw-"),
      );
      expect(recoveries).toHaveLength(revoked ? 1 : 0);
      expect(await f.git("rev-parse", "HEAD")).toBe(f.previousHead);
    },
  );
});

it("accepts checkout-configured hooks while snapshot commands keep every hook disabled", async () => {
  const hooks = f.file("git-hooks");
  const sentinel = f.file(".hook-ran");
  await fs.mkdir(hooks);
  for (const hook of ["reference-transaction", "pre-push", "post-index-change"]) {
    await f.write(path.join("git-hooks", hook), `#!/bin/sh\nprintf hook > '${sentinel}'\n`, 0o755);
  }
  await f.git("config", "core.hooksPath", "git-hooks");
  await f.write("global-config", '[core]\nfsmonitor = "./monitor"\n');
  await f.write("monitor", `#!/bin/sh\nprintf monitor > '${sentinel}'\n`, 0o755);
  vi.stubEnv("GIT_CONFIG_GLOBAL", f.file("global-config"));
  await f.write("artifact.txt", "snapshot\n");

  await expect(f.snapshot()).resolves.toMatchObject({
    sourceHeadCommit: commitId,
    sourceIndexTree: commitId,
    workspaceTree: commitId,
  });
  await expect(fs.access(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
});

it("prunes only unadmitted raw paths from the private publication index", async () => {
  const admitted = new Set(["artifact.txt", "source-\uFFFD", "source-é\tline\n.txt"]);
  for (const file of admitted) {
    await f.write(file, "accepted content\n");
  }
  await f.git("add", "-A");
  const blob = await f.git("rev-parse", ":artifact.txt");
  const invalid = Buffer.concat([Buffer.from("source-"), Buffer.from([0xff, 0])]);
  // An index-only skipped path works even on filesystems rejecting non-UTF-8 names.
  for (const [args, input] of [
    [
      ["update-index", "-z", "--index-info"],
      Buffer.concat([Buffer.from(`100644 ${blob}\t`), invalid]),
    ],
    [["update-index", "--skip-worktree", "-z", "--stdin"], invalid],
  ] as const) {
    const result = await runPublicationCommand(["git", ...args], { cwd: f.cwd, input });
    expect(result.code).toBe(0);
  }
  await fs.mkdir(f.file("unadmitted"));
  await f.write("unadmitted/private\tdata\n.txt", "synthetic host-only bytes\n");
  const before = await fs.readFile(f.file(".git", "index"));
  const snapshot = await captureSettledGitHubPublicationWorkspaceSnapshot(
    { cwd: f.cwd },
    undefined,
    admitted,
  );
  const listing = await runPublicationCommand(
    ["git", "ls-tree", "-r", "-z", "--name-only", snapshot.workspaceTree],
    { cwd: f.cwd },
  );
  expect(listing.code).toBe(0);
  expect(listing.stdout).toEqual(Buffer.from([...admitted].toSorted().join("\0") + "\0"));
  expect(await fs.readFile(f.file(".git", "index"))).toEqual(before);
});

it("captures a large tree without buffering unrelated paths for its attribute check", async () => {
  // 600 ~540-byte entries exceed the default 256KB `ls-tree -r` output cap.
  const directory = "a".repeat(240);
  const filename = "b".repeat(240);
  await fs.mkdir(f.file(directory));
  for (let batch = 0; batch < 12; batch += 1) {
    await Promise.all(
      Array.from({ length: 50 }, (_, file) =>
        f.write(`${directory}/${filename}-${batch}-${file}`, "x\n"),
      ),
    );
  }
  await f.git("add", "-A");
  await f.git("commit", "-q", "-m", "large tree");

  await f.write(".gitattributes", "*.txt text\n");
  await f.write(`${directory}/.GITATTRIBUTES`, "*.txt -text\n");
  const transport = vi.spyOn(exec, "runCommandBuffered");
  onTestFinished(() => transport.mockRestore());
  await expect(f.snapshot()).resolves.toMatchObject({
    workspaceTree: commitId,
  });
  let inventoryBytes = 0;
  for (let index = 0; index < transport.mock.calls.length; index++) {
    if (transport.mock.calls[index]![0].some((arg) => arg === "ls-tree" || arg === "ls-files")) {
      inventoryBytes += (await transport.mock.results[index]!.value).stdout.length;
    }
  }
  expect(inventoryBytes).toBeGreaterThan(0);
  expect(inventoryBytes).toBeLessThan(1024);
});

it.each([".gitattributes", "nested/.GITATTRIBUTES"])(
  "checks newly staged attributes from the private snapshot index: %s",
  async (file) => {
    vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
    await fs.mkdir(path.dirname(f.file(file)), { recursive: true });
    await f.write(file, "*.txt text\n");
    await f.git("add", file);
    await f.snapshot();
    await f.write(file, "*.txt filter=blocked\n");
    await expect(f.snapshot()).rejects.toThrow("unsupported Git clean filter");
    expect(await f.git("show", `:${file}`)).toBe("*.txt text");
  },
);

it.each(["replace refs", "grafts"])("rejects Git replacement metadata from %s", async (kind) => {
  const head = await f.git("rev-parse", "HEAD");
  if (kind === "replace refs") {
    await f.git("update-ref", `refs/replace/${head}`, head);
  } else {
    await fs.mkdir(f.file(".git/info"), { recursive: true });
    await f.write(".git/info/grafts", `${head}\n`);
  }

  await expect(assertSafeGitPublicationWorkspace(f.cwd, runPublicationCommand)).rejects.toThrow(
    "replacement metadata",
  );
});

it("names refused transport keys and publishes past local push settings", async () => {
  const remote = await makeDirectory("remote");
  const marker = path.join(await makeDirectory("signer"), "signed");
  const signer = path.join(path.dirname(marker), "gpg");
  await fs.writeFile(signer, `#!/bin/sh\nprintf signed > "${marker}"\nexit 1\n`, { mode: 0o755 });
  await git(remote, ["init", "--bare"]);
  await f.git("config", "--local", "http.proxy", "http://127.0.0.1:9");
  const secretUrl = "https://example.test/subsection-marker/";
  await f.git("config", "--local", `url.${secretUrl}.insteadOf`, "https://github.com/");
  const refusal = await assertSafeGitPublicationWorkspace(f.cwd, runPublicationCommand).catch(
    (error: unknown) => error,
  );
  expect(resolveGitHubPublicationFailure(refusal)).toEqual({
    code: "workspace_changed",
    nextAction:
      "GitHub publication workspace has unsupported Git transport configuration: http.proxy, url.*.insteadof. Remove it from the session worktree, then retry.",
  });
  await f.git("config", "--local", "--unset", "http.proxy");
  await f.git("config", "--local", "--unset", `url.${secretUrl}.insteadOf`);
  for (const [key, value] of [
    ["push.default", "simple"],
    ["push.gpgSign", "true"],
    ["gpg.program", signer],
    ["push.pushOption", "probe"],
    ["push.negotiate", "true"],
  ] as const) {
    await f.git("config", "--local", key, value);
  }

  await expect(
    assertSafeGitPublicationWorkspace(f.cwd, runPublicationCommand),
  ).resolves.toBeUndefined();
  await f.run(githubPublicationPushArgs(remote, f.headCommit, "publication", ""));

  expect(await git(remote, ["rev-parse", "refs/heads/publication"])).toBe(f.headCommit);
  await expect(fs.access(marker)).rejects.toThrow();
});
