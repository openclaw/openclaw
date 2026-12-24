// oxfmt-ignore
import { interruptCanonicalWorkspaceAcceptance, bindFixtureRuntime, fixture, mocks } from "./github-pr-workspace-preparation.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import {
  commandResult,
  installGitHubPublicationTestHarness,
  overrideCommands,
} from "./github-publication.test-support.js";
import { parseLocalWorkspaceSourcePaths } from "./worker-environments/local-workspace-inventory.js";
import * as workspaceProjection from "./worker-environments/local-workspace-projection.js";
import { withLocalWorkspaceStore } from "./worker-environments/local-workspace-store.js";

describe("imported PR source refresh", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it("returns actionable oversized-result errors through the PR tool and permits a smaller retry", async () => {
    const f = await fixture();
    const { runCommandBuffered } =
      await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
    const transport = mocks.runCommand.getMockImplementation()!;
    mocks.runCommand.mockImplementation(
      async (argv: string[], options: Parameters<typeof runCommandBuffered>[1]) =>
        argv[0] === "git" && (argv.includes("cat-file") || argv.includes("ls-tree"))
          ? await runCommandBuffered(argv, options)
          : await transport(argv, options),
    );
    await f.invoke();
    await fs.writeFile(path.join(f.projection, "saved-note.txt"), "keep this guest work\n");
    const git = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
    const gitWithInput = async (args: string[], input: string) => {
      const result = await transport(["git", "-C", f.upstream, ...args], { input });
      if (result.code !== 0) {
        throw new Error(result.stderr.toString("utf8"));
      }
      return result.stdout.toString("utf8").trim();
    };
    await git("checkout", "topic/existing");
    const originalHead = await git("rev-parse", "HEAD");
    const originalTree = await git("rev-parse", "HEAD^{tree}");
    const blob = await gitWithInput(["hash-object", "-w", "--stdin"], "synthetic\n");
    await git("read-tree", originalTree);
    await gitWithInput(
      ["update-index", "-z", "--index-info"],
      Array.from(
        { length: 50_001 },
        (_, index) =>
          `100644 ${blob}\tgenerated-fixture/${Math.floor(index / 1000)}/${index}.txt\0`,
      ).join(""),
    );
    const oversizedTree = await git("write-tree");
    const oversizedHead = await git(
      "commit-tree",
      oversizedTree,
      "-p",
      originalHead,
      "-m",
      "Accidentally track generated files",
    );
    await git("update-ref", "refs/heads/topic/existing", oversizedHead, originalHead);
    await git("read-tree", originalTree);
    f.pr.head.sha = oversizedHead;
    f.branch.commit.sha = oversizedHead;

    await expect(f.invoke()).rejects.toThrow(/Workspace result changes .*gitignore/u);
    expect(await fs.readFile(path.join(f.projection, "saved-note.txt"), "utf8")).toBe(
      "keep this guest work\n",
    );

    const removalHead = await git(
      "commit-tree",
      originalTree,
      "-p",
      oversizedHead,
      "-m",
      "Remove generated files",
    );
    await git("update-ref", "refs/heads/topic/existing", removalHead, oversizedHead);
    const headCommit = await f.advanceHead({ ".gitignore": "generated-fixture/\n" });
    expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit });
    expect(await fs.readFile(path.join(f.projection, "saved-note.txt"), "utf8")).toBe(
      "keep this guest work\n",
    );
    expect(f.writes).toEqual([]);
  }, 120_000);

  it.each([false, true])(
    "recovers a pending refresh before a further PR head (bound runtime=%s)",
    async (boundRuntime) => {
      const f = await fixture();
      expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: f.headCommit });
      const runtime = boundRuntime ? await bindFixtureRuntime(f) : undefined;
      using _ = runtime?.projection;
      await fs.writeFile(path.join(f.projection, "artifact.txt"), "guest saved conflict\n");
      await fs.writeFile(path.join(f.projection, "untracked.txt"), "retained through recovery\n");
      const acceptedHead = await f.advanceHead({
        "artifact.txt": "remote PR change\n",
        "pr.txt": "remote PR update\n",
      });
      const { interruption, wasInterrupted } = interruptCanonicalWorkspaceAcceptance(
        "interrupted after canonical acceptance",
      );
      try {
        await expect(f.invoke()).rejects.toThrow("indeterminate and requires recovery");
      } finally {
        interruption.mockRestore();
      }
      expect(wasInterrupted()).toBe(true);
      expect(f.readSession().worktree?.githubPullRequest).toMatchObject({
        url: f.pr.html_url,
        origin: "external-pr",
        head: { commit: acceptedHead },
        preparedHeadCommit: f.headCommit,
      });
      await expect(f.invoke({ action: "refresh_base", pullRequestUrl: undefined })).rejects.toThrow(
        "Finish prepare_pr",
      );
      await f.advanceHead({ "newer-pr.txt": "remote advanced during recovery\n" });
      f.pr.base.ref = "new-destination";
      f.pr.base.sha = f.headCommit;
      if (boundRuntime) {
        expect(runtime?.isPaused()).toBe(false);
        await fs.writeFile(path.join(f.projection, "during-refresh.txt"), "later guest write\n");
      } else {
        await closeOpenClawAgentDatabasesAsync();
      }
      expect(await f.invoke()).toMatchObject({
        status: "conflicts",
        headCommit: acceptedHead,
        headChanged: true,
        conflictPaths: ["artifact.txt"],
      });
      expect(runtime?.isPaused() ?? false).toBe(false);
      if (boundRuntime) {
        expect(await fs.readFile(path.join(f.projection, "during-refresh.txt"), "utf8")).toBe(
          "later guest write\n",
        );
      }
      const conflict = await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8");
      expect(conflict).toContain("guest saved conflict");
      expect(conflict).toContain("remote PR change");
      expect(await fs.readFile(path.join(f.projection, "untracked.txt"), "utf8")).toBe(
        "retained through recovery\n",
      );
      await expect(fs.stat(path.join(f.projection, "newer-pr.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        f.invoke({ conflictsResolved: true, expectedHeadCommit: f.pr.head.sha }),
      ).rejects.toThrow("changed");
      await fs.writeFile(
        path.join(f.projection, "artifact.txt"),
        "remote PR change\nguest saved conflict\n",
      );
      await fs.writeFile(path.join(f.projection, "untracked.txt"), "staged-only guest work\n");
      await f.guestGit("add", "untracked.txt");
      await fs.writeFile(path.join(f.projection, "untracked.txt"), "retained through recovery\n");
      await expect(
        f.invoke({ conflictsResolved: true, expectedHeadCommit: acceptedHead }),
      ).rejects.toThrow("Commit the staged changes");
      expect(await f.guestGit("show", ":untracked.txt")).toBe("staged-only guest work");
      await f.guestGit("rm", "--cached", "-f", "--quiet", "untracked.txt");
      await fs.writeFile(path.join(f.projection, "artifact.txt"), "staged-only resolution\n");
      await f.guestGit("add", "artifact.txt");
      await fs.writeFile(
        path.join(f.projection, "artifact.txt"),
        "remote PR change\nguest saved conflict\n",
      );
      await expect(
        f.invoke({ conflictsResolved: true, expectedHeadCommit: acceptedHead }),
      ).rejects.toThrow("Commit the staged changes");
      await f.guestGit("add", "artifact.txt");
      expect(
        await f.invoke({ conflictsResolved: true, expectedHeadCommit: acceptedHead }),
      ).toMatchObject({
        status: "prepared",
        headCommit: acceptedHead,
        headChanged: true,
        review: { mode: "local", base: f.headCommit },
      });
      expect(f.readSession().worktree?.githubPullRequest?.base.branch).toBe("new-destination");
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBe(acceptedHead);
      expect(await f.guestGit("show", ":pr.txt")).toBe("remote PR update");
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: f.pr.head.sha,
        headChanged: false,
      });
      expect(await fs.readFile(path.join(f.projection, "newer-pr.txt"), "utf8")).toBe(
        "remote advanced during recovery\n",
      );
      expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe(
        "remote PR change\nguest saved conflict\n",
      );
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBe(f.pr.head.sha);
      expect(f.readSession().worktree?.githubPullRequest?.origin).toBe("external-pr");
      expect(f.writes).toEqual([]);
    },
  );
  async function ownBotPublishedPr(linked: boolean, fork = false) {
    const f = await fixture({ priorPublication: true, linked, fork });
    const published = f.priorPublication;
    if (published?.status !== "published") {
      throw new Error("The session did not publish its PR");
    }
    const upstreamGit = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
    await f.git("push", f.upstream, `${published.headCommit}:refs/heads/${published.branch}`);
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    Object.assign(f.pr, {
      number: Number(published.url.split("/").at(-1)),
      html_url: published.url,
    });
    f.pr.head.ref = f.branch.name = published.branch;
    f.pr.head.sha = f.branch.commit.sha = published.headCommit;
    return { f, published, upstreamGit };
  }
  it.each([
    { row: "own publication, no linked account", allowed: true },
    { row: "other PR, linked reader", allowed: false },
    { row: "other PR, linked writer", allowed: true },
    { row: "own private publication, no linked reader", allowed: false },
  ])("decides every PR action the same way: $row", async ({ row, allowed }) => {
    const own = row.startsWith("own");
    const f = own ? (await ownBotPublishedPr(false)).f : await fixture();
    if (!own) {
      f.pr.user = { id: 999, login: "someone" };
    }
    Object.assign(f.pr, {
      node_id: "PR_node",
      mergeable: true,
      mergeable_state: "clean",
      title: "Existing PR",
      body: null,
      merge_commit_sha: null,
    });
    f.pr.base.repo.private = row.includes("private");
    if (row.endsWith("writer")) {
      overrideCommands((argv) =>
        argv.at(-1) === "repos/openclaw/openclaw/collaborators/contributor/permission"
          ? commandResult(JSON.stringify({ permission: "write", user: { id: 101 } }))
          : undefined,
      );
    }
    const results: PromiseSettledResult<unknown>[] = [];
    for (const action of ["inspect_pr", "edit", "rebase"]) {
      results.push(...(await Promise.allSettled([f.invoke({ action })])));
    }
    if (allowed) {
      expect(
        results.map((result) => (result.status === "fulfilled" ? "ok" : String(result.reason))),
      ).toEqual(["ok", "ok", "ok"]);
      expect(results[2]).toMatchObject({
        value: { status: "inspected", headCommit: f.pr.head.sha },
      });
    } else {
      const message = row.includes("private") ? "could not be verified as yours" : "write access";
      for (const result of results) {
        expect(result).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringContaining(message) },
        });
      }
    }
    expect(f.writes).toEqual([]);
  });
  it.each([false, true])(
    "refreshes the live target when PR metadata stays stale (own publication=%s)",
    async (ownPublication) => {
      const f = ownPublication ? (await ownBotPublishedPr(false)).f : await fixture();
      await f.invoke();
      const refresh = () => f.invoke({ action: "refresh_base", pullRequestUrl: undefined });
      await refresh();
      const acceptedHead = f.readSession().worktree!.githubPullRequest!.head.commit;
      const staleBase = f.pr.base.sha;
      const upstreamGit = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
      await upstreamGit("checkout", f.pr.base.ref);
      await fs.writeFile(path.join(f.upstream, "live-base.txt"), "new live target contents\n");
      await upstreamGit("add", "live-base.txt");
      await upstreamGit("commit", "-m", "Advance the unchanged target branch");
      const liveBase = await upstreamGit("rev-parse", "HEAD");
      expect(liveBase).not.toBe(staleBase);
      const [prFile = ""] = (await f.guestGit("diff", "--cached", "--name-only")).split("\n");
      await fs.writeFile(path.join(f.projection, prFile), "uncommitted guest edit\n");
      expect(await f.guestGit("status", "--porcelain", "--", prFile)).toMatch(/^[AM]M /u);
      expect(await refresh()).toMatchObject({ status: "refreshed", baseCommit: liveBase });
      expect(await fs.readFile(path.join(f.projection, prFile), "utf8")).toBe(
        "uncommitted guest edit\n",
      );
      expect(await fs.readFile(path.join(f.projection, "live-base.txt"), "utf8")).toBe(
        "new live target contents\n",
      );
      expect(f.readSession().worktree!.githubPullRequest).toMatchObject({
        head: { commit: acceptedHead },
        base: { branch: f.pr.base.ref, commit: liveBase },
      });
      expect(f.pr.base.sha).toBe(staleBase);
      expect(f.writes).toEqual([]);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await f.invoke()).toMatchObject({
          status: "prepared",
          review: { mode: "local", base: liveBase },
        });
        expect(f.readSession().worktree!.githubPullRequest!.base.commit).toBe(liveBase);
        expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(liveBase);
        expect(
          await f.guestGit("diff", "--cached", "--name-only", "refs/openclaw/review-base"),
        ).not.toContain("live-base.txt");
      }
    },
  );
  it("preserves a completed checkpoint and staged-only edits after a pending merge refusal", async () => {
    const f = await fixture();
    await f.invoke();
    const completed = await f.guestGit("rev-parse", "refs/openclaw/review-base");
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "staged-only merge work\n");
    await f.guestGit("add", "artifact.txt");
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "unstaged merge work\n");
    const index = await f.guestGit("write-tree");
    const merge = path.join(await f.guestGit("rev-parse", "--absolute-git-dir"), "MERGE_HEAD");
    await fs.writeFile(merge, `${f.headCommit}\n`);
    try {
      await expect(f.invoke()).rejects.toThrow("Finish the pending sandbox Git merge");
      const observed = await f.sandbox.backend!.runShellCommand({
        script: "git rev-parse --verify --quiet refs/openclaw/review-base || :",
      });
      expect.soft(observed.stdout.toString().trim()).toBe(completed);
    } finally {
      await fs.rm(merge);
    }
    await f.invoke();
    expect(await f.guestGit("write-tree")).toBe(index);
    expect(await f.guestGit("show", ":artifact.txt")).toBe("staged-only merge work");
    expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe(
      "unstaged merge work\n",
    );
  });

  it.each(["index lock", "inventory response", "host inventory"])(
    "restages a refresh after losing its %s",
    async (fault) => {
      const f = await fixture();
      await f.invoke();
      const upstreamGit = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
      await upstreamGit("checkout", f.pr.base.ref);
      await fs.writeFile(path.join(f.upstream, "live-base.txt"), "new live target contents\n");
      await upstreamGit("add", "live-base.txt");
      await upstreamGit("commit", "-m", "Advance the target branch");
      const liveBase = await upstreamGit("rev-parse", "HEAD");
      const refresh = () => f.invoke({ action: "refresh_base", pullRequestUrl: undefined });
      const index = await f.guestGit("write-tree");
      const lock = path.join(await f.guestGit("rev-parse", "--absolute-git-dir"), "index.lock");
      const backend = f.sandbox.backend!;
      const run = backend.runShellCommand.bind(backend);
      let lost = false;
      const project = workspaceProjection.withLocalWorkspaceProjection;
      const metadataFailure = vi
        .spyOn(workspaceProjection, "withLocalWorkspaceProjection")
        .mockImplementation((workspace, operation) =>
          project(workspace, (state) =>
            operation({
              ...state,
              canonicalPaths: async () => {
                if (
                  fault === "host inventory" &&
                  !lost &&
                  state.current().base_commit === liveBase
                ) {
                  lost = true;
                  throw new Error("host canonical inventory unavailable");
                }
                return await state.canonicalPaths();
              },
            }),
          ),
        );
      const interruption = vi
        .spyOn(backend, "runShellCommand")
        .mockImplementation(async (command) => {
          const result = await run(command);
          if (
            fault === "inventory response" &&
            !lost &&
            command.script.includes("git update-ref -d refs/openclaw/review-base")
          ) {
            expect(result.code).toBe(0);
            lost = true;
            throw new Error("lost inventory response");
          }
          return result;
        });
      if (fault === "index lock") {
        await fs.writeFile(lock, "");
      }
      try {
        await expect(refresh()).rejects.toThrow(
          fault === "index lock"
            ? "index.lock"
            : fault === "host inventory"
              ? "host canonical inventory unavailable"
              : "lost inventory response",
        );
      } finally {
        interruption.mockRestore();
        metadataFailure.mockRestore();
        if (fault === "index lock") {
          await fs.rm(lock);
        }
      }
      expect(await f.guestGit("write-tree")).toBe(index);
      expect(await refresh()).toMatchObject({ status: "current" });
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(liveBase);
      expect(await f.guestGit("show", ":live-base.txt")).toBe("new live target contents");
      expect(
        await f.guestGit("diff", "--cached", "--name-only", "refs/openclaw/review-base"),
      ).not.toContain("live-base.txt");
      expect(f.writes).toEqual([]);
    },
  );

  it.each(["none", "inventory response", "pre-upgrade index lock"])(
    "stages a deletion introduced by an earlier refresh (interruption=%s)",
    async (interrupted) => {
      const f = await fixture();
      await f.invoke();
      const upstreamGit = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
      const refresh = () => f.invoke({ action: "refresh_base", pullRequestUrl: undefined });
      await upstreamGit("checkout", f.pr.base.ref);
      await fs.writeFile(path.join(f.upstream, "obsolete.txt"), "source introduced by refresh\n");
      await upstreamGit("add", "obsolete.txt");
      await upstreamGit("commit", "-m", "Introduce upstream source");
      await refresh();
      expect(await f.guestGit("show", ":obsolete.txt")).toBe("source introduced by refresh");
      await upstreamGit("rm", "obsolete.txt");
      await upstreamGit("commit", "-m", "Remove upstream source");
      if (interrupted === "pre-upgrade index lock") {
        const lock = path.join(await f.guestGit("rev-parse", "--absolute-git-dir"), "index.lock");
        await fs.writeFile(lock, "");
        try {
          await expect(refresh()).rejects.toThrow("index.lock");
        } finally {
          await fs.rm(lock);
        }
        await withLocalWorkspaceStore(
          { worktreeId: f.readSession().worktree!.id },
          async (store) => {
            const row = store.get();
            if (!row) {
              throw new Error("Missing legacy source-admission fixture");
            }
            const paths = parseLocalWorkspaceSourcePaths(row.source_paths_json);
            const legacy = paths.filter((name) => name !== "obsolete.txt");
            if (legacy.length !== paths.length) {
              await store.update(row, { source_paths_json: JSON.stringify(legacy) });
            }
            expect(JSON.parse(store.get()!.source_paths_json)).not.toContain("obsolete.txt");
          },
        );
        expect(await f.guestGit("show", ":obsolete.txt")).toBe("source introduced by refresh");
        await closeOpenClawAgentDatabasesAsync();
        const note = path.join(f.projection, "index-only-upgrade.txt");
        await fs.writeFile(note, "preserve staged upgrade work\n");
        await f.guestGit("add", "index-only-upgrade.txt");
        await fs.unlink(note);
        const staged = await f.guestGit("write-tree");
        await expect(refresh()).rejects.toThrow("Commit the staged changes");
        expect(await f.guestGit("write-tree")).toBe(staged);
        expect(await f.guestGit("show", ":index-only-upgrade.txt")).toBe(
          "preserve staged upgrade work",
        );
        await fs.writeFile(note, "preserve staged upgrade work\n");
        await f.guestGit("rm", "--cached", "--quiet", "index-only-upgrade.txt");
      } else if (interrupted === "inventory response") {
        const backend = f.sandbox.backend!;
        const run = backend.runShellCommand.bind(backend);
        let lost = false;
        const interruption = vi
          .spyOn(backend, "runShellCommand")
          .mockImplementation(async (command) => {
            const result = await run(command);
            if (!lost && command.script.includes("git update-ref -d refs/openclaw/review-base")) {
              expect(result.code).toBe(0);
              lost = true;
              throw new Error("lost deletion inventory response");
            }
            return result;
          });
        try {
          await expect(refresh()).rejects.toThrow("lost deletion inventory response");
        } finally {
          interruption.mockRestore();
        }
        expect(lost).toBe(true);
        await fs.writeFile(
          path.join(f.upstream, "later-source.txt"),
          "upstream advanced after interruption\n",
        );
        await upstreamGit("add", "later-source.txt");
        await upstreamGit("commit", "-m", "Advance after interrupted deletion");
      }
      const base = await upstreamGit("rev-parse", "HEAD");
      await refresh();
      expect(await f.guestGit("ls-files", "--", "obsolete.txt")).toBe("");
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(base);
      await expect(fs.stat(path.join(f.projection, "obsolete.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const index = await f.guestGit("write-tree");
      expect(await refresh()).toMatchObject({ status: "current" });
      expect(await f.guestGit("write-tree")).toBe(index);
      expect(f.writes).toEqual([]);
    },
  );

  it("refuses an unrelated bot-authored PR when the linked account has no commit credit", async () => {
    const f = await fixture({ priorPublication: true });
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    overrideCommands((argv) => {
      if (!argv.includes("graphql")) {
        return undefined;
      }
      return commandResult(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: f.headCommit,
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "unrelated-commit",
                        authors: {
                          nodes: [{ user: { databaseId: 42 } }],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                        committer: { user: { databaseId: 42 } },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
      );
    });
    await expect(f.invoke()).rejects.toThrow(
      "no linked account was verified as a contributor to this publisher's PR, and no linked account has write access to its branch. Continue in the original publication conversation or ask a full-write maintainer to assist.",
    );
    expect(f.readSession().worktree?.githubPullRequest).toBeUndefined();
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });
  it.each(["private base", "private head", "other PR", "publisher", "author"])(
    "preserves unlinked guest work when the recorded public continuation changes %s",
    async (change) => {
      const { f } = await ownBotPublishedPr(false, change === "private head");
      const head = await f.git("rev-parse", "HEAD");
      await fs.writeFile(path.join(f.projection, "artifact.txt"), "saved guest work\n");
      const transport = mocks.runCommand.getMockImplementation()!;
      mocks.runCommand.mockImplementation(async (argv, options) =>
        argv.at(-1)?.endsWith("/permission")
          ? commandResult(JSON.stringify({ permission: "admin", user: { id: 42 } }))
          : await transport(argv, options),
      );
      if (change === "private base") {
        f.pr.base.repo.private = true;
      } else if (change === "private head") {
        f.pr.head.repo.private = true;
      } else if (change === "other PR") {
        f.pr.number += 1;
        f.pr.html_url = f.pr.html_url.replace(/\d+$/, String(f.pr.number));
      } else if (change === "publisher") {
        mocks.prepareIdentity.mockResolvedValue({
          source: "system-configured",
          profileId: "ghp_22222222222222222222222222222222",
          account: { accountId: 42, login: "roboclaw-bot" },
          env: {},
        });
      } else {
        f.pr.user = { id: 999, login: "other-author" };
      }
      await expect(f.invoke()).rejects.toThrow(
        change === "publisher" ? "publisher changed" : /could not be verified|not authored/,
      );
      expect(f.readSession().worktree?.githubPullRequest).toBeUndefined();
      expect(await f.git("rev-parse", "HEAD")).toBe(head);
      expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe(
        "saved guest work\n",
      );
      expect(f.writes).toEqual([]);
    },
  );
  it.each([false, true])(
    "preserves its own bot-published PR through base refresh and restart (legacy=%s)",
    async (legacy) => {
      const { f, published, upstreamGit } = await ownBotPublishedPr(false);
      await fs.writeFile(path.join(f.upstream, "base-later.txt"), "newer base\n");
      await upstreamGit("add", "base-later.txt");
      await upstreamGit("commit", "-m", "Newer base");
      f.pr.base.sha = await upstreamGit("rev-parse", "HEAD");
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: published.headCommit,
        headChanged: false,
      });
      expect(f.readSession().worktree?.githubPullRequest).toMatchObject({
        url: published.url,
        origin: "session-publication",
        preparedHeadCommit: published.headCommit,
      });
      if (legacy) {
        const entry = f.readSession();
        const binding = { ...entry.worktree!.githubPullRequest! };
        delete binding.origin;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: f.session.sessionKey },
          { worktree: { ...entry.worktree!, githubPullRequest: binding } },
        );
      }
      await closeOpenClawAgentDatabasesAsync();
      f.pr.base.ref = "new-destination";
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: published.headCommit,
      });
      expect(f.readSession().worktree?.githubPullRequest).toMatchObject({
        base: { branch: "new-destination" },
        preparedHeadCommit: published.headCommit,
      });
      expect(f.readSession().worktree?.githubPullRequest?.origin).toBe(
        legacy ? undefined : "session-publication",
      );
      expect(f.writes).toEqual([]);
    },
  );
  async function advancedOwnBotPublishedPr(linked: boolean) {
    const own = await ownBotPublishedPr(linked);
    const { f, published, upstreamGit } = own;
    await upstreamGit("checkout", published.branch);
    await fs.writeFile(path.join(f.upstream, "maintainer.txt"), "maintainer follow-up\n");
    await upstreamGit("add", "maintainer.txt");
    await upstreamGit("commit", "-m", "Maintainer follow-up");
    const advanced = await upstreamGit("rev-parse", "HEAD");
    await upstreamGit("checkout", "main");
    f.pr.head.sha = f.branch.commit.sha = advanced;
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "unpublished fix\n");
    return { ...own, advanced };
  }
  function servePublishedRemote({
    f,
    published,
    upstreamGit,
  }: Awaited<ReturnType<typeof advancedOwnBotPublishedPr>>) {
    const pushes: string[] = [];
    const transport = mocks.runCommand.getMockImplementation()!;
    const json = (value: unknown) => commandResult(JSON.stringify(value));
    mocks.runCommand.mockImplementation(async (argv: string[], options) => {
      const endpoint = argv[0] === "gh" ? argv.find((arg) => arg.startsWith("repos/")) : undefined;
      if (argv.includes("push")) {
        const [commit, ref] = argv.at(-1)!.split(":");
        expect(ref).toBe(`refs/heads/${published.branch}`);
        expect(argv).toContain(`--force-with-lease=${ref}:${f.pr.head.sha}`);
        await f.git("push", f.upstream, `${commit}:${ref}`);
        pushes.push(commit!);
        f.pr.head.sha = f.branch.commit.sha = commit!;
        return commandResult();
      }
      if (argv.includes("ls-remote")) {
        return commandResult(`${f.pr.head.sha}\trefs/heads/${published.branch}\n`);
      }
      if (endpoint?.includes("/git/ref/")) {
        const ref = `refs/${endpoint.split("/git/ref/")[1]}`;
        return json({ ref, sha: await upstreamGit("rev-parse", ref) });
      }
      if (endpoint?.includes("/git/commits/")) {
        const sha = endpoint.split("/").at(-1)!;
        const parents = await upstreamGit("show", "-s", "--format=%P", sha);
        return json({
          sha,
          tree: { sha: await upstreamGit("rev-parse", `${sha}^{tree}`) },
          parents: parents.split(" ").map((parent) => ({ sha: parent })),
          message: await upstreamGit("show", "-s", "--format=%B", sha),
        });
      }
      if (endpoint?.endsWith(`/pulls/${f.pr.number}`) && argv.includes("--jq")) {
        return json({
          url: f.pr.html_url,
          userId: f.pr.user.id,
          state: f.pr.state,
          body: "",
          headSha: f.pr.head.sha,
          headRef: f.pr.head.ref,
          baseRef: f.pr.base.ref,
          headRepository: f.pr.head.repo.full_name,
          headRepositoryId: f.pr.head.repo.id,
          baseRepository: f.pr.base.repo.full_name,
          baseRepositoryId: f.pr.base.repo.id,
        });
      }
      return await transport(argv, options);
    });
    return pushes;
  }
  it.each([true, false])(
    "merges another writer's commits into this session's own bot-published PR (linked=%s)",
    async (linked) => {
      const own = await advancedOwnBotPublishedPr(linked);
      const { f, published, upstreamGit, advanced } = own;

      expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: advanced });
      expect(f.readSession().worktree?.githubPullRequest?.origin).toBe("session-publication");
      expect(await fs.readFile(path.join(f.projection, "maintainer.txt"), "utf8")).toBe(
        "maintainer follow-up\n",
      );
      expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe(
        "unpublished fix\n",
      );
      expect(await f.git("merge-base", "--is-ancestor", advanced, "HEAD")).toBe("");
      expect(f.writes).toEqual([]);

      const pushes = servePublishedRemote(own);
      const continued = await f.coordinator.requestForSessionV2(f.request("continue-pr", f.guest));
      expect(continued).toMatchObject({ status: "published", url: published.url });
      expect(pushes).toHaveLength(1);
      expect(await upstreamGit("merge-base", "--is-ancestor", advanced, pushes[0]!)).toBe("");
      expect(await upstreamGit("show", `${pushes[0]}:artifact.txt`)).toBe("unpublished fix");

      await fs.writeFile(path.join(f.projection, "saved.txt"), "saved guest work\n");
      await f.guestGit("add", "saved.txt");
      await fs.writeFile(path.join(f.projection, "saved.txt"), "later saved guest work\n");
      await upstreamGit("checkout", "main");
      await fs.writeFile(path.join(f.upstream, "artifact.txt"), "upstream change\n");
      await fs.writeFile(path.join(f.upstream, "base-only.txt"), "upstream only\n");
      await upstreamGit("add", "artifact.txt", "base-only.txt");
      await upstreamGit("commit", "-m", "Advance the target with a conflict");
      const baseCommit = (f.pr.base.sha = await upstreamGit("rev-parse", "HEAD"));
      f.pr.base.ref = "release/next";
      await upstreamGit("branch", f.pr.base.ref, baseCommit);
      const refresh = (args: Record<string, unknown> = {}) =>
        f.invoke({ action: "refresh_base", pullRequestUrl: undefined, ...args });
      await expect(refresh()).rejects.toThrow("Commit the staged changes");
      expect(await f.guestGit("show", ":saved.txt")).toBe("saved guest work");
      await f.guestGit("commit", "-m", "Preserve the staged guest version");
      const guestHead = await f.guestGit("rev-parse", "HEAD");
      const { interruption, wasInterrupted } = interruptCanonicalWorkspaceAcceptance(
        "interrupted bound base refresh",
      );
      try {
        await expect(refresh()).rejects.toThrow("indeterminate and requires recovery");
      } finally {
        interruption.mockRestore();
      }
      expect(wasInterrupted()).toBe(true);
      expect(await refresh()).toMatchObject({
        status: "conflicts",
        baseCommit,
        conflictPaths: ["artifact.txt"],
      });
      await upstreamGit("checkout", f.pr.base.ref);
      await fs.writeFile(path.join(f.upstream, "later-target.txt"), "advanced during conflict\n");
      await upstreamGit("add", "later-target.txt");
      await upstreamGit("commit", "-m", "Advance target while resolution is pending");
      const laterBase = await upstreamGit("rev-parse", "HEAD");
      expect(await refresh()).toMatchObject({ status: "conflicts", baseCommit });
      await expect(f.invoke()).rejects.toThrow("Finish refresh_base");
      await expect(
        refresh({ conflictsResolved: true, baseCommit: "a".repeat(40) }),
      ).rejects.toThrow("changed");
      await expect(
        f.coordinator.requestForSessionV2(f.request("unresolved-base", f.guest)),
      ).resolves.toMatchObject({
        status: "failed",
        nextAction: expect.stringContaining("refresh_base"),
      });
      await fs.writeFile(
        path.join(f.projection, "artifact.txt"),
        "upstream change\nunpublished fix\n",
      );
      expect(await refresh({ conflictsResolved: true, baseCommit })).toMatchObject({
        status: "refreshed",
        review: { mode: "local", base: baseCommit },
      });
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(guestHead);
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(baseCommit);
      expect(await f.guestGit("diff", "--cached", "--name-only", baseCommit)).not.toContain(
        "base-only.txt",
      );
      expect(
        await f.coordinator.requestForSessionV2(f.request("resolved-base", f.guest)),
      ).toMatchObject({
        status: "published",
        url: published.url,
      });
      expect(pushes).toHaveLength(2);
      expect(await upstreamGit("merge-base", "--is-ancestor", pushes[0]!, pushes[1]!)).toBe("");
      expect(await upstreamGit("merge-base", "--is-ancestor", baseCommit, pushes[1]!)).toBe("");
      expect(await upstreamGit("show", `${pushes[1]}:saved.txt`)).toBe("later saved guest work");
      expect(await f.invoke()).toMatchObject({ review: { mode: "local", base: baseCommit } });
      expect(await f.invoke()).toMatchObject({ review: { mode: "local", base: baseCommit } });
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(baseCommit);
      expect(await refresh()).toMatchObject({ status: "refreshed", baseCommit: laterBase });
      expect(await fs.readFile(path.join(f.projection, "later-target.txt"), "utf8")).toBe(
        "advanced during conflict\n",
      );
    },
  );
  it.each(["requester revocation"])(
    "refuses %s before accepting its own bot PR's newer head",
    async () => {
      const { f } = await advancedOwnBotPublishedPr(false);
      const head = await f.git("rev-parse", "HEAD");
      await f.revoke();
      await expect(f.invoke()).rejects.toThrow("operator role changed");
      expect(f.readSession().worktree?.githubPullRequest).toBeUndefined();
      expect(await f.git("rev-parse", "HEAD")).toBe(head);
      await expect(fs.stat(path.join(f.projection, "maintainer.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(f.writes).toEqual([]);
    },
  );
  it("refuses a private repository before pushing to its own prepared bot PR", async () => {
    const own = await advancedOwnBotPublishedPr(false);
    const { f, published, upstreamGit, advanced } = own;
    expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: advanced });
    const pushes = servePublishedRemote(own);
    f.pr.base.repo.private = true;
    const publication = f.coordinator.requestForSessionV2(f.request("continue-pr", f.guest));
    await expect(publication).resolves.toMatchObject({
      status: "failed",
      code: "identity_changed",
    });
    expect(pushes).toEqual([]);
    expect(await upstreamGit("rev-parse", `refs/heads/${published.branch}`)).toBe(advanced);
  });
  it("preserves staged-only guest bytes and succeeds after the guest commits them", async () => {
    const f = await fixture();
    await f.invoke();
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "staged guest version\n");
    await f.guestGit("add", "artifact.txt");
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "base\n");
    const before = f.readSession().worktree?.githubPullRequest;
    const index = await f.guestGit("write-tree");
    await f.advanceHead({ "newer-pr.txt": "new remote work\n" });
    await expect(f.invoke()).rejects.toThrow("staged");
    expect(await f.guestGit("write-tree")).toBe(index);
    expect(await f.guestGit("show", ":artifact.txt")).toBe("staged guest version");
    expect(f.readSession().worktree?.githubPullRequest).toEqual(before);
    await f.guestGit("commit", "-m", "Preserve staged guest work");
    const guestHead = await f.guestGit("rev-parse", "HEAD");
    expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: f.pr.head.sha });
    expect(await f.guestGit("rev-parse", "HEAD")).toBe(guestHead);
    expect(await f.guestGit("show", "HEAD:artifact.txt")).toBe("staged guest version");
    expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe("base\n");
    expect(f.writes).toEqual([]);
  });
  it.each(["Stop"])("preserves the imported source after %s during refresh", async () => {
    const f = await fixture({ fork: true });
    await f.invoke();
    await f.advanceHead({ "newer-pr.txt": "new remote work\n" });
    const before = f.readSession().worktree?.githubPullRequest;
    const head = await f.git("rev-parse", "HEAD");
    const controller = new AbortController();
    const transport = mocks.runCommand.getMockImplementation()!;
    let revoked = false;
    mocks.runCommand.mockImplementation(async (...args) => {
      const result = await transport(...args);
      if (!revoked && args[0].includes("fetch")) {
        revoked = true;
        controller.abort(new Error("refresh stopped"));
      }
      return result;
    });
    await expect(f.invoke({}, f.sandbox, controller.signal)).rejects.toThrow();
    expect(revoked).toBe(true);
    expect(f.readSession().worktree?.githubPullRequest).toEqual(before);
    expect(await f.git("rev-parse", "HEAD")).toBe(head);
    await expect(fs.stat(path.join(f.projection, "newer-pr.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(f.writes).toEqual([]);
  });

  it("refreshes a clean imported head and leaves a repeated acknowledgement unchanged", async () => {
    const f = await fixture({ empty: true });
    await f.invoke();
    const guestHead = await f.guestGit("rev-parse", "HEAD");
    const newHead = await f.advanceHead({ "newer-pr.txt": "new remote work\n" });
    expect(await f.invoke()).toMatchObject({
      status: "prepared",
      headCommit: newHead,
      conflictPaths: [],
    });
    for (const directory of [f.cwd, f.projection]) {
      expect(await fs.readFile(path.join(directory, "newer-pr.txt"), "utf8")).toBe(
        "new remote work\n",
      );
    }
    await f.git("merge-base", "--is-ancestor", f.headCommit, "HEAD");
    await f.git("merge-base", "--is-ancestor", newHead, "HEAD");
    const hostHead = await f.git("rev-parse", "HEAD");
    const guestIndex = await f.guestGit("write-tree");
    expect(await f.invoke({ conflictsResolved: true, expectedHeadCommit: newHead })).toMatchObject({
      status: "prepared",
      headCommit: newHead,
      changedPaths: [],
    });
    expect(await f.git("rev-parse", "HEAD")).toBe(hostHead);
    expect(await f.guestGit("write-tree")).toBe(guestIndex);
    expect(await f.guestGit("rev-parse", "HEAD")).toBe(guestHead);
    expect(f.writes).toEqual([]);
  });

  it("completes a conflicting newer head over an uncommitted edit to a PR file", async () => {
    const f = await fixture();
    await f.invoke();
    await fs.writeFile(path.join(f.projection, "pr.txt"), "uncommitted guest edit\n");
    const newHead = await f.advanceHead({ "pr.txt": "remote PR update\n" });
    expect(await f.invoke()).toMatchObject({
      status: "conflicts",
      headCommit: newHead,
      conflictPaths: ["pr.txt"],
    });
    await fs.writeFile(path.join(f.projection, "pr.txt"), "resolved by the guest\n");
    expect(await f.invoke({ conflictsResolved: true, expectedHeadCommit: newHead })).toMatchObject({
      status: "prepared",
      headCommit: newHead,
    });
    expect(await f.guestGit("show", ":pr.txt")).toBe("resolved by the guest");
    await f.git("merge-base", "--is-ancestor", newHead, "HEAD");
    expect(f.writes).toEqual([]);
  });

  it("restages the workspace when a retry follows a failed review-base install", async () => {
    const f = await fixture();
    const paths = [
      "pr.txt",
      "literal[1].txt",
      "space file.txt",
      ...(process.platform === "win32"
        ? []
        : ["tab\tfile.txt", "line\nfile.txt", "colon:file.txt"]),
    ];
    await f.advanceHead(Object.fromEntries(paths.map((name) => [name, "original PR contents\n"])));
    await f.invoke();
    const runtime = await bindFixtureRuntime(f);
    using _ = runtime.projection;
    const acceptedHead = await f.advanceHead(
      Object.fromEntries(paths.map((name) => [name, "advanced PR\n"])),
    );
    const backend = f.sandbox.backend!;
    const run = backend.runShellCommand.bind(backend);
    let failed = false;
    vi.spyOn(backend, "runShellCommand").mockImplementation(async (params) => {
      if (!failed && params.script.includes("index-pack")) {
        failed = true;
        return {
          code: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("fatal: synthetic read-only index\n"),
        };
      }
      return await run(params);
    });
    await expect(f.invoke()).rejects.toThrow("fatal: synthetic read-only index");
    expect(failed).toBe(true);
    expect(await f.guestGit("status", "--porcelain", "pr.txt")).toBe("AM pr.txt");
    await fs.writeFile(path.join(f.projection, "pr.txt"), "staged by the guest\n");
    await f.guestGit("add", "pr.txt");
    await fs.writeFile(path.join(f.projection, "pr.txt"), "advanced PR\n");
    await expect(f.invoke()).rejects.toThrow("Commit the staged changes");
    expect(await f.guestGit("show", ":pr.txt")).toBe("staged by the guest");
    await f.guestGit("add", "pr.txt");
    expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: acceptedHead });
    expect(runtime.isPaused()).toBe(false);
    for (const name of paths) {
      expect(await f.guestGit("show", `:${name}`)).toBe("advanced PR");
    }
  });

  it("refuses unrelated remote history without pinning it as a pending refresh", async () => {
    const f = await fixture();
    await f.invoke();
    const before = f.readSession().worktree?.githubPullRequest;
    await f.local!.git("-C", f.upstream, "checkout", "--orphan", "replacement");
    await f.local!.git("-C", f.upstream, "commit", "-m", "Replace remote history");
    f.pr.head.sha = await f.local!.git("-C", f.upstream, "rev-parse", "HEAD");
    f.branch.commit.sha = f.pr.head.sha;
    await f.local!.git("-C", f.upstream, "update-ref", "refs/heads/topic/existing", f.pr.head.sha);
    await expect(f.invoke()).rejects.toThrow("could not be integrated");
    expect(f.readSession().worktree?.githubPullRequest).toEqual(before);
    expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
    await f.local!.git("-C", f.upstream, "update-ref", "refs/heads/topic/existing", f.headCommit);
    const next = await f.advanceHead({ "newer-pr.txt": "restored original history\n" });
    expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: next });
    await f.git("merge-base", "--is-ancestor", f.headCommit, "HEAD");
    expect(f.writes).toEqual([]);
  });
});
