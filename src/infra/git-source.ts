import fs from "node:fs";
import path from "node:path";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";
import { withInstallWorkspace } from "./install-source-utils.js";

// A local clone tries repositories before bundles. Consult Git when more
// than one name could match, without normalizing symlink/.. components.
async function selectLocalGitCheckout(
  origin: string | Buffer,
  isGitDir: (candidate: string) => Promise<boolean>,
): Promise<string | Buffer> {
  const exact = async (name: string) => (await isGitDir(`${name}/.git`)) || (await isGitDir(name));
  if (typeof origin === "string") {
    const base = origin.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    const sibling = `${base}.git`;
    const bundle = `${base}.bundle`;
    const hasSibling = fs.existsSync(sibling);
    const hasBundle = safeStatSync(bundle)?.isFile();
    if (!base || (!hasSibling && !hasBundle) || (await exact(base))) {
      return origin;
    }
    if (hasSibling && (await exact(sibling))) {
      return sibling;
    }
    return hasBundle ? bundle : origin;
  }

  // Byte paths come from file:// transport, which cannot clone a bundle.
  const base = Buffer.from(origin.toString("latin1").replace(/\/+$/, ""), "latin1");
  const sibling = Buffer.concat([base, Buffer.from(".git")]);
  if (!base.length || !fs.existsSync(sibling)) {
    return origin;
  }
  const stat = fs.statSync(base, { throwIfNoEntry: false });
  if (!stat) {
    return sibling;
  }
  if (stat.isFile()) {
    return origin; // Git accepted the gitfile directly.
  }
  // Node argv cannot carry arbitrary POSIX bytes. A temporary directory
  // alias lets Git inspect the real repository without recoding its name.
  return await withInstallWorkspace("openclaw-git-probe-", async (dir) => {
    const alias = path.join(dir, "checkout");
    await fs.promises.symlink(base, alias);
    return (await exact(alias)) ? origin : sibling;
  });
}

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
    // --get-url prints one value and a line terminator. Embedded newlines
    // (and a final CR on POSIX) are legal filename bytes.
    const url = origin.stdout.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
    originPath = url ? params.resolveOriginPath(url) : undefined;
    if (!url || (!originPath && /^file:\/\//i.test(url))) {
      await params.cleanupOnFailure?.();
      return {
        ok: false,
        error:
          "Cannot resolve the Git source. Check the checkout path and Git URL rewrites, then retry.",
      };
    }
    if (originPath) {
      originPath = await selectLocalGitCheckout(
        originPath,
        async (candidate) =>
          (await run(["git", "rev-parse", "--resolve-git-dir", candidate])).code === 0,
      );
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
