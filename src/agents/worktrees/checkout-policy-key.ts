import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeGitPathForFilesystem, type GitCommandOptions } from "../../infra/git-exec.js";
import type { WorktreeGitPolicy } from "./checkout-git-config.js";
import { requireGit, worktreePathExists } from "./git.js";
import {
  recordWorktreeTemplateProbeFailure,
  setWorktreePreparationTemplate,
} from "./preparation-timing.js";
import type { WorktreeTemplateRecord } from "./template-registry.js";

export async function validateWorktreeTemplateStatus(
  record: Pick<WorktreeTemplateRecord, "path" | "sourceCommit">,
  git: WorktreeGitPolicy,
  options: GitCommandOptions,
): Promise<boolean> {
  const status = await git.run(
    record.path,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignored"],
    options,
  );
  // NUL records keep filenames from impersonating HEAD headers.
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
    previousContentKey?: string;
  },
  scope: "template" | "prompt" = "template",
): Promise<string | undefined> {
  const { git, commit } = options;
  if (
    [
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_CONFIG",
      "GIT_ATTR_SOURCE",
    ].some((key) => process.env[key])
  ) {
    if (scope === "template") {
      setWorktreePreparationTemplate("unavailable", { reason: "git-environment" });
    }
    return undefined;
  }
  const config = await git.require(
    options.destination,
    ["config", "--null", "--list"],
    options.gitOptions,
  );
  const checkoutConfig: string[] = [];
  for (const field of config.split("\0")) {
    const key = field.split("\n", 1)[0]?.toLowerCase() ?? "";
    // Branch settings govern tracking and merge behavior, not checkout contents.
    // Registration adds remote/merge keys; deleting the branch removes them.
    if (key.startsWith("branch.")) {
      continue;
    }
    // Installed drivers (for example Git LFS) need not apply to prompt files.
    // Their effective attributes are checked against the selected index below.
    if (scope === "prompt" && key.startsWith("filter.")) {
      continue;
    }
    if (
      /^(filter\.|includeif\.|core\.(attributesfile|worktree|sparsecheckout|splitindex)$|index\.sparse$)/u.test(
        key,
      )
    ) {
      if (scope === "template") {
        setWorktreePreparationTemplate("unavailable", { reason: "checkout-configuration" });
      }
      return undefined;
    }
    checkoutConfig.push(field);
  }
  if (git.sourceOnly) {
    // Native worktree config can already have changed the retained index and files.
    const fields = (
      await requireGit(
        options.destination,
        ["config", "--null", "--show-scope", "--list"],
        options.gitOptions,
      )
    ).split("\0");
    checkoutConfig.push(
      ...fields.filter(
        (field, index) =>
          index % 2 === 1 && fields[index - 1] === "worktree" && !field.startsWith("branch."),
      ),
    );
  }
  // Outside-tree attributes can select transforms that depend on the checkout path.
  // Leave those repositories with Git until a backend models that contract.
  if (
    !git.sourceOnly &&
    (await worktreePathExists(path.join(options.commonDir, "info", "attributes")))
  ) {
    if (scope === "template") {
      setWorktreePreparationTemplate("unavailable", { reason: "repository-attributes" });
    }
    return undefined;
  }
  // Join both probes before returning or throwing, including cancellation, so
  // checkout cleanup cannot race an admitted Git process.
  const attributePaths = await Promise.allSettled(
    ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"].map((variable) =>
      git.run(options.destination, ["var", variable], options.gitOptions),
    ),
  );
  for (const probe of attributePaths) {
    if (probe.status === "rejected") {
      throw probe.reason;
    }
    const result = probe.value;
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
    // Older Git cannot report its attribute search paths: retain native checkout.
    if (
      result.termination !== "exit" ||
      result.code !== 0 ||
      result.stdoutTruncatedBytes ||
      (result.stdout.trim() &&
        (await worktreePathExists(normalizeGitPathForFilesystem(result.stdout.trim()))))
    ) {
      if (scope === "template") {
        setWorktreePreparationTemplate("unavailable", {
          reason: result.code === 0 ? "external-attributes" : "attributes-probe-failed",
        });
      }
      return undefined;
    }
  }
  const hash = (fields: string[]) =>
    createHash("sha256")
      .update(`source-v2\n${git.sourceOnly}\n${commit}\n${fields.join("\0")}`)
      .digest("hex");
  const contentKey = hash(
    checkoutConfig.filter(
      (field) => !/^remote\..+\.(?:fetch|push|pushurl|url)(?:\n|$)/iu.test(field),
    ),
  );
  const { previousContentKey } = options;
  return previousContentKey &&
    previousContentKey !== contentKey &&
    hash(checkoutConfig) === previousContentKey
    ? previousContentKey
    : contentKey;
}
