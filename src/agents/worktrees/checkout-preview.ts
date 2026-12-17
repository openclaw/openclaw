import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "../../infra/path-guards.js";
import { createCrustaceanSlug } from "../session-slug.js";
import { resolveWorktreeBase } from "./base-ref.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { prepareWorktreePromptFiles } from "./checkout-inputs.js";
import { parseGitTreePaths } from "./git-path-inventory.js";
import { commandError, runGit, runGitBuffered, worktreePathExists } from "./git.js";
import type { ResolvedRepository } from "./repository-paths.js";
import { prepareWorktreeDestination, readWorktreeGitInventory } from "./service-preparation.js";

export async function prepareCheckoutPreview(params: {
  repository: ResolvedRepository;
  commit?: string;
  configuredRoot?: string;
  suggestedName?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}) {
  const { repository } = params;
  if (
    (await worktreePathExists(path.join(repository.sourceRoot, ".worktreeinclude"))) ||
    (await worktreePathExists(path.join(repository.sourceRoot, ".openclaw", "worktree-setup.sh")))
  ) {
    return;
  }
  const commit =
    params.commit ??
    (await resolveWorktreeBase(repository.repoRoot, undefined, params.signal, params.assertCurrent))
      .commit;
  const id = randomUUID();
  const {
    root,
    name,
    worktreePath: directory,
  } = await prepareWorktreeDestination({
    env: process.env,
    configuredRoot: params.configuredRoot,
    repository,
    gitInventory: await readWorktreeGitInventory(repository.repoRoot),
    suggestedName: params.suggestedName ?? createCrustaceanSlug(),
    worktreeId: id,
  });
  params.assertCurrent?.();
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(directory, { mode: 0o700 });
  const index = path.join(root, `.preview-${id}.index`);
  const options = {
    signal: params.signal,
    beforeRun: params.assertCurrent,
    env: {
      GIT_DIR: repository.commonDir,
      GIT_INDEX_FILE: index,
      GIT_WORK_TREE: directory,
      GIT_NO_LAZY_FETCH: "1",
    },
  };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => fs.rm(directory, { recursive: true, force: true }));
  cleanup.defer(() => fs.rm(index, { force: true }));
  const prepared = await withWorktreeGitConfig(directory, false, options, (git) =>
    prepareWorktreePromptFiles({
      ...repository,
      destination: directory,
      commit,
      git,
      gitOptions: options,
      checkoutOptions: options,
    }),
  );
  if (!prepared) {
    return;
  }
  const files = cleanup.move();
  return {
    id,
    directory,
    name,
    [Symbol.asyncDispose]: () => files.disposeAsync(),
    async prepareRead(file: string) {
      if (!isPathInside(directory, file) || (await worktreePathExists(file))) {
        return true;
      }
      const relative = path.relative(directory, file).split(path.sep).join("/");
      if (relative === ".git" || relative.startsWith(".git/")) {
        return false;
      }
      const entry = await runGit(
        directory,
        ["--literal-pathspecs", "ls-tree", "-z", commit, "--", relative],
        options,
      );
      if (entry.code !== 0 || (entry.stdout && !entry.stdout.startsWith("100"))) {
        return false;
      }
      if (!entry.stdout) {
        return true;
      }
      const result = await runGit(
        directory,
        ["checkout-index", "--quiet", "--", relative],
        options,
      );
      return result.code === 0;
    },
    async readDirectory(file: string) {
      if (!isPathInside(directory, file)) {
        return;
      }
      const relative = path.relative(directory, file).split(path.sep).join("/");
      const result = await runGitBuffered(
        directory,
        ["ls-tree", "-z", `${commit}:${relative}`],
        options,
      );
      if (result.code !== 0 || result.termination !== "exit") {
        throw commandError("git ls-tree", result);
      }
      return parseGitTreePaths(result.stdout).map((entry) => ({
        name: entry.path.toString("utf8"),
        isDirectory: entry.mode === "040000",
      }));
    },
  };
}

export type CheckoutPreview = NonNullable<Awaited<ReturnType<typeof prepareCheckoutPreview>>>;
