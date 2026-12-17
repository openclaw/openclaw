import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { LruCache } from "../../infra/lru-cache.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { projectKeyFromOrigin } from "../project-memory-scope.js";
import { crustaceanSlugFromSeed } from "../session-slug.js";
import { withWorktreeBasePreparation } from "./base-ref.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { materializePromptFiles } from "./checkout-inputs.js";
import { resolveWorktreeCheckoutKey } from "./checkout-policy-key.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { parseGitTreePaths } from "./git-path-inventory.js";
import { commandError, runGit, runGitBuffered, worktreePathExists } from "./git.js";
import { retainWorktreePreview } from "./orphan-paths.js";
import type { ResolvedRepository } from "./repository-paths.js";
import { prepareWorktreeDestination, readWorktreeGitInventory } from "./service-preparation.js";

type PreviewFiles = { file: string; content: Buffer; mode: number }[];

export type CheckoutPreviewInputs = {
  repository: ResolvedRepository;
  commit: string;
  id: string;
  name: string;
  worktreePath: string;
  contentKey: string;
};

type PreviewContent = {
  files: PreviewFiles;
  index: Buffer;
  plainBlobs: boolean;
  listing?: {
    relative: string;
    entries: { name: string; isDirectory: boolean; mode: string; oid: string }[];
  };
};

const contents = new LruCache<PreviewContent>(64, {
  maxBytes: 32 * 1024 ** 2,
  sizeOf: (input) =>
    input.files.reduce((sum, file) => sum + file.content.byteLength, input.index.byteLength),
});

async function captureInputs(directory: string, paths: string[], index: string) {
  if (paths.length > 128 || (await fs.stat(index)).size > 8 * 1024 ** 2) {
    return undefined;
  }
  const files = await Promise.all(
    paths.map(async (relative) => {
      const file = path.join(directory, relative);
      return { file: relative, mode: (await fs.stat(file)).mode, content: await fs.readFile(file) };
    }),
  );
  return { files, index: await fs.readFile(index) };
}

export async function prepareCheckoutPreview(params: {
  cached?: CheckoutPreviewInputs;
  repository: ResolvedRepository;
  commit?: string;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  suggestedName?: string;
  sessionId?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}) {
  const { repository, cached } = params;
  if (
    (await isSandboxWritableWorktreeSource(repository, params.cfg, params.env)) ||
    (await worktreePathExists(path.join(repository.sourceRoot, ".worktreeinclude"))) ||
    (await worktreePathExists(path.join(repository.sourceRoot, ".openclaw", "worktree-setup.sh")))
  ) {
    return undefined;
  }
  const commit =
    cached?.commit ??
    params.commit ??
    (
      await withWorktreeBasePreparation(repository, (prepare) =>
        prepare({ signal: params.signal, assertCurrent: params.assertCurrent }),
      )
    ).commit;
  const id =
    cached?.id ??
    (params.sessionId
      ? createHash("sha256").update(params.sessionId).digest("hex").slice(0, 8) +
        randomUUID().slice(8)
      : randomUUID());
  const { name, worktreePath: directory } =
    cached ??
    (await prepareWorktreeDestination({
      env: params.env,
      configuredRoot: params.cfg.worktreeRoot,
      repository,
      gitInventory: await readWorktreeGitInventory(repository.repoRoot),
      suggestedName:
        params.suggestedName ?? crustaceanSlugFromSeed(Number.parseInt(id.slice(0, 8), 16)),
      worktreeId: id,
    }));
  params.assertCurrent?.();
  await fs.mkdir(path.dirname(directory), { recursive: true });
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
  const reused = cached && contents.get(cached.contentKey);
  const selected =
    reused && cached
      ? { content: reused, key: cached.contentKey, restore: true }
      : await withWorktreeGitConfig(directory, false, options, async (git) => {
          const checkout = {
            ...repository,
            destination: directory,
            commit,
            git,
            gitOptions: options,
            checkoutOptions: options,
          };
          const policy = await resolveWorktreeCheckoutKey(checkout, "prompt");
          if (!policy) {
            return undefined;
          }
          const key = JSON.stringify([
            repository.commonDir,
            repository.sourceRoot,
            repository.fingerprint,
            policy,
          ]);
          const previous = contents.get(key);
          if (previous) {
            return { content: previous, key, restore: true };
          }
          const paths = await materializePromptFiles(checkout);
          if (!paths) {
            return undefined;
          }
          const captured = await captureInputs(directory, paths, options.env.GIT_INDEX_FILE);
          if (!captured) {
            return { content: undefined, key, restore: false };
          }
          const [autocrlf, attributes] = await Promise.all([
            runGit(directory, ["config", "--get", "core.autocrlf"], options),
            runGit(
              directory,
              ["ls-files", "-z", "--", ":(top,icase,glob)**/.gitattributes"],
              options,
            ),
          ]);
          const content: PreviewContent = {
            ...captured,
            plainBlobs:
              autocrlf.termination === "exit" &&
              (autocrlf.code === 1 ||
                (autocrlf.code === 0 && autocrlf.stdout.trim() === "false")) &&
              attributes.code === 0 &&
              attributes.termination === "exit" &&
              !attributes.stdout,
          };
          contents.set(key, content);
          return { content, key, restore: false };
        });
  if (!selected) {
    return undefined;
  }
  const { content, key, restore } = selected;
  if (restore && content) {
    params.assertCurrent?.();
    await Promise.all(
      content.files.map(async ({ file, content: bytes, mode }) => {
        const target = path.join(directory, file);
        if (path.dirname(target) !== directory) {
          await fs.mkdir(path.dirname(target), { recursive: true });
        }
        await fs.writeFile(target, bytes, { mode, flag: "wx" });
      }),
    );
  }
  const inputs = content
    ? { repository, commit, id, name, worktreePath: directory, contentKey: key }
    : undefined;
  let restoreIndex: Promise<void> | undefined;
  let listing = content?.listing;
  async function list(relative: string, forRead = false) {
    if (listing?.relative === relative) {
      return listing.entries;
    }
    const result = await runGitBuffered(
      directory,
      ["ls-tree", "-z", `${commit}:${relative}`],
      options,
    );
    if (result.code !== 0 || result.termination !== "exit") {
      if (relative && result.termination === "exit") {
        const paths = new Set([relative]);
        for (let p = path.posix.dirname(relative); p !== "."; p = path.posix.dirname(p)) {
          paths.add(p);
        }
        const parent = await runGitBuffered(
          directory,
          ["--literal-pathspecs", "ls-tree", "-z", commit, "--", ...paths],
          options,
        );
        if (parent.code === 0 && parent.termination === "exit") {
          const blocker = parseGitTreePaths(parent.stdout).find(
            (entry) => entry.mode !== "040000" && paths.has(entry.path.toString("utf8")),
          );
          if (blocker?.mode === "120000") {
            return undefined;
          }
          if (forRead && !blocker) {
            return [];
          }
        }
      }
      throw commandError("git ls-tree", result);
    }
    const entries = parseGitTreePaths(result.stdout).map((entry) => ({
      name: entry.path.toString("utf8"),
      mode: entry.mode,
      oid: entry.oid,
      isDirectory: entry.mode === "040000",
    }));
    listing = { relative, entries };
    if (content && result.stdout.byteLength <= 256 * 1024) {
      content.listing = listing;
    }
    return entries;
  }
  const preparing = new Map<string, Promise<boolean | Buffer>>();
  async function prepareRead(file: string) {
    if (!isPathInside(directory, file) || (await worktreePathExists(file))) {
      return true;
    }
    const relative = path.relative(directory, file).split(path.sep).join("/");
    if (relative === ".git" || relative.startsWith(".git/")) {
      return false;
    }
    const parent = path.posix.dirname(relative);
    const basename = path.posix.basename(relative);
    const entries = await list(parent === "." ? "" : parent, true);
    if (!entries) {
      return false;
    }
    const entry = entries.find((item) => item.name === basename);
    if (!entry) {
      return true;
    }
    if (!entry.mode.startsWith("100")) {
      return false;
    }
    if (content?.plainBlobs) {
      const source = await root(repository.sourceRoot)
        .then((repo) =>
          repo.read(relative, { maxBytes: 1024 ** 2, symlinks: "reject", hardlinks: "reject" }),
        )
        .catch(() => undefined);
      if (source) {
        const oid = createHash(entry.oid.length === 64 ? "sha256" : "sha1")
          .update(`blob ${source.buffer.length}\0`)
          .update(source.buffer)
          .digest("hex");
        if (oid === entry.oid) {
          params.assertCurrent?.();
          return source.buffer;
        }
      }
    }
    if (restore && content) {
      restoreIndex ??= fs.writeFile(options.env.GIT_INDEX_FILE, content.index, {
        flag: "wx",
        mode: 0o600,
      });
      await restoreIndex;
    }
    const result = await runGit(directory, ["checkout-index", "--quiet", "--", relative], options);
    return result.code === 0;
  }
  const readers = new Set<Promise<void>>();
  cleanup.defer(async () => {
    await Promise.all(readers);
  });
  const files = cleanup.move();
  return {
    inputs,
    id,
    directory,
    name,
    canonicalWorkspaceDir: repository.sourceRoot,
    projectKey: projectKeyFromOrigin(directory, repository.originUrl),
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
          if (readers.size === 0) {
            preparing.clear();
          }
          read.resolve();
        },
      };
    },
    async prepareRead(file: string, operation: "read" | "ls" = "read") {
      if (operation === "ls") {
        return (
          !isPathInside(directory, file) ||
          Boolean(await list(path.relative(directory, file).split(path.sep).join("/")))
        );
      }
      return getOrCreatePromise(preparing, file, () => prepareRead(file), {
        cacheRejections: false,
      });
    },
    async readBuffer(file: string) {
      const prepared = await preparing.get(file);
      return Buffer.isBuffer(prepared) ? prepared : undefined;
    },
    async readDirectory(file: string) {
      if (!isPathInside(directory, file)) {
        return undefined;
      }
      return list(path.relative(directory, file).split(path.sep).join("/"));
    },
  };
}

export type CheckoutPreview = NonNullable<Awaited<ReturnType<typeof prepareCheckoutPreview>>>;
