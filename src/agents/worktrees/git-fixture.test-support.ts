import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const gitIdentity = [
  "-c",
  "user.name=OpenClaw Test",
  "-c",
  "user.email=openclaw-test@example.invalid",
];
export async function git(cwd: string, ...args: string[]) {
  return (await exec("git", ["-C", cwd, ...args])).stdout.trim();
}

export async function initializeGitFixture(root: string, name: string, file: string, text: string) {
  const repo = path.join(root, name);
  await git(root, "init", "--template=", "-b", "main", repo);
  await git(repo, "config", "user.name", "OpenClaw Test");
  await git(repo, "config", "user.email", "openclaw-test@example.invalid");
  await git(repo, "config", "commit.gpgSign", "false");
  await fs.writeFile(path.join(repo, file), text);
  await git(repo, "add", file);
  await git(repo, "commit", "-m", "initial");
  return repo;
}

export async function createWorktreeBranchGitFixture(root: string) {
  const template = path.join(root, "git-template");
  const repo = path.join(root, "repo");
  await fs.mkdir(path.join(template, "hooks"), { recursive: true });
  await fs.mkdir(repo);
  await git(repo, "init", "-b", "main", `--template=${template}`);
  await git(repo, "config", "user.name", "OpenClaw Test");
  await git(repo, "config", "user.email", "openclaw-test@example.invalid");
  await fs.writeFile(path.join(repo, "README.md"), "base\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-m", "initial");

  async function createRemote(mainCommit?: string) {
    const remote = path.join(root, "remote.git");
    await git(root, "clone", "--bare", repo, remote);
    if (mainCommit) {
      await git(remote, "update-ref", "refs/heads/main", mainCommit);
    }
    await git(repo, "remote", "add", "origin", remote);
    return remote;
  }

  async function createChildCommit(tree = "HEAD^{tree}", message = "remote update") {
    return await git(repo, "commit-tree", tree, "-p", "HEAD", "-m", message);
  }

  return { repo, createRemote, createChildCommit };
}

export function isWorktreeAdd(argv: readonly string[]): boolean {
  if (argv[0] !== "git") {
    return false;
  }
  let command = 1;
  while (argv[command] === "-c" || argv[command] === "-C") {
    command += 2;
  }
  return argv[command] === "worktree" && argv[command + 1] === "add";
}

export function isWorktreeHydration(argv: readonly string[]): boolean {
  return argv[0] === "git" && argv.includes("read-tree") && argv.includes("-u");
}
