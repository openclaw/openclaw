import fs from "node:fs";
import path from "node:path";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { runCommandBuffered, runCommandWithTimeout } from "../process/exec.js";
import { isImmutableGitCommitRef } from "./git-commit-ref.js";
import { absoluteGitStoragePath, readGitDirectoryPointerTarget } from "./git-root.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";
import { withInstallWorkspace } from "./install-source-utils.js";

// A local clone tries repositories before bundles. Consult Git to identify both
// the selected checkout and its validated Git directory without normalizing
// symlink/.. components.
async function selectLocalGitCheckout(
  origin: string | Buffer,
  isGitDir: (candidate: string) => Promise<boolean>,
): Promise<{ originPath: string | Buffer; originGitDir?: string | Buffer }> {
  const resolveGitDir = async (name: string) => {
    const nested = `${name}${path.sep}.git`;
    if (await isGitDir(nested)) {
      return nested;
    }
    return (await isGitDir(name)) ? name : undefined;
  };
  if (typeof origin === "string") {
    const base = origin.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    if (!base) {
      return { originPath: origin };
    }
    const exactGitDir = await resolveGitDir(base);
    if (exactGitDir) {
      return { originPath: origin, originGitDir: exactGitDir };
    }
    const sibling = `${base}.git`;
    if (fs.existsSync(sibling)) {
      const siblingGitDir = await resolveGitDir(sibling);
      if (siblingGitDir) {
        return { originPath: sibling, originGitDir: siblingGitDir };
      }
    }
    const bundle = `${base}.bundle`;
    return { originPath: safeStatSync(bundle)?.isFile() ? bundle : origin };
  }

  const base = Buffer.from(
    absoluteGitStoragePath(origin.toString("latin1"), "latin1").replace(/\/+$/, ""),
    "latin1",
  );
  if (!base.length) {
    return { originPath: origin };
  }
  const sibling = Buffer.concat([base, Buffer.from(".git")]);
  const probeByteRepo = async (target: Buffer, aliasName: string, dir: string) => {
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat?.isDirectory() && !stat?.isFile()) {
      return undefined;
    }
    let directory = target;
    if (stat.isFile()) {
      // Git resolves a relative gitdir beside the original file, not beside our alias.
      try {
        directory = Buffer.from(
          readGitDirectoryPointerTarget(target.toString("latin1"), "gitdir: ", 0, "latin1"),
          "latin1",
        );
      } catch {
        return undefined;
      }
      if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        return undefined;
      }
    }
    const alias = path.join(dir, aliasName);
    await fs.promises.symlink(directory, alias);
    if (stat.isDirectory() && (await isGitDir(`${alias}/.git`))) {
      return Buffer.concat([target, Buffer.from("/.git")]);
    }
    return (await isGitDir(alias)) ? target : undefined;
  };
  // Node argv cannot carry arbitrary POSIX bytes. A temporary directory
  // alias lets Git inspect the real repository without recoding its name.
  return await withInstallWorkspace("openclaw-git-probe-", async (dir) => {
    const exactGitDir = await probeByteRepo(base, "checkout", dir);
    if (exactGitDir) {
      return { originPath: origin, originGitDir: exactGitDir };
    }
    const siblingGitDir = await probeByteRepo(sibling, "sibling", dir);
    if (siblingGitDir) {
      return { originPath: sibling, originGitDir: siblingGitDir };
    }
    const bundle = Buffer.concat([base, Buffer.from(".bundle")]);
    return {
      originPath: fs.statSync(bundle, { throwIfNoEntry: false })?.isFile() ? bundle : origin,
    };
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
  resolveOriginPath?: (url: Buffer) => string | Buffer | undefined;
  formatFailure?: (failure: GitSourceFailure) => string;
  cleanupOnFailure?: () => Promise<void>;
}): Promise<
  | { ok: true; commit?: string; originPath?: string | Buffer; originGitDir?: string | Buffer }
  | { ok: false; error: string }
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

  const isGitDir = async (candidate: string) =>
    (await run(["git", "rev-parse", "--resolve-git-dir", candidate])).code === 0;
  let originPath: string | Buffer | undefined;
  let originGitDir: string | Buffer | undefined;
  if (params.resolveOriginPath) {
    // Resolve and fetch the same named remote before switching branches. The
    // initialized repository owns template, gitdir, onbranch and remote URL includes.
    const gitDir = path.join(params.repoDir, ".git");
    await fs.promises.mkdir(params.repoDir, { recursive: true });
    await fs.promises.mkdir(gitDir);
    const init = await run(["git", "init", "--quiet"], params.repoDir);
    if (init.code !== 0) {
      return await failure({ action: "resolve source for", ...init });
    }
    // Unlike clone, fetch does not expand local repository and bundle suffixes
    // before opening the transport. Register the selected path for plain inputs.
    let remoteUrl = params.url;
    if (
      path.isAbsolute(remoteUrl) &&
      (fs.existsSync(`${remoteUrl}.git`) || fs.existsSync(`${remoteUrl}.bundle`))
    ) {
      const selected = await selectLocalGitCheckout(remoteUrl, isGitDir);
      remoteUrl = selected.originPath.toString();
    }
    const add = await run(["git", "remote", "add", "--", "origin", remoteUrl], params.repoDir);
    if (add.code !== 0) {
      return await failure({ action: "resolve source for", ...add });
    }
    // Keep the caller's cwd for relative rewrites, even when it is itself a checkout.
    const git = ["git", `--git-dir=${gitDir}`];
    const origin = await runCommandBuffered([...git, "remote", "get-url", "origin"], {
      ...params.commandEnv?.(),
      timeoutMs: params.timeoutMs ?? 120_000,
    });
    if (origin.code !== 0) {
      return await failure({
        action: "resolve source for",
        stdout: origin.stdout.toString(),
        stderr: origin.stderr.toString(),
      });
    }
    const output = origin.stdout;
    const terminator = process.platform === "win32" && output.at(-2) === 13 ? 2 : 1;
    const url = output.at(-1) === 10 ? output.subarray(0, -terminator) : output;
    originPath = url.length ? params.resolveOriginPath(url) : undefined;
    if (!url.length || (!originPath && /^file:\/\//i.test(url.toString()))) {
      await params.cleanupOnFailure?.();
      return {
        ok: false,
        error:
          "Cannot resolve the Git source. Check the checkout path and Git URL rewrites, then retry.",
      };
    }
    const requestedPath = originPath;
    if (originPath) {
      ({ originPath, originGitDir } = await selectLocalGitCheckout(originPath, isGitDir));
    }

    const fetchFrom = (remote: string) => {
      const args =
        params.ref && params.refMode !== "shallow-branch"
          ? ["fetch", "--tags", "--", remote, "HEAD", "+refs/heads/*:refs/remotes/origin/*"]
          : ["fetch", "--depth", "1", "--", remote, params.ref || "HEAD"];
      return run([...git, ...args], undefined, true);
    };
    const fetchSelected = async (selected: string | Buffer) => {
      // Fetch does not try clone's .git/.bundle suffixes after a URL rewrite.
      // Use the selected path without recoding arbitrary POSIX filename bytes.
      const fetchPath = async (target: string) => {
        const resolved = await run([...git, "ls-remote", "--get-url", "--", target]);
        if (resolved.code !== 0 || resolved.stdout.replace(/\r?\n$/, "") !== target) {
          return { code: 1, stdout: "", stderr: "Cannot verify the selected Git source." };
        }
        return fetchFrom(target);
      };
      if (typeof selected === "string") {
        return fetchPath(selected);
      }
      return withInstallWorkspace("openclaw-git-fetch-", async (dir) => {
        const alias = path.join(dir, "source");
        await fs.promises.symlink(selected, alias);
        return fetchPath(alias);
      });
    };
    const fetched =
      originPath && originPath !== requestedPath
        ? await fetchSelected(originPath)
        : await fetchFrom("origin");
    if (fetched.code !== 0) {
      return await failure({ action: "clone", ...fetched });
    }
    const checkout = await run(
      ["git", "switch", "--detach", "--", "FETCH_HEAD"],
      params.repoDir,
      true,
    );
    if (checkout.code !== 0) {
      return await failure({ action: "checkout", ...checkout });
    }
  } else {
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

  const source = originPath ? { originPath, ...(originGitDir ? { originGitDir } : {}) } : {};
  const pin = isImmutableGitCommitRef(params.ref) ? params.ref?.toLowerCase() : undefined;
  if (params.recordCommit === false && !pin) {
    return { ok: true, ...source };
  }
  const rev = await run(["git", "rev-parse", "HEAD"], params.repoDir);
  if (rev.code !== 0) {
    return await failure({ action: "resolve commit for", ...rev });
  }
  const commit = normalizeOptionalString(rev.stdout);
  if (pin && commit?.toLowerCase() !== pin) {
    return await failure({
      action: "checkout",
      stdout: "",
      stderr:
        "HEAD does not match the requested commit. Verify the repository URL and pinned commit before retrying.",
    });
  }
  return params.recordCommit === false ? { ok: true, ...source } : { ok: true, ...source, commit };
}
