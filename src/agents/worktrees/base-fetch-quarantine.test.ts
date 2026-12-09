import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { resolveWorktreeBase } from "./base-ref.js";
import { git, gitIdentity } from "./git-fixture.test-support.js";

const lookupTempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("worktree default-base fetch quarantine", () => {
  let root: string;
  let repo: string;

  async function createRemote(mainCommit?: string) {
    const remote = path.join(root, "remote.git");
    await git(root, "clone", "--bare", repo, remote);
    if (mainCommit) {
      await git(remote, "update-ref", "refs/heads/main", mainCommit);
    }
    await git(repo, "remote", "add", "origin", remote);
    return remote;
  }

  beforeEach(async () => {
    root = lookupTempDirs.make("openclaw-worktree-branches-", await fs.realpath(os.tmpdir()));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "global.gitconfig"));
    const template = path.join(root, "git-template");
    repo = path.join(root, "repo");
    await fs.mkdir(path.join(template, "hooks"), { recursive: true });
    await fs.mkdir(repo);
    await git(repo, "init", "-b", "main", `--template=${template}`);
    await git(repo, "config", "user.name", "OpenClaw Test");
    await git(repo, "config", "user.email", "openclaw-test@example.invalid");
    await fs.writeFile(path.join(repo, "README.md"), "base\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-m", "initial");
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
    const exitedChild = spawnSync(process.execPath, ["-e", ""]);
    expect(exitedChild.status).toBe(0);
    const killed = path.join(objects, `tmp_objdir-openclaw-fetch-${exitedChild.pid}-abc123`);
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
});
