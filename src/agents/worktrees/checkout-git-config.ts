import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import {
  gitNullConfigPath,
  quoteGitConfig,
  requireGitCommandOutput,
} from "../../infra/git-exec.js";
import { hasNodeErrorCode } from "../../infra/path-guards.js";
import { mergeProcessEnv } from "../../infra/process-env.js";
import {
  commandError,
  gitEnvironment,
  requireGit,
  requireGitPath,
  runGit,
  runGitBytes,
  runGitBuffered,
} from "./git.js";

export type WorktreeGitPolicy = {
  sourceOnly: boolean;
  run: typeof runGit;
  require: typeof requireGit;
  worker: { text: typeof runGitBytes; buffered: typeof runGitBuffered };
  withContentEnvironment: <T>(run: (env: NodeJS.ProcessEnv) => Promise<T>) => Promise<T>;
};
const native: WorktreeGitPolicy = {
  sourceOnly: false,
  run: runGit,
  require: requireGit,
  worker: { text: runGitBytes, buffered: runGitBuffered },
  withContentEnvironment: async (run) => await run(gitEnvironment()),
};
type GitConfigOptions = Pick<
  NonNullable<Parameters<typeof runGit>[2]>,
  "baseEnv" | "env" | "signal" | "beforeRun" | "stateOwnerPath" | "idleIoPriority"
>;
type Guard = Omit<GitConfigOptions, "baseEnv">;
const sharedDirectories = ["objects", "refs", "logs", "worktrees", "reftable"] as const;
const sharedFiles = ["packed-refs", "shallow", "info/exclude"] as const;

function gitCommandIndex(args: readonly string[]): number {
  let i = 0;
  while (args[i]?.startsWith("-")) {
    i += args[i] === "-c" || args[i] === "-C" ? 2 : 1;
  }
  return i;
}

function usesCanonicalMetadata(args: readonly string[]): boolean {
  const i = gitCommandIndex(args);
  return (
    ["rev-parse", "show-ref", "update-ref", "branch", "fetch", "worktree"].includes(
      args[i] ?? "",
    ) &&
    !(
      args[i] === "worktree" &&
      args[i + 1] === "remove" &&
      !args.includes("--force") &&
      !args.includes("-f")
    )
  );
}

function withoutSubmoduleInspection(args: string[]): string[] {
  const command = gitCommandIndex(args);
  if (["status", "diff", "diff-files", "diff-index"].includes(args[command] ?? "")) {
    const separator = args.indexOf("--", command + 1);
    const end = separator === -1 ? args.length : separator;
    return [
      ...args.slice(0, command + 1),
      "--ignore-submodules=dirty",
      ...args.slice(command + 1, end).filter((arg) => !/^--ignore-submodules(?:=|$)/u.test(arg)),
      ...args.slice(end),
    ];
  }
  if (args[command] === "update-index" && args.includes("--refresh")) {
    return [...args.slice(0, command + 1), "--ignore-submodules", ...args.slice(command + 1)];
  }
  return args;
}

export async function worktreeHasGitlinks(
  git: Pick<WorktreeGitPolicy, "require">,
  cwd: string,
  options: Parameters<typeof runGit>[2] = {},
  tree?: string,
): Promise<boolean> {
  const entries = await git.require(
    cwd,
    tree ? ["ls-tree", "-r", "-z", tree] : ["ls-files", "--stage", "-z"],
    { ...options, input: undefined, terminateOnOutputLimit: true },
  );
  return entries.split("\0").some((entry) => entry.startsWith("160000 "));
}

/**
 * Git reads repository config from GIT_COMMON_DIR, and config.worktree only when
 * that config enables extensions.worktreeConfig (Git config.c). Keep the actual
 * Git dir/index/HEAD and shared object/ref storage; substitute only trusted config
 * for this operation. No repository or operator config is changed or locked.
 */
export async function withWorktreeGitConfig<T>(
  cwd: string,
  sourceOnly: boolean,
  guard: Guard,
  run: (git: WorktreeGitPolicy) => Promise<T>,
): Promise<T> {
  if (!sourceOnly) {
    return await run(native);
  }
  const check = () => {
    guard.signal?.throwIfAborted();
    guard.beforeRun?.();
  };
  check();
  const configOptions: Parameters<typeof runGit>[2] = { ...guard, operation: "worktree.config" };
  const common = path.resolve(
    cwd,
    await requireGitPath(cwd, ["rev-parse", "--git-common-dir"], configOptions),
  );
  const format = await requireGit(cwd, ["rev-parse", "--show-object-format"], configOptions);
  if (format !== "sha1" && format !== "sha256") {
    throw new Error("Unsupported Git object format");
  }
  const storage = await runGit(
    cwd,
    ["config", "--local", "--get", "extensions.refStorage"],
    configOptions,
  );
  if (storage.code !== 0 && storage.code !== 1) {
    throw commandError("git config refStorage", storage);
  }
  const refStorage = storage.code === 1 ? "files" : storage.stdout.trim();
  if (refStorage !== "files" && refStorage !== "reftable") {
    throw new Error("Unsupported Git ref storage");
  }
  const settings = await runGit(
    cwd,
    [
      "config",
      "--includes",
      "--null",
      "--get-regexp",
      "^core\\.(symlinks|ignorecase|precomposeunicode|excludesfile|autocrlf|eol|sparsecheckout|sparsecheckoutcone)$",
    ],
    configOptions,
  );
  if (settings.code !== 0 && settings.code !== 1) {
    throw commandError("git config layout", settings);
  }
  const layout = new Map<string, string>([["core.symlinks", String(process.platform !== "win32")]]);
  for (const field of settings.stdout.split("\0").filter(Boolean)) {
    const separator = field.indexOf("\n");
    layout.set(
      separator < 0 ? field : field.slice(0, separator),
      separator < 0 ? "true" : field.slice(separator + 1),
    );
  }
  check();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-git-config-"));
  let active = true;
  const pending = new Set<Promise<unknown>>();
  const assertActive = composeSessionSourceAssertion([guard.beforeRun], (assertSource) => {
    guard.signal?.throwIfAborted();
    assertSource();
    if (!active) {
      throw new Error("Git configuration scope closed");
    }
  });
  const prepareMetadata = async (target: string) => {
    for (const name of sharedDirectories) {
      assertActive();
      const source = path.join(common, name);
      if (process.platform === "win32" && !(await fs.stat(source).catch(() => undefined))) {
        continue;
      }
      await fs.symlink(
        source,
        path.join(target, name),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    await fs.mkdir(path.join(target, "info"));
    for (const name of sharedFiles) {
      assertActive();
      const source = path.join(common, name);
      const destination = path.join(target, name);
      if (process.platform === "win32") {
        await fs.copyFile(source, destination).catch((error: unknown) => {
          if (!hasNodeErrorCode(error, "ENOENT")) {
            throw error;
          }
        });
      } else {
        await fs.symlink(source, destination, "file");
      }
    }
  };
  try {
    await prepareMetadata(directory);
    // Serialize only the selected filesystem/ignore settings; never program drivers.
    // Windows cannot represent executable bits; POSIX content checks remain strict.
    await fs.writeFile(
      path.join(directory, "config"),
      `[core]\nrepositoryformatversion=${format === "sha256" || refStorage === "reftable" ? 1 : 0}\nbare=false\nfilemode=${process.platform !== "win32"}\n${[...layout].map(([key, value]) => `${key.slice("core.".length)}=${quoteGitConfig(value)}\n`).join("")}[gc]\nauto=0\n[maintenance]\nauto=false\n[extensions]\n${format === "sha256" ? "objectFormat=sha256\n" : ""}${refStorage === "reftable" ? "refStorage=reftable\n" : ""}`,
    );
    assertActive();
    const optionsFor = async <Options extends GitConfigOptions>(
      args: string[],
      options: Options,
    ) => {
      assertActive();
      const guarded = {
        ...options,
        idleIoPriority: options.idleIoPriority ?? guard.idleIoPriority,
        refMutationDirectory: common,
        stateOwnerPath: options.stateOwnerPath ?? guard.stateOwnerPath,
        beforeRun: composeSessionSourceAssertion([
          assertActive,
          options.beforeRun === guard.beforeRun ? undefined : options.beforeRun,
        ]),
      };
      if (usesCanonicalMetadata(args)) {
        return guarded;
      }
      let commandDirectory = directory;
      if (process.platform === "win32") {
        // File symlinks need privileges on Windows. Each process gets immutable
        // read metadata, never a file another broker request can truncate in place.
        commandDirectory = await fs.mkdtemp(path.join(directory, "command-"));
        await prepareMetadata(commandDirectory);
        await fs.copyFile(path.join(directory, "config"), path.join(commandDirectory, "config"));
      }
      const inherited = mergeProcessEnv([options.baseEnv ?? process.env, options.env]);
      const env = Object.fromEntries(
        Object.entries(inherited).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
      );
      // Only the operation owner may supply an index, optional-lock policy or commit identity.
      for (const [key, value] of Object.entries(options.env ?? {})) {
        if (
          value !== undefined &&
          /^(?:GIT_INDEX_FILE|GIT_OPTIONAL_LOCKS|GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE))$/u.test(
            key,
          )
        ) {
          env[key] = value;
        }
      }
      Object.assign(env, {
        GIT_COMMON_DIR: commandDirectory,
        GIT_CONFIG_GLOBAL: gitNullConfigPath(),
        GIT_CONFIG_SYSTEM: gitNullConfigPath(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
      });
      return { ...guarded, baseEnv: env, env };
    };
    const track = <R>(operation: () => Promise<R>): Promise<R> => {
      assertActive();
      const result = operation();
      pending.add(result);
      void result.then(
        () => pending.delete(result),
        () => pending.delete(result),
      );
      return result;
    };
    const assertStageableIndex = async (
      root: string,
      options: Parameters<typeof runGit>[2] = {},
    ) => {
      if (!options.env?.GIT_INDEX_FILE) {
        throw new Error("Source-only Git staging requires an operation-owned private index.");
      }
      if (await worktreeHasGitlinks({ require: scopedRequire }, root, options)) {
        throw new Error(
          "Source-only Git staging cannot preserve submodule worktrees. Stage and publish this repository inside its sandbox or from a trusted local checkout.",
        );
      }
    };
    const runContentCommand = <Result extends { code: number | null }>(
      root: string,
      args: string[],
      options: Parameters<typeof runGit>[2],
      execute: (args: string[]) => Promise<Result>,
    ): Promise<Result> =>
      track(async () => {
        const staging = args[gitCommandIndex(args)] === "add";
        if (staging) {
          await assertStageableIndex(root, options);
        }
        const result = await execute(withoutSubmoduleInspection(args));
        if (staging && result.code === 0) {
          await assertStageableIndex(root, options);
        }
        return result;
      });
    const scopedRun: typeof runGit = (root, args, options) =>
      runContentCommand(root, args, options, async (contentArgs) =>
        runGit(root, contentArgs, await optionsFor(args, { ...options })),
      );
    const scopedRequire: typeof requireGit = async (root, args, options = {}) => {
      const result = await scopedRun(root, args, options);
      return requireGitCommandOutput(`git ${args.join(" ")}`, result).trim();
    };
    return await run({
      sourceOnly: true,
      // Streaming pack writers need the same config boundary without buffering
      // the pack in memory. Keep its view alive until the entire stream settles.
      withContentEnvironment: (operation) =>
        track(async () => {
          const options = await optionsFor(["pack-objects"], { env: {} });
          return await operation(gitEnvironment(options.env));
        }),
      run: scopedRun,
      require: scopedRequire,
      worker: {
        text: (root, args, options = {}) =>
          runContentCommand(root, args, options, async (contentArgs) =>
            runGitBytes(root, contentArgs, await optionsFor(args, options)),
          ),
        buffered: (root, args, options) =>
          runContentCommand(root, args, options, async (contentArgs) =>
            runGitBuffered(root, contentArgs, await optionsFor(args, { ...options })),
          ),
      },
    });
  } finally {
    active = false;
    await Promise.allSettled(pending);
    await fs.rm(directory, { recursive: true, force: true });
  }
}
