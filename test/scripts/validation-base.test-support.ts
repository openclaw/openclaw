import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

/** Give a real CI command a synthetic comparison commit, without editing its working checkout. */
export function createValidationBase(directory: string, files: readonly string[]) {
  const env = createNestedGitEnv();
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: directory,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--quiet");
  for (const file of files) {
    const copy = path.join(directory, file);
    mkdirSync(path.dirname(copy), { recursive: true });
    copyFileSync(file, copy);
  }
  return {
    env: { ...env, GIT_DIR: path.join(directory, ".git"), GIT_WORK_TREE: process.cwd() },
    commit(file: string, contents: string) {
      writeFileSync(path.join(directory, file), contents);
      git("add", ".");
      git(
        "-c",
        "user.name=CI fixture",
        "-c",
        "user.email=ci@example.invalid",
        "commit",
        "-qm",
        "comparison base",
      );
      return git("rev-parse", "HEAD");
    },
  };
}
