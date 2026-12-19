import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeGitPathForFilesystem, type GitCommandOptions } from "../../infra/git-exec.js";
import { LruCache } from "../../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  withWorktreeGitConfig,
  worktreeHasGitlinks,
  type WorktreeGitPolicy,
} from "./checkout-git-config.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { requireGit, worktreePathExists } from "./git.js";
import {
  recordWorktreeTemplateProbeFailure,
  setWorktreePreparationTemplate,
} from "./preparation-timing.js";
import type { WorktreeTemplateRecord } from "./template-registry.js";

const unsupportedConfig =
  /^(?:filter(?=\.)|includeif(?=\.)|core\.(?:attributesfile|worktree|sparsecheckout|splitindex)$|index\.sparse$)/u;
const checkoutConfigKey =
  /^(?:core\.(?:autocrlf|bare|checkroundtripencoding|checkstat|eol|filemode|hidedotfiles|ignorecase|ignorestat|precomposeunicode|protecthfs|protectntfs|safecrlf|sparsecheckoutcone|symlinks|trustctime|usereplacerefs)|extensions\.worktreeconfig)$/u;

type CachedCheckoutPolicy = {
  watchedPaths: string[];
  statFingerprint: string;
  externalAttrPaths: string[];
  externalAttrFingerprint: string;
  autoSetupMerge: string;
  result:
    | { kind: "ok"; checkoutConfig: string[]; filtersConfigured: boolean }
    | { kind: "reject"; reason: string; checkoutPolicyComponent: string };
};

type CheckoutPolicyCacheState = {
  policies: LruCache<CachedCheckoutPolicy>;
  gitlinks: LruCache<boolean>;
  filteredPaths: LruCache<Promise<boolean | undefined>>;
};

function checkoutPolicyCache(): CheckoutPolicyCacheState {
  return resolveGlobalSingleton<CheckoutPolicyCacheState>(
    Symbol.for("openclaw.worktreeCheckoutPolicyCache"),
    () => ({
      policies: new LruCache<CachedCheckoutPolicy>(64),
      gitlinks: new LruCache<boolean>(256),
      filteredPaths: new LruCache<Promise<boolean | undefined>>(256),
    }),
    (state) => {
      state.policies.clear();
      state.gitlinks.clear();
      state.filteredPaths.clear();
    },
  );
}

async function statToken(filePath: string, mode: "stat" | "lstat" = "stat"): Promise<string> {
  try {
    const stat = mode === "lstat" ? await fs.lstat(filePath) : await fs.stat(filePath);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return "missing";
    }
    return `err:${Date.now()}`;
  }
}

function isGitEnvFalse(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off"
  );
}

function watchedConfigPaths(commonDir: string, extraPaths: readonly string[] = []): string[] {
  const paths = new Set<string>([path.join(commonDir, "config")]);
  if (process.env.GIT_CONFIG_GLOBAL) {
    paths.add(process.env.GIT_CONFIG_GLOBAL);
  } else {
    const home = process.env.HOME || os.homedir();
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    paths.add(path.join(home, ".gitconfig"));
    paths.add(path.join(xdg, "git", "config"));
  }
  if (isGitEnvFalse(process.env.GIT_CONFIG_NOSYSTEM)) {
    paths.add(process.env.GIT_CONFIG_SYSTEM || "/etc/gitconfig");
  }
  for (const extra of extraPaths) {
    paths.add(extra);
  }
  return [...paths];
}

async function fingerprintPaths(
  paths: readonly string[],
  mode: "stat" | "lstat" = "stat",
): Promise<string> {
  if (paths.length === 0) {
    return "";
  }
  return (await Promise.all(paths.map((filePath) => statToken(filePath, mode)))).join("|");
}

function policyCacheKey(
  commonDir: string,
  sourceOnly: boolean,
  scope: "template" | "prompt",
): string | undefined {
  if (
    sourceOnly ||
    process.env.GIT_CONFIG_COUNT ||
    process.env.GIT_CONFIG_PARAMETERS ||
    (process.env.GIT_CONFIG_GLOBAL && !path.isAbsolute(process.env.GIT_CONFIG_GLOBAL)) ||
    (process.env.GIT_CONFIG_SYSTEM && !path.isAbsolute(process.env.GIT_CONFIG_SYSTEM))
  ) {
    return undefined;
  }
  return [
    commonDir,
    sourceOnly ? "1" : "0",
    scope,
    process.env.HOME ?? "",
    process.env.XDG_CONFIG_HOME ?? "",
    process.env.GIT_CONFIG_GLOBAL ?? "",
    process.env.GIT_CONFIG_SYSTEM ?? "",
    process.env.GIT_CONFIG_NOSYSTEM ?? "",
  ].join("\0");
}

export async function readCachedWorktreeAutoSetupMerge(
  commonDir: string,
  sourceOnly: boolean,
): Promise<string | undefined> {
  if (sourceOnly) {
    return undefined;
  }
  const key = policyCacheKey(commonDir, false, "template");
  if (!key) {
    return undefined;
  }
  const entry = checkoutPolicyCache().policies.get(key);
  if (!entry || entry.result.kind !== "ok") {
    return undefined;
  }
  const statFingerprint = await fingerprintPaths(entry.watchedPaths);
  if (statFingerprint !== entry.statFingerprint) {
    return undefined;
  }
  return entry.autoSetupMerge;
}

export async function validateWorktreeTemplateStatus(
  record: Pick<WorktreeTemplateRecord, "path" | "sourceCommit">,
  git: WorktreeGitPolicy,
  options: GitCommandOptions,
): Promise<boolean> {
  if (git.sourceOnly && (await worktreeHasGitlinks(git, record.path, options))) {
    setWorktreePreparationTemplate(undefined, { validationFailure: "checkout-policy" });
    return false;
  }
  const status = await git.run(
    record.path,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignored"],
    options,
  );
  const fields = status.stdout.split("\0");
  const heads = fields.filter((field) => field.startsWith("# branch.oid "));
  if (status.termination !== "exit" || status.code !== 0 || status.stdoutTruncatedBytes) {
    recordWorktreeTemplateProbeFailure("validation-failed", status);
    return false;
  }
  const failure =
    fields.pop() !== ""
      ? "status-malformed"
      : !fields.every((field) => field.startsWith("# "))
        ? "dirty"
        : heads.length !== 1 || heads[0] !== `# branch.oid ${record.sourceCommit}`
          ? "head-mismatch"
          : undefined;
  if (failure) {
    setWorktreePreparationTemplate(undefined, { validationFailure: failure });
  }
  return !failure;
}

export async function canPrepareOrdinaryTemplate(
  repoRoot: string,
  commonDir: string,
  commit: string,
  gitOptions: GitCommandOptions,
): Promise<boolean> {
  try {
    return Boolean(
      await withWorktreeGitConfig(repoRoot, false, gitOptions, (git) =>
        resolveWorktreeCheckoutKey({ commonDir, destination: repoRoot, commit, git, gitOptions }),
      ),
    );
  } catch (error) {
    if (hasWorktreeUnknownOutcome(error)) {
      throw error;
    }
    gitOptions.signal?.throwIfAborted();
    gitOptions.beforeRun?.();
    return false;
  }
}

export async function resolveWorktreeCheckoutKey(
  options: {
    destination: string;
    commonDir: string;
    commit: string;
    git: WorktreeGitPolicy;
    gitOptions: GitCommandOptions;
    expectedContentKey?: string;
  },
  scope: "template" | "prompt" = "template",
): Promise<string | undefined> {
  const { git, commit, expectedContentKey } = options;
  const reject = (reason: string, checkoutPolicyComponent = reason) => {
    if (scope === "template") {
      setWorktreePreparationTemplate("unavailable", { reason, checkoutPolicyComponent });
    }
    return undefined;
  };
  const environment = [
    "GIT_INDEX_FILE",
    "GIT_WORK_TREE",
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_ATTR_SOURCE",
  ].find((key) => process.env[key]);
  if (environment) {
    return reject("git-environment", environment);
  }
  const cache = checkoutPolicyCache();
  if (git.sourceOnly && scope === "template") {
    const gitlinkKey = `${options.commonDir}\0${commit}`;
    let hasGitlinks = cache.gitlinks.get(gitlinkKey);
    if (hasGitlinks === undefined) {
      hasGitlinks = await worktreeHasGitlinks(git, options.destination, options.gitOptions, commit);
      cache.gitlinks.set(gitlinkKey, hasGitlinks);
    } else {
      options.gitOptions.signal?.throwIfAborted();
      options.gitOptions.beforeRun?.();
    }
    if (hasGitlinks) {
      return reject("nested-repository");
    }
  }
  const cacheKey = policyCacheKey(options.commonDir, git.sourceOnly, scope);
  let checkoutConfig: string[] | undefined;
  let filtersConfigured = false;
  if (cacheKey) {
    const cached = cache.policies.get(cacheKey);
    if (cached) {
      const [statFingerprint, attrFingerprint] = await Promise.all([
        fingerprintPaths(cached.watchedPaths, "stat"),
        fingerprintPaths(cached.externalAttrPaths, "lstat"),
      ]);
      if (
        statFingerprint === cached.statFingerprint &&
        attrFingerprint === cached.externalAttrFingerprint
      ) {
        options.gitOptions.signal?.throwIfAborted();
        options.gitOptions.beforeRun?.();
        if (cached.result.kind === "reject") {
          return reject(cached.result.reason, cached.result.checkoutPolicyComponent);
        }
        checkoutConfig = cached.result.checkoutConfig;
        filtersConfigured = cached.result.filtersConfigured;
      }
    }
  }
  if (checkoutConfig === undefined) {
    const originPaths: string[] = [];
    let uncacheableConfig = false;
    const config: string[] = [];
    if (cacheKey) {
      const raw = (
        await git.require(
          options.destination,
          ["config", "--null", "--show-origin", "--list"],
          options.gitOptions,
        )
      ).split("\0");
      for (let index = 0; index + 1 < raw.length; index += 2) {
        const origin = raw[index] ?? "";
        const field = raw[index + 1] ?? "";
        if (origin.startsWith("file:")) {
          originPaths.push(normalizeGitPathForFilesystem(origin.slice("file:".length)));
        } else if (origin === "command line:") {
          const splitAt = field.indexOf("\n");
          const key = (splitAt === -1 ? field : field.slice(0, splitAt)).toLowerCase();
          if (
            checkoutConfigKey.test(key) ||
            key === "include.path" ||
            key === "branch.autosetupmerge"
          ) {
            uncacheableConfig = true;
          }
        } else if (origin) {
          uncacheableConfig = true;
        }
        config.push(field);
      }
    } else {
      config.push(
        ...(
          await git.require(options.destination, ["config", "--null", "--list"], options.gitOptions)
        ).split("\0"),
      );
    }
    if (git.sourceOnly) {
      const fields = (
        await requireGit(
          options.destination,
          ["config", "--null", "--show-scope", "--list"],
          options.gitOptions,
        )
      ).split("\0");
      config.push(
        ...fields.filter((_, index) => index % 2 === 1 && fields[index - 1] === "worktree"),
      );
    }
    const watchedPaths = cacheKey ? watchedConfigPaths(options.commonDir, originPaths) : undefined;
    const statFingerprint = watchedPaths ? await fingerprintPaths(watchedPaths) : undefined;
    const collectedConfig: string[] = [];
    let autoSetupMerge = "";
    for (const field of config) {
      const splitAt = field.indexOf("\n");
      const key = (splitAt === -1 ? field : field.slice(0, splitAt)).toLowerCase();
      if (key === "include.path") {
        uncacheableConfig = true;
      }
      if (key === "branch.autosetupmerge") {
        autoSetupMerge = (splitAt === -1 ? "" : field.slice(splitAt + 1)).trim().toLowerCase();
      }
      if (key === "extensions.worktreeconfig") {
        const value =
          splitAt === -1
            ? undefined
            : field
                .slice(splitAt + 1)
                .trim()
                .toLowerCase();
        if (value === undefined || !isGitEnvFalse(value)) {
          uncacheableConfig = true;
        }
      }
      const unsupported = key.match(unsupportedConfig)?.[0];
      if (unsupported === "filter" && (!git.sourceOnly || scope === "prompt")) {
        filtersConfigured = true;
        continue;
      }
      if (unsupported) {
        if (cacheKey && watchedPaths && statFingerprint !== undefined && !uncacheableConfig) {
          cache.policies.set(cacheKey, {
            watchedPaths,
            statFingerprint,
            externalAttrPaths: [],
            externalAttrFingerprint: "",
            autoSetupMerge,
            result: {
              kind: "reject",
              reason: "checkout-configuration",
              checkoutPolicyComponent: unsupported,
            },
          });
        }
        return reject("checkout-configuration", unsupported);
      }
      if (checkoutConfigKey.test(key)) {
        collectedConfig.push(field);
      }
    }
    const repoAttributesPath = path.join(options.commonDir, "info", "attributes");
    if (!git.sourceOnly && (await worktreePathExists(repoAttributesPath))) {
      if (cacheKey && watchedPaths && statFingerprint !== undefined && !uncacheableConfig) {
        cache.policies.set(cacheKey, {
          watchedPaths,
          statFingerprint,
          externalAttrPaths: [repoAttributesPath],
          externalAttrFingerprint: await fingerprintPaths([repoAttributesPath], "lstat"),
          autoSetupMerge,
          result: {
            kind: "reject",
            reason: "repository-attributes",
            checkoutPolicyComponent: "repository-attributes",
          },
        });
      }
      return reject("repository-attributes");
    }
    const attributePaths = await Promise.allSettled(
      ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"].map((variable) =>
        git.run(options.destination, ["var", variable], options.gitOptions).then((result) => ({
          variable,
          result,
        })),
      ),
    );
    const externalAttrPaths: string[] = [repoAttributesPath];
    for (const probe of attributePaths) {
      if (probe.status === "rejected") {
        throw probe.reason;
      }
      const { variable, result } = probe.value;
      if (
        result.termination === "exit" &&
        result.code === 1 &&
        !result.stdout.trim() &&
        !result.stderr.trim()
      ) {
        continue;
      }
      const normalizedAttrPath = result.stdout.trim()
        ? normalizeGitPathForFilesystem(result.stdout.trim())
        : undefined;
      if (normalizedAttrPath) {
        externalAttrPaths.push(normalizedAttrPath);
      }
      if (
        result.termination !== "exit" ||
        result.code !== 0 ||
        result.stdoutTruncatedBytes ||
        (normalizedAttrPath && (await worktreePathExists(normalizedAttrPath)))
      ) {
        if (
          cacheKey &&
          watchedPaths &&
          statFingerprint !== undefined &&
          !uncacheableConfig &&
          result.code === 0
        ) {
          cache.policies.set(cacheKey, {
            watchedPaths,
            statFingerprint,
            externalAttrPaths,
            externalAttrFingerprint: await fingerprintPaths(externalAttrPaths, "lstat"),
            autoSetupMerge,
            result: {
              kind: "reject",
              reason: "external-attributes",
              checkoutPolicyComponent: variable,
            },
          });
        }
        return reject(
          result.code === 0 ? "external-attributes" : "attributes-probe-failed",
          variable,
        );
      }
    }
    checkoutConfig = collectedConfig;
    if (cacheKey && watchedPaths && statFingerprint !== undefined && !uncacheableConfig) {
      cache.policies.set(cacheKey, {
        watchedPaths,
        statFingerprint,
        externalAttrPaths,
        externalAttrFingerprint: await fingerprintPaths(externalAttrPaths, "lstat"),
        autoSetupMerge,
        result: { kind: "ok", checkoutConfig, filtersConfigured },
      });
    }
  }
  const contentKey = createHash("sha256")
    .update(`source-v2\n${git.sourceOnly}\n${commit}\n${checkoutConfig.join("\0")}`)
    .digest("hex");
  if (filtersConfigured && scope === "template") {
    const key = `${options.commonDir}\0${contentKey}`;
    let probe = cache.filteredPaths.get(key);
    if (!probe) {
      probe = git
        .run(
          options.destination,
          [
            `--attr-source=${commit}`,
            "ls-files",
            `--with-tree=${commit}`,
            "-z",
            "--",
            ":(exclude,attr:!filter)",
          ],
          {
            ...options.gitOptions,
            env: {
              GIT_INDEX_FILE: path.join(os.tmpdir(), randomUUID()),
              GIT_NO_LAZY_FETCH: "1",
              GIT_LITERAL_PATHSPECS: "0",
            },
            maxOutputBytes: { stdout: 1 },
          },
        )
        .then((result) =>
          result.termination === "exit" && result.code === 0 && !result.stderr
            ? Boolean(result.stdout || result.stdoutTruncatedBytes)
            : undefined,
        );
      cache.filteredPaths.set(key, probe);
    }
    let filtered: boolean | undefined;
    try {
      filtered = await probe;
    } finally {
      if (filtered === undefined && cache.filteredPaths.peek(key) === probe) {
        cache.filteredPaths.delete(key);
      }
    }
    options.gitOptions.signal?.throwIfAborted();
    if (filtered !== false) {
      return reject("checkout-configuration", "filter");
    }
  }
  if (expectedContentKey && contentKey !== expectedContentKey) {
    setWorktreePreparationTemplate(undefined, { checkoutPolicyComponent: "git-config" });
  }
  return contentKey;
}
