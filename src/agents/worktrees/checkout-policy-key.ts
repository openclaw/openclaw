import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeGitPathForFilesystem, type GitCommandOptions } from "../../infra/git-exec.js";
import { worktreeHasGitlinks, type WorktreeGitPolicy } from "./checkout-git-config.js";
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
  if (
    git.sourceOnly &&
    scope === "template" &&
    (await worktreeHasGitlinks(git, options.destination, options.gitOptions, commit))
  ) {
    return reject("nested-repository");
  }
  const config = (
    await git.require(options.destination, ["config", "--null", "--list"], options.gitOptions)
  ).split("\0");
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
  const checkoutConfig: string[] = [];
  for (const field of config) {
    const key = field.split("\n", 1)[0]?.toLowerCase() ?? "";
    const unsupported = key.match(unsupportedConfig)?.[0];
    if (unsupported && !(scope === "prompt" && unsupported === "filter")) {
      return reject("checkout-configuration", unsupported);
    }
    if (checkoutConfigKey.test(key)) {
      checkoutConfig.push(field);
    }
  }
  if (
    !git.sourceOnly &&
    (await worktreePathExists(path.join(options.commonDir, "info", "attributes")))
  ) {
    return reject("repository-attributes");
  }
  // Join both probes before returning or throwing, including cancellation, so
  // checkout cleanup cannot race an admitted Git process.
  const attributePaths = await Promise.allSettled(
    ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"].map((variable) =>
      git.run(options.destination, ["var", variable], options.gitOptions).then((result) => ({
        variable,
        result,
      })),
    ),
  );
  for (const probe of attributePaths) {
    if (probe.status === "rejected") {
      throw probe.reason;
    }
    const { variable, result } = probe.value;
    // git var exits 1 without output for a known but disabled path (for example
    // GIT_ATTR_NOSYSTEM=1). Unknown variables on older Git still report an error.
    if (
      result.termination === "exit" &&
      result.code === 1 &&
      !result.stdout.trim() &&
      !result.stderr.trim()
    ) {
      continue;
    }
    if (
      result.termination !== "exit" ||
      result.code !== 0 ||
      result.stdoutTruncatedBytes ||
      (result.stdout.trim() &&
        (await worktreePathExists(normalizeGitPathForFilesystem(result.stdout.trim()))))
    ) {
      return reject(
        result.code === 0 ? "external-attributes" : "attributes-probe-failed",
        variable,
      );
    }
  }
  const contentKey = createHash("sha256")
    .update(`source-v2\n${git.sourceOnly}\n${commit}\n${checkoutConfig.join("\0")}`)
    .digest("hex");
  if (expectedContentKey && contentKey !== expectedContentKey) {
    setWorktreePreparationTemplate(undefined, { checkoutPolicyComponent: "git-config" });
  }
  return contentKey;
}
