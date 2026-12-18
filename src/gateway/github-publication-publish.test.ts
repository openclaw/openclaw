import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGitHubPublicationFailure } from "./github-publication-failure.js";
import { captureGitHubPublicationWorkspaceSnapshot } from "./github-publication-git-transport.js";

const github = vi.hoisted(() => ({
  bare: "",
  fork: "",
  pulls: [] as Array<{
    html_url: string;
    head: string;
    base: string;
    headRepository?: string;
    headOwnerId?: number;
    headBranch?: string;
    baseRepository?: string;
  }>,
  posts: 0,
  loseCreateResponse: false,
  crashBeforeCreate: false,
}));

vi.mock("../agents/github-host.js", async (original) => ({
  ...(await original<typeof import("../agents/github-host.js")>()),
  githubRepositoryUrl: (repository: string) => {
    if (repository === "openclaw/openclaw") {
      return `file://${github.bare}`;
    }
    if (repository === "publisher/openclaw" && github.fork) {
      return `file://${github.fork}`;
    }
    throw new Error(`Unexpected publication repository: ${repository}`);
  },
}));

vi.mock("../process/exec.js", async (original) => {
  const actual = await original<typeof import("../process/exec.js")>();
  const reply = (value: unknown, code = 0) => ({
    code,
    signal: null,
    killed: false,
    termination: "exit" as const,
    stdout: Buffer.from(code === 0 ? JSON.stringify(value) : ""),
    stderr: Buffer.from(code === 0 ? "" : String(value)),
  });
  return {
    ...actual,
    runCommandBuffered: async (
      argv: string[],
      options: Parameters<typeof actual.runCommandBuffered>[1],
    ) => {
      if (argv[0] !== "gh") {
        return await actual.runCommandBuffered(argv, options);
      }
      const endpoint = argv.find((arg) => arg.startsWith("repos/")) ?? "";
      if (endpoint === "repos/openclaw/openclaw/git/ref/heads/main") {
        const sha = (
          await actual.runCommandBuffered(["git", "rev-parse", "refs/heads/main"], {
            cwd: github.bare,
            timeoutMs: 10_000,
          })
        ).stdout
          .toString("utf8")
          .trim();
        return reply({ ref: "refs/heads/main", sha });
      }
      if (endpoint.startsWith("repos/openclaw/openclaw/pulls?head=")) {
        const head = decodeURIComponent(/head=([^&]+)/u.exec(endpoint)![1]!);
        return reply(
          github.pulls
            .filter((pull) => pull.head === head)
            .map((pull) => ({
              html_url: pull.html_url,
              state: "open",
              head: {
                ref: pull.headBranch ?? pull.head.slice(pull.head.indexOf(":") + 1),
                repo: {
                  full_name: pull.headRepository ?? "openclaw/openclaw",
                  owner: { id: pull.headOwnerId ?? 42, login: pull.head.split(":")[0] },
                },
              },
              base: {
                ref: pull.base,
                repo: { full_name: pull.baseRepository ?? "openclaw/openclaw" },
              },
            })),
        );
      }
      if (endpoint === "repos/openclaw/openclaw/pulls" && argv.includes("POST")) {
        github.posts += 1;
        if (github.crashBeforeCreate) {
          github.crashBeforeCreate = false;
          return reply("gh: connection reset", 1);
        }
        const input = JSON.parse(String(options?.input)) as { head: string; base: string };
        const pull = {
          html_url: `https://github.com/openclaw/openclaw/pull/${github.pulls.length + 1}`,
          head: input.head,
          base: input.base,
        };
        github.pulls.push(pull);
        if (github.loseCreateResponse) {
          github.loseCreateResponse = false;
          return reply("gh: Bad Gateway (HTTP 502)", 1);
        }
        return reply(pull);
      }
      return reply(`gh: Not Found (HTTP 404) ${endpoint}`, 1);
    },
  };
});

const { publishGitHubWorktree } = await import("./github-publication-publish.js");

const BRANCH = "openclaw/linear-publication";
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();

async function withPublication(
  run: (fixture: {
    cwd: string;
    publish: (
      lastPublishedHead?: string | null,
      confirmed?: { sourceHeadCommit: string; workspaceTree: string },
      updateTargetDigest?: string,
    ) => ReturnType<typeof publishGitHubWorktree>;
    remoteHead: () => string;
    assertPullRequestReuse: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  fork = false,
) {
  await withOpenClawTestState({ label: "linear-publication" }, async (state) => {
    github.pulls = [];
    github.fork = "";
    github.posts = 0;
    github.loseCreateResponse = false;
    github.crashBeforeCreate = false;
    setRuntimeConfigSnapshot({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
    github.bare = state.path("origin.git");
    const cwd = state.path("worktree");
    git(state.root, "init", "-q", "--bare", "-b", "main", github.bare);
    await fs.mkdir(cwd);
    git(cwd, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(cwd, "file.txt"), "base\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    git(cwd, "push", "-q", github.bare, "main");
    git(cwd, "switch", "-qc", "local-name-is-irrelevant");
    await fs.writeFile(path.join(cwd, "file.txt"), "change\n");
    if (fork) {
      github.fork = state.path("fork.git");
      git(state.root, "init", "-q", "--bare", "-b", "main", github.fork);
      git(cwd, "push", "-q", github.fork, "main");
      git(cwd, "commit", "-qam", "fork contribution");
      git(cwd, "push", "-q", github.fork, `HEAD:refs/heads/${BRANCH}`);
      github.pulls.push({
        html_url: "https://github.com/openclaw/openclaw/pull/7",
        head: `publisher:${BRANCH}`,
        base: "main",
        headRepository: "publisher/openclaw",
      });
    }
    const assertPullRequestReuse = vi.fn(async () => {});
    const publish = (
      lastPublishedHead?: string | null,
      confirmed?: { sourceHeadCommit: string; workspaceTree: string },
      updateTargetDigest?: string,
    ) =>
      publishGitHubWorktree({
        row: {
          request_id: "request-1",
          agent_id: "main",
          session_id: "session-1",
          session_key: "agent:main:dashboard:linear",
          branch: BRANCH,
          title: "Linear publication",
          body: "Publish the change.",
          draft: 0,
          created_at_ms: 1,
        },
        cwd,
        storePath: state.path("sessions.sqlite"),
        readCurrentEntry: () => undefined,
        identity: {
          source: "system-configured",
          profileId: "ghp_11111111111111111111111111111111",
          account: { accountId: 42, login: "publisher", avatarUrl: null },
          env: { GH_TOKEN: "synthetic-publication-token" },
        },
        target: {
          pushRepository: "openclaw/openclaw",
          repository: "openclaw/openclaw",
          branch: BRANCH,
          baseBranch: "main",
          pushOwner: "openclaw",
          githubHost: "github.com",
        },
        lastPublishedHead,
        confirmed,
        updateTargetDigest,
        assertWorkflowChangesAllowed: () => {},
        assertPullRequestReuse,
      });
    const remoteHead = () => git(github.fork || github.bare, "rev-parse", `refs/heads/${BRANCH}`);
    await run({ cwd, publish, remoteHead, assertPullRequestReuse });
  });
}

it("commits the remaining change, pushes HEAD to the session branch and opens one PR", async () => {
  await withPublication(async ({ cwd, publish, remoteHead }) => {
    const published = await publish();

    expect(published.url).toBe("https://github.com/openclaw/openclaw/pull/1");
    expect(published.headCommit).toBe(git(cwd, "rev-parse", "HEAD"));
    expect(remoteHead()).toBe(published.headCommit);
    expect(git(cwd, "status", "--porcelain")).toBe("");
    expect(github.pulls).toEqual([
      { html_url: published.url, head: `openclaw:${BRANCH}`, base: "main" },
    ]);
    expect(await publish(published.headCommit)).toEqual(published);
    expect(github.posts).toBe(1);
  });
});

it.each([false, true])(
  "keeps a named update local when the PR is no longer open (fork=%s)",
  async (fork) => {
    await withPublication(async ({ cwd, publish, remoteHead }) => {
      const initial = fork
        ? { url: github.pulls[0]!.html_url, headCommit: remoteHead() }
        : await publish();
      github.pulls = [];
      await fs.writeFile(path.join(cwd, "file.txt"), "follow-up\n");
      await expect(publish(initial.headCommit, undefined, sha256Hex(initial.url))).rejects.toThrow(
        "The requested PR is not open on this publishing branch",
      );
      expect(remoteHead()).toBe(initial.headCommit);
      expect(git(cwd, "rev-parse", "HEAD")).toBe(initial.headCommit);
      expect(await fs.readFile(path.join(cwd, "file.txt"), "utf8")).toBe("follow-up\n");
      expect(github.posts).toBe(fork ? 0 : 1);
    }, fork);
  },
);

it("updates the named publisher fork despite conflicting base history, without touching upstream", async () => {
  await withPublication(async ({ cwd, publish, remoteHead, assertPullRequestReuse }) => {
    const forkHead = remoteHead();
    const url = github.pulls[0]!.html_url;
    git(cwd, "branch", "-m", BRANCH);
    git(cwd, "switch", "-q", "main");
    await fs.writeFile(path.join(cwd, "file.txt"), "upstream change\n");
    git(cwd, "commit", "-qam", "conflicting upstream change");
    git(cwd, "push", "-q", github.bare, "main");
    const baseHead = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", BRANCH);
    await fs.writeFile(path.join(cwd, "file.txt"), "fork follow-up\n");
    git(cwd, "commit", "-qam", "fork follow-up");
    const pendingHead = git(cwd, "rev-parse", "HEAD");
    const conflict = spawnSync("git", ["merge-tree", "--write-tree", baseHead, pendingHead], {
      cwd,
      env,
      encoding: "utf8",
    });
    expect(conflict.status).toBe(1);
    expect(conflict.stdout).toContain("CONFLICT (content): Merge conflict in file.txt");
    expect(git(cwd, "ls-files", "--unmerged")).toBe("");

    const published = await publish(forkHead, undefined, sha256Hex(url));

    expect(published.url).toBe(url);
    expect(remoteHead()).toBe(published.headCommit);
    expect(git(cwd, "merge-base", forkHead, published.headCommit)).toBe(forkHead);
    expect(git(cwd, "merge-base", pendingHead, published.headCommit)).toBe(pendingHead);
    expect(git(github.bare, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(
      `refs/heads/main:${baseHead}`,
    );
    expect(git(github.fork, "show", `${BRANCH}:file.txt`)).toBe("fork follow-up");
    expect(assertPullRequestReuse).toHaveBeenCalledWith(url);
    expect(await publish(published.headCommit, undefined, sha256Hex(url))).toEqual(published);
    expect(github.pulls).toHaveLength(1);
    expect(github.posts).toBe(0);

    expect(() => git(cwd, "merge", "--no-edit", "main")).toThrow();
    expect(git(cwd, "ls-files", "--unmerged")).not.toBe("");
    await expect(publish(published.headCommit, undefined, sha256Hex(url))).rejects.toThrow(
      "Workspace base integration is pending",
    );
    expect(remoteHead()).toBe(published.headCommit);
    expect(github.posts).toBe(0);
  }, true);
});

it("refuses mismatched fork targets and denied PR reuse before changing either repository", async () => {
  await withPublication(async ({ cwd, publish, remoteHead, assertPullRequestReuse }) => {
    const forkHead = remoteHead();
    const upstreamRefs = git(github.bare, "for-each-ref", "--format=%(refname):%(objectname)");
    const pull = github.pulls[0]!;
    await fs.writeFile(path.join(cwd, "file.txt"), "pending follow-up\n");
    for (const changes of [
      { html_url: "https://github.com/openclaw/openclaw/pull/8" },
      { baseRepository: "other/repository" },
      { headOwnerId: 99 },
      { headRepository: "other/openclaw" },
      { headBranch: "other-branch" },
    ]) {
      github.pulls = [{ ...pull, ...changes }];
      await expect(publish(forkHead, undefined, sha256Hex(pull.html_url))).rejects.toThrow(
        "The requested PR is not open on this publishing branch",
      );
    }
    expect(assertPullRequestReuse).not.toHaveBeenCalled();
    github.pulls = [pull];
    assertPullRequestReuse.mockRejectedValueOnce(new Error("PR reuse denied"));
    await expect(publish(forkHead, undefined, sha256Hex(pull.html_url))).rejects.toThrow(
      "PR reuse denied",
    );
    expect(remoteHead()).toBe(forkHead);
    expect(git(github.bare, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(
      upstreamRefs,
    );
    expect(git(cwd, "rev-parse", "HEAD")).toBe(forkHead);
    expect(await fs.readFile(path.join(cwd, "file.txt"), "utf8")).toBe("pending follow-up\n");
    expect(github.posts).toBe(0);
  }, true);
});

it("retries after a crash between push and PR creation without a duplicate PR", async () => {
  await withPublication(async ({ cwd, publish, remoteHead }) => {
    const approved = await captureGitHubPublicationWorkspaceSnapshot({ cwd });
    github.crashBeforeCreate = true;
    await expect(publish(undefined, approved)).rejects.toThrow("connection reset");
    const pushed = remoteHead();
    expect(git(cwd, "rev-parse", "HEAD")).toBe(pushed);

    const retried = await publish(pushed, approved);

    expect(retried).toEqual({
      url: "https://github.com/openclaw/openclaw/pull/1",
      headCommit: pushed,
    });
    expect(github.pulls).toHaveLength(1);
  });
});

it("finds the PR GitHub created when the create response is lost", async () => {
  await withPublication(async ({ publish, remoteHead }) => {
    github.loseCreateResponse = true;

    const published = await publish();

    expect(published).toEqual({
      url: "https://github.com/openclaw/openclaw/pull/1",
      headCommit: remoteHead(),
    });
    expect(github.posts).toBe(1);
    expect(github.pulls).toHaveLength(1);
  });
});

it("refuses contents or history other than what a personal confirmation approved", async () => {
  await withPublication(async ({ cwd, publish }) => {
    const approved = await captureGitHubPublicationWorkspaceSnapshot({ cwd });
    const expectRefused = async (confirmed: typeof approved) => {
      await expect(publish(undefined, confirmed)).rejects.toMatchObject({
        failure: { code: "workspace_changed" },
      });
      expect(git(github.bare, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe(
        "refs/heads/main",
      );
      expect(github.posts).toBe(0);
    };

    await expectRefused({ ...approved, workspaceTree: git(cwd, "rev-parse", "HEAD^{tree}") });
    await fs.writeFile(path.join(cwd, "secret.txt"), "synthetic secret\n");
    git(cwd, "add", "secret.txt");
    git(cwd, "commit", "-qm", "add secret");
    git(cwd, "rm", "-q", "secret.txt");
    git(cwd, "commit", "-qm", "remove secret");
    await expectRefused(approved);
  });
});

it.each([false, true])(
  "refuses to overwrite a branch someone else pushed, with a one-line error (fork=%s)",
  async (fork) => {
    await withPublication(async ({ cwd, publish, remoteHead }) => {
      const first = fork
        ? { url: github.pulls[0]!.html_url, headCommit: remoteHead() }
        : await publish();
      const remote = github.fork || github.bare;
      const foreign = path.join(path.dirname(cwd), "foreign");
      git(path.dirname(cwd), "clone", "-q", "-b", BRANCH, remote, foreign);
      await fs.writeFile(path.join(foreign, "file.txt"), "foreign\n");
      git(foreign, "commit", "-qam", "foreign");
      git(foreign, "push", "-q", "origin", BRANCH);
      const foreignHead = remoteHead();
      git(cwd, "commit", "-q", "--amend", "-m", "rewrite the published head");

      const error = await publish(
        first.headCommit,
        undefined,
        fork ? sha256Hex(first.url) : undefined,
      ).catch((caught: unknown) => caught);

      const failure = resolveGitHubPublicationFailure(error);
      expect(failure.code).toBe("push_rejected");
      expect(failure.nextAction).toMatch(/stale info.*Retry the publication\.$/u);
      expect(failure.nextAction).not.toContain("\n");
      expect(failure.nextAction).not.toContain(remote);
      expect(remoteHead()).toBe(foreignHead);
      expect(github.posts).toBe(fork ? 0 : 1);
    }, fork);
  },
);
