import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { runCommandBuffered, runCommandWithTimeout } from "../process/exec.js";
import { removePathWithinRoot } from "./fs-safe-remove.js";
import { isImmutableGitCommitRef } from "./git-commit-ref.js";
import {
  absoluteGitStoragePath,
  readGitDirectoryPointerTarget,
  readGitMetadataPrefix,
} from "./git-root.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";
import { withInstallWorkspace } from "./install-source-utils.js";

export type GitSourceLocation = { originPath: string | Buffer; originGitDir?: string | Buffer };

function isUsableGitSource(source: GitSourceLocation): boolean {
  return (
    Boolean(source.originGitDir) ||
    (fs.statSync(source.originPath, { throwIfNoEntry: false })?.isFile() === true &&
      /^# v[23] git bundle\n/.test(readGitMetadataPrefix(source.originPath, 16)))
  );
}

// A local clone tries repositories before bundles. Consult Git to identify both
// the selected checkout and its validated Git directory without normalizing
// symlink/.. components.
async function selectLocalGitCheckout(
  origin: string | Buffer,
  isGitDir: (candidate: string) => Promise<boolean>,
): Promise<GitSourceLocation> {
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
  { ok: true; commit?: string; origins?: GitSourceLocation[] } | { ok: false; error: string }
> {
  const workTimeout = resolveInstallWorkTimeoutMs(
    params.workTimeoutMs,
    params.timeoutMs ?? 120_000,
  );
  const run = (argv: string[], cwd?: string, work = false) =>
    runCommandWithTimeout(argv, {
      ...params.commandEnv?.(),
      ...(cwd ? { cwd } : {}),
      timeoutMs: work ? workTimeout : (params.timeoutMs ?? 120_000),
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

  const probeOptions = () => {
    const command = params.commandEnv?.();
    // GIT_CONFIG selects a file for `git config` only. Clone ignores it.
    return { ...command, env: { ...command?.env, GIT_CONFIG: undefined }, timeoutMs: workTimeout };
  };
  const probeRun = (argv: string[]) => runCommandWithTimeout(argv, probeOptions());
  const isGitDir = async (candidate: string) =>
    (await probeRun(["git", "rev-parse", "--resolve-git-dir", candidate])).code === 0;
  // Keep native clone untouched. Check all transport URLs plausible across Git
  // versions, including the initial-branch and branchless configuration states.
  const resolveCloneUrls = async () => {
    const inputs = new Set([params.url]);
    if (
      !path.isAbsolute(params.url) &&
      ["", ".git", ".bundle"].some((suffix) => fs.existsSync(`${params.url}${suffix}`))
    ) {
      // A verified local checkout is made absolute before Git applies rewrites.
      // Don't let an unused relative rewrite veto a successful external clone.
      const local = await selectLocalGitCheckout(params.url, isGitDir);
      if (isUsableGitSource(local)) {
        if (local.originGitDir) {
          inputs.clear();
        }
        // Git prefers a matching logical PWD over the physical working directory.
        // Keep exactly that spelling, including any literal dot segments.
        let caller = process.cwd();
        const command = params.commandEnv?.();
        const pwd = command?.env?.PWD ?? (command?.baseEnv ?? process.env).PWD;
        if (pwd && path.isAbsolute(pwd) && pwd !== process.cwd()) {
          const logical = safeStatSync(pwd);
          const physical = fs.statSync(process.cwd());
          if (logical?.dev === physical.dev && logical.ino === physical.ino) {
            caller = pwd;
          }
        }
        const separator = caller.endsWith("/") || caller.endsWith(path.sep) ? "" : path.sep;
        inputs.add(`${caller}${separator}${params.url}`);
      }
    }
    // Keep the same cwd as clone for relative configuration and template paths.
    // Explicitly scope repository operations to the private probe instead of -C.
    const staged = [
      "git",
      `--git-dir=${path.join(params.repoDir, ".git")}`,
      `--work-tree=${params.repoDir}`,
    ];
    const urls = new Map<string, Buffer>();
    await fs.promises.mkdir(params.repoDir, { recursive: true });
    for (const branchless of [false, true]) {
      // Recreate only the private probe: a prior remote can activate hasconfig
      // includes and a branch switch can change the configured remote name.
      await fs.promises.mkdir(path.join(params.repoDir, ".git"));
      try {
        const init = await probeRun([...staged, "init", "--quiet"]);
        if (init.code !== 0) {
          return init;
        }
        if (branchless) {
          const head = await probeRun([
            ...staged,
            "symbolic-ref",
            "HEAD",
            "refs/openclaw/clone-probe",
          ]);
          if (head.code !== 0) {
            return head;
          }
        }
        const configured = await probeRun([
          ...staged,
          "config",
          "--default",
          "origin",
          "--get",
          "clone.defaultRemoteName",
        ]);
        if (configured.code !== 0) {
          return configured;
        }
        const remote = configured.stdout.trim() || "origin";
        for (const input of inputs) {
          const set = await probeRun([
            ...staged,
            "config",
            "--local",
            "--replace-all",
            `remote.${remote}.url`,
            input,
          ]);
          if (set.code !== 0) {
            return set;
          }
          const result = await runCommandBuffered(
            [...staged, "remote", "get-url", "--", remote],
            probeOptions(),
          );
          if (result.code !== 0) {
            return result;
          }
          urls.set(result.stdout.toString("latin1"), result.stdout);
        }
      } finally {
        await removePathWithinRoot({
          rootDir: params.repoDir,
          relativePath: ".git",
          recursive: true,
        });
      }
    }
    return { urls };
  };

  let origins: GitSourceLocation[] = [];
  if (params.resolveOriginPath) {
    const probe = await resolveCloneUrls();
    if (!("urls" in probe)) {
      return await failure({
        action: "resolve source for",
        stdout: probe.stdout.toString(),
        stderr: probe.stderr.toString(),
      });
    }
    for (const output of probe.urls.values()) {
      const terminator = process.platform === "win32" && output.at(-2) === 13 ? 2 : 1;
      let url: Buffer = output.at(-1) === 10 ? output.subarray(0, -terminator) : output;
      // Ask Git to resolve ~/ and ~user/ without a shell. Keep the remainder
      // byte-for-byte, including paths that are not valid UTF-8 on POSIX.
      const slash = url.indexOf("/");
      const prefix = url.subarray(0, slash + 1);
      if (prefix[0] === 0x7e && !prefix.includes(":")) {
        const home = await runCommandBuffered(
          [
            "git",
            "-c",
            `openclaw.home=${prefix.toString()}`,
            "config",
            "--path",
            "--null",
            "openclaw.home",
          ],
          probeOptions(),
        );
        if (
          home.code !== 0 ||
          !Buffer.from(prefix.toString()).equals(prefix) ||
          home.stdout.at(-1) !== 0 ||
          !path.isAbsolute(home.stdout.subarray(0, -1).toString())
        ) {
          return await failure({
            action: "resolve source for",
            stdout: "",
            stderr: "Cannot resolve the Git source home directory.",
          });
        }
        url = Buffer.concat([home.stdout.subarray(0, -1), url.subarray(prefix.length)]);
      }
      const originPath = url.length ? params.resolveOriginPath(url) : undefined;
      if (!url.length || (!originPath && /^file:\/\//i.test(url.toString()))) {
        await params.cleanupOnFailure?.();
        return {
          ok: false,
          error:
            "Cannot resolve the Git source. Check the checkout path and Git URL rewrites, then retry.",
        };
      }
      if (originPath) {
        origins.push(await selectLocalGitCheckout(originPath, isGitDir));
      } else if (path.sep === "/" && /^[^/]*:(?!\/\/)/.test(url.toString())) {
        // A local repository can shadow scp syntax on POSIX. A same-named
        // ordinary directory cannot: native clone still uses the SSH transport.
        if (
          ["", ".git", ".bundle"].some((suffix) =>
            fs.existsSync(Buffer.concat([url, Buffer.from(suffix)])),
          )
        ) {
          const local = await selectLocalGitCheckout(isUtf8(url) ? url.toString() : url, isGitDir);
          if (isUsableGitSource(local)) {
            origins.push(local);
          }
        }
      }
    }
    // A retired mirror cannot supply a successful clone. A remote transport
    // is another viable candidate even though it has no local path to protect.
    if (probe.urls.size > 1) {
      const hasRemote = origins.length < probe.urls.size;
      const existing = origins.filter(({ originPath }) =>
        fs.statSync(originPath, { throwIfNoEntry: false }),
      );
      if (hasRemote || existing.length > 0) {
        origins = existing;
      }
    }
  }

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

  const source = origins.length ? { origins } : {};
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
