import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { pathExists } from "./fs-safe.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";

type GitSourceFailure = {
  action: "clone" | "checkout" | "resolve ref" | "resolve commit for" | "resolve source for";
  stdout: string;
  stderr: string;
};

export async function acquireGitSource(params: {
  url: string;
  label: string;
  repoDir: string;
  ref?: string;
  refMode: "detached" | "resolve-remote" | "shallow-branch";
  timeoutMs?: number;
  workTimeoutMs?: number | null;
  commandEnv?: () => { baseEnv?: NodeJS.ProcessEnv; env?: NodeJS.ProcessEnv };
  cloneSeparator?: boolean;
  cloneNoHardlinks?: boolean;
  recordCommit?: boolean;
  resolveOriginPath?: (url: string) => string | Buffer | undefined;
  formatFailure?: (failure: GitSourceFailure) => string;
  cleanupOnFailure?: () => Promise<void>;
}): Promise<
  { ok: true; commit?: string; originPath?: string | Buffer } | { ok: false; error: string }
> {
  const run = (argv: string[], cwd?: string, work = false) =>
    runCommandWithTimeout(argv, {
      ...params.commandEnv?.(),
      ...(cwd ? { cwd } : {}),
      timeoutMs: work
        ? resolveInstallWorkTimeoutMs(params.workTimeoutMs, params.timeoutMs ?? 120_000)
        : (params.timeoutMs ?? 120_000),
    });
  const failure = async (details: GitSourceFailure) => {
    await params.cleanupOnFailure?.();
    if (params.formatFailure) {
      return { ok: false as const, error: params.formatFailure(details) };
    }
    const safe = (value: string) => sanitizeForLog(redactSensitiveUrlLikeString(value));
    const label = safe(params.label);
    const ref = safe(params.ref ?? "");
    const detail = safe(details.stderr.trim() || details.stdout.trim() || "git failed");
    return {
      ok: false as const,
      error:
        details.action === "resolve ref"
          ? `failed to resolve ref ${ref} in ${label}`
          : `failed to ${details.action}${details.action === "checkout" ? ` ${ref}` : ""} ${label}: ${detail}`,
    };
  };

  const argv = ["git", "clone"];
  if (params.cloneNoHardlinks) {
    argv.push("--no-hardlinks");
  }
  if (!params.ref || params.refMode === "shallow-branch") {
    argv.push("--depth", "1");
  }
  if (params.ref && params.refMode === "shallow-branch") {
    argv.push("--branch", params.ref);
  }
  if (params.cloneSeparator !== false) {
    argv.push("--");
  }
  argv.push(params.url, params.repoDir);
  const clone = await run(argv, undefined, true);
  if (clone.code !== 0) {
    return await failure({ action: "clone", ...clone });
  }

  // Ask the fresh clone for its fetch URL. This expands insteadOf without
  // contacting the remote or picking up an unrelated caller's .git/config.
  let originPath: string | Buffer | undefined;
  if (params.resolveOriginPath) {
    const origin = await run(["git", "ls-remote", "--get-url"], params.repoDir);
    if (origin.code !== 0) {
      return await failure({ action: "resolve source for", ...origin });
    }
    const url = origin.stdout.replace(/\r?\n$/, "");
    const valid = url.length > 0 && !/[\r\n]/.test(url);
    originPath = valid ? params.resolveOriginPath(url) : undefined;
    if (!valid || (!originPath && /^file:\/\//i.test(url))) {
      await params.cleanupOnFailure?.();
      return {
        ok: false,
        error:
          "Cannot resolve the Git source. Check the checkout path and Git URL rewrites, then retry.",
      };
    }
    if (typeof originPath === "string") {
      // Git tries the exact worktree or bare repo before falling back to <path>.git.
      // Keep symlink/.. components intact until the filesystem resolves them.
      const base = originPath.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
      if (base && (await pathExists(`${base}.git`))) {
        const isGitDir = async (candidate: string) =>
          (await run(["git", "rev-parse", "--resolve-git-dir", candidate])).code === 0;
        if (!(await isGitDir(`${base}/.git`)) && !(await isGitDir(base))) {
          originPath = `${base}.git`;
        }
      }
    }
  }

  if (params.ref && params.refMode !== "shallow-branch") {
    let checkoutRef = params.ref;
    if (params.refMode === "resolve-remote") {
      const candidates = params.ref.startsWith("origin/")
        ? [params.ref]
        : [params.ref, `origin/${params.ref}`];
      let commitish: string | undefined;
      for (const candidate of candidates) {
        const resolved = await run(
          ["git", "rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
          params.repoDir,
        );
        const commit = normalizeOptionalString(resolved.stdout);
        if (resolved.code === 0 && commit) {
          commitish = commit;
          break;
        }
      }
      if (!commitish) {
        return await failure({ action: "resolve ref", stdout: "", stderr: "" });
      }
      checkoutRef = commitish;
    }
    const checkout = await run(
      ["git", "switch", "--detach", "--", checkoutRef],
      params.repoDir,
      true,
    );
    if (checkout.code !== 0) {
      return await failure({ action: "checkout", ...checkout });
    }
  }

  const source = originPath ? { originPath } : {};
  if (params.recordCommit === false) {
    return { ok: true, ...source };
  }
  const rev = await run(["git", "rev-parse", "HEAD"], params.repoDir);
  if (rev.code !== 0) {
    return await failure({ action: "resolve commit for", ...rev });
  }
  return { ok: true, ...source, commit: normalizeOptionalString(rev.stdout) };
}
