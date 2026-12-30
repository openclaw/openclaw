import { execFileSync } from "node:child_process";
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
  pulls: [] as Array<{ html_url: string; head: string; base: string }>,
  posts: 0,
  loseCreateResponse: false,
  crashBeforeCreate: false,
  baseFetchRefs: [] as string[],
}));

vi.mock("../agents/github-host.js", async (original) => ({
  ...(await original<typeof import("../agents/github-host.js")>()),
  githubRepositoryUrl: () => `file://${github.bare}`,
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
      if (argv.includes(`file://${github.bare}`)) {
        expect(options?.env?.GIT_ALLOW_PROTOCOL).toBe("https");
        if (argv.includes("fetch")) {
          github.baseFetchRefs.push(git(options!.cwd!, "for-each-ref", "--format=%(refname)"));
        }
        return await actual.runCommandBuffered(argv, {
          ...options,
          env: { ...options?.env, GIT_ALLOW_PROTOCOL: "file" },
        });
      }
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
        const repo = { full_name: "OpenClaw/OpenClaw" };
        const ref = head.split(":")[1]!;
        return reply(
          github.pulls
            .filter((pull) => pull.head === head)
            .map((pull) => ({
              html_url: pull.html_url,
              head: { ref, sha: git(github.bare, "rev-parse", "refs/heads/" + ref), repo },
              base: { ref: pull.base, repo },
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
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label: "linear-publication" }, async (state) => {
    github.pulls = [];
    github.posts = 0;
    github.loseCreateResponse = false;
    github.crashBeforeCreate = false;
    github.baseFetchRefs = [];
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
      });
    const remoteHead = () => git(github.bare, "rev-parse", `refs/heads/${BRANCH}`);
    await run({ cwd, publish, remoteHead });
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

it.each([true, false])(
  "publishes against a newer base without reading local refs in a partial clone (partial: %s)",
  async (partial) => {
    await withPublication(async ({ cwd, publish, remoteHead }) => {
      git(github.bare, "config", "uploadpack.allowFilter", "true");
      git(cwd, "remote", "add", "origin", `file://${github.bare}`);
      if (partial) {
        git(cwd, "config", "remote.origin.promisor", "true");
        git(cwd, "config", "remote.origin.partialclonefilter", "blob:none");
      }
      const newer = path.join(path.dirname(cwd), "newer");
      git(path.dirname(cwd), "clone", "-q", github.bare, newer);
      await fs.writeFile(path.join(newer, "other.txt"), "newer base\n");
      git(newer, "add", ".");
      git(newer, "commit", "-qm", "newer base");
      git(newer, "push", "-q", "origin", "main");
      const base = git(newer, "rev-parse", "HEAD");
      const config = await fs.readFile(path.join(cwd, ".git", "config"), "utf8");

      const published = await publish();

      expect(remoteHead()).toBe(published.headCommit);
      expect(git(cwd, "cat-file", "-t", base)).toBe("commit");
      const missing = git(cwd, "rev-list", "--objects", "--missing=print", base)
        .split("\n")
        .filter((line) => line.startsWith("?"));
      expect(missing).toHaveLength(partial ? 1 : 0);
      expect(github.baseFetchRefs).toHaveLength(1);
      expect(github.baseFetchRefs[0] === "").toBe(partial);
      expect(await fs.readFile(path.join(cwd, ".git", "config"), "utf8")).toBe(config);
    });
  },
);

it("keeps a named update local when the PR is no longer open", async () => {
  await withPublication(async ({ cwd, publish, remoteHead }) => {
    const initial = await publish();
    github.pulls = [];
    await fs.writeFile(path.join(cwd, "file.txt"), "follow-up\n");
    await expect(publish(initial.headCommit, undefined, sha256Hex(initial.url))).rejects.toThrow(
      "The requested PR is not open on this publishing branch",
    );
    expect(remoteHead()).toBe(initial.headCommit);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(initial.headCommit);
    expect(await fs.readFile(path.join(cwd, "file.txt"), "utf8")).toBe("follow-up\n");
    expect(github.posts).toBe(1);
  });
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

it("finds the PR after a lost response even when GitHub canonicalizes repository casing", async () => {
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

it("refuses to overwrite a branch someone else pushed, with a one-line error", async () => {
  await withPublication(async ({ cwd, publish, remoteHead }) => {
    const first = await publish();
    const foreign = path.join(path.dirname(cwd), "foreign");
    git(path.dirname(cwd), "clone", "-q", "-b", BRANCH, github.bare, foreign);
    await fs.writeFile(path.join(foreign, "file.txt"), "foreign\n");
    git(foreign, "commit", "-qam", "foreign");
    git(foreign, "push", "-q", "origin", BRANCH);
    const foreignHead = remoteHead();
    git(cwd, "commit", "-q", "--amend", "-m", "rewrite the published head");

    const error = await publish(first.headCommit).catch((caught: unknown) => caught);

    const failure = resolveGitHubPublicationFailure(error);
    expect(failure.code).toBe("push_rejected");
    expect(failure.nextAction).toMatch(/stale info.*Retry the publication\.$/u);
    expect(failure.nextAction).not.toContain("\n");
    expect(failure.nextAction).not.toContain(github.bare);
    expect(remoteHead()).toBe(foreignHead);
    expect(github.posts).toBe(1);
  });
});
