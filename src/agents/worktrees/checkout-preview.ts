import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "../../infra/path-guards.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createCrustaceanSlug } from "../session-slug.js";
import { resolveWorktreeBase } from "./base-ref.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { prepareWorktreePromptFiles } from "./checkout-inputs.js";
import { parseGitTreePaths } from "./git-path-inventory.js";
import { commandError, runGit, runGitBuffered, worktreePathExists } from "./git.js";
import { retainWorktreePreview } from "./orphan-paths.js";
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
  const { commit, recordRef } = params.commit
    ? { commit: params.commit, recordRef: undefined }
    : await resolveWorktreeBase(
        repository.repoRoot,
        undefined,
        params.signal,
        params.assertCurrent,
      );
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
  await using cleanup = new AsyncDisposableStack();
  cleanup.use(retainWorktreePreview(directory));
  await fs.mkdir(directory, { mode: 0o700 });
  cleanup.defer(() => fs.rm(directory, { recursive: true, force: true }));
  const options = {
    signal: params.signal,
    beforeRun: params.assertCurrent,
    env: {
      GIT_DIR: repository.commonDir,
      GIT_INDEX_FILE: path.join(directory, `.preview-${id}.index`),
      GIT_WORK_TREE: directory,
      GIT_NO_LAZY_FETCH: "1",
    },
  };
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
  const readers = new Set<Promise<void>>();
  cleanup.defer(async () => {
    await Promise.all(readers);
  });
  const files = cleanup.move();
  return {
    id,
    directory,
    name,
    defaultRef: repository.originUrl ? recordRef : undefined,
    localOnly: !repository.originUrl,
    get disposed() {
      return files.disposed;
    },
    [Symbol.asyncDispose]: () => files.disposeAsync(),
    retainRead(): Disposable {
      const read = createDeferredCore();
      readers.add(read.promise);
      return {
        [Symbol.dispose]() {
          readers.delete(read.promise);
          read.resolve();
        },
      };
    },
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
