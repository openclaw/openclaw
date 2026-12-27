import fs from "node:fs/promises";
import path from "node:path";
import { resolveConfigPath } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { sleep } from "../utils/sleep.js";
import { syncDirectoryIfSupported } from "./directory-durability.js";
import { ignoreMissingPath } from "./errno.js";
import { readGatewayOwnerLease } from "./gateway-owner-lease.js";
import { GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS } from "./gateway-shutdown-budget.js";
import { writeGitReleaseLauncher, type GitReleaseTrial } from "./git-release-launcher.js";
import { GIT_RELEASE_TRIAL, gitReleaseSlot } from "./git-release-paths.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import { readPackageVersion } from "./package-json.js";
import { readPackageReleaseLeases } from "./package-release-lease.js";
import { collectPackageReleases } from "./package-release-retention.js";
import {
  PACKAGE_RELEASES_DIR,
  packageReleasePrefixOfRoot,
  readPackageReleaseSlotSync,
  type PackageReleaseSlot,
} from "./package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  createPackageReleasePrefix,
  packageReleaseLinkTarget,
  sweepPackageReleaseTemporaryLinks,
  switchPackageReleaseLink,
} from "./package-release-slot.js";
import { isPathStrictlyInside } from "./path-guards.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "./restart-budget.js";
import {
  readBuiltGatewayBuildId,
  readBuiltRuntimeCommit,
  verifyGitUpdateRecovery,
} from "./update-git-runtime.js";

export async function createGitReleaseDirs(prefix: string) {
  const releasePrefix = await createPackageReleasePrefix(prefix, "git");
  return { releasePrefix, releaseRoot: path.join(releasePrefix, "openclaw") };
}

const gitReleaseTrialFile = (prefix: string) =>
  path.join(prefix, PACKAGE_RELEASES_DIR, GIT_RELEASE_TRIAL);

export const gitReleaseId = (releaseRoot: string) =>
  path.basename(packageReleasePrefixOfRoot(releaseRoot) ?? releaseRoot);

export async function publishGitRelease(params: {
  prefix: string;
  releaseRoot: string;
  trial: boolean;
  pending?: boolean;
  assertCurrent?: () => void;
}): Promise<{ previous: string | null; target: string }> {
  const slot = gitReleaseSlot(params.prefix);
  const globalRoot = path.dirname(slot);
  await fs.mkdir(globalRoot, { recursive: true });
  const realGlobalRoot = await fs.realpath(globalRoot);
  const releaseRoot = await fs.realpath(params.releaseRoot);
  const target = packageReleaseLinkTarget(path.join(realGlobalRoot, "openclaw"), releaseRoot);
  const resolved = await fs.realpath(path.resolve(realGlobalRoot, target)).catch(() => null);
  if (resolved !== releaseRoot) {
    throw new Error(
      `The release link text ${target} does not resolve to ${releaseRoot}; the installation was left unchanged.`,
    );
  }
  const trialFile = gitReleaseTrialFile(params.prefix);
  const existing = await fs.lstat(slot).catch(ignoreMissingPath);
  let previous: string | null = null;
  if (existing) {
    const capture = await capturePackageReleaseSlot(slot);
    if (capture.kind !== "link") {
      throw new Error(`${slot} is not a release link; the installation was left unchanged.`);
    }
    const selected = await fs
      .realpath(path.resolve(realGlobalRoot, capture.target))
      .catch(() => null);
    if (params.trial && selected === releaseRoot) {
      return { previous: null, target };
    }
    previous = capture.target;
    await fs.rm(trialFile, { force: true });
    if (!params.pending) {
      await switchPackageReleaseLink({
        slot,
        expected: { identity: capture.identity, target: capture.target },
        target,
        assertCurrent: () => params.assertCurrent?.(),
      });
    }
  } else {
    await sweepPackageReleaseTemporaryLinks(globalRoot);
    const temporary = path.join(globalRoot, `.openclaw.release-link-${process.pid}-${Date.now()}`);
    await fs.symlink(target, temporary, "junction");
    params.assertCurrent?.();
    await fs.rename(temporary, slot);
    await syncDirectoryIfSupported(globalRoot);
  }
  await writeGitReleaseLauncher(params.prefix);
  if (params.trial && previous) {
    const buildId = await readBuiltGatewayBuildId(releaseRoot);
    const record: GitReleaseTrial = {
      target,
      previous,
      version: (await readPackageVersion(releaseRoot)) ?? "unknown",
      ...(buildId ? { buildId } : {}),
      config: resolveConfigPath(process.env),
      ...(params.pending ? { pending: true } : {}),
      createdAt: Date.now(),
      attempts: 0,
    };
    const temporary = `${trialFile}.${process.pid}`;
    await fs.writeFile(temporary, JSON.stringify(record));
    await fs.rename(temporary, trialFile);
  }
  return { previous, target };
}

async function readGitReleaseTrial(prefix: string): Promise<GitReleaseTrial | null> {
  const raw = await fs.readFile(gitReleaseTrialFile(prefix), "utf8").catch(ignoreMissingPath);
  // SAFETY: publishGitRelease and the launcher are the only writers of the trial record.
  return raw ? (JSON.parse(raw) as GitReleaseTrial) : null;
}

export async function settleGitReleaseTrial(runningRoot: string | null): Promise<void> {
  const slot = runningRoot ? readPackageReleaseSlotSync(runningRoot) : null;
  if (!slot) {
    return;
  }
  const trial = await readGitReleaseTrial(slot.prefix);
  const linked = (target: string) => path.resolve(path.dirname(slot.slot), target);
  if (trial && linked(trial.target) === linked(slot.target)) {
    await fs.rm(gitReleaseTrialFile(slot.prefix), { force: true });
  }
}

export type GitReleasePlacement = {
  serving: string;
  fallback: string;
  unserved?: {
    root: string;
    selected: boolean;
  };
  unsafeFallback?: {
    previous: string;
    reason: "missing" | "unverified" | "unproven";
    commit?: string;
  };
};

async function readReleaseHead(root: string): Promise<string | null> {
  const dotGit = await fs.readFile(path.join(root, ".git"), "utf8").catch(() => "");
  const gitDir = /^gitdir: (.+)$/mu.exec(dotGit)?.[1]?.trim();
  const head = gitDir
    ? (await fs.readFile(path.resolve(root, gitDir, "HEAD"), "utf8").catch(() => "")).trim()
    : "";
  return /^[0-9a-f]{40,64}$/u.test(head) ? head : null;
}

async function isCheckoutServingCommit(
  prefix: string,
  checkout: string | undefined,
  commit: string,
): Promise<boolean> {
  const leases = path.join(prefix, PACKAGE_RELEASES_DIR, ".leases");
  if (!checkout || (await fs.readdir(leases).catch((): string[] => [])).length > 0) {
    return false;
  }
  return (await readBuiltRuntimeCommit(checkout)) === commit;
}

export async function verifiesAsGitRelease(root: string): Promise<boolean> {
  const verified = await verifyGitUpdateRecovery({ root, sha: await readReleaseHead(root) });
  const entry = await fs.stat(path.join(root, "dist", "index.js")).catch(() => null);
  return verified.serviceRestartSafe && entry?.isFile() === true;
}

export async function findVerifiedGitRelease(params: {
  prefix: string;
  commit: string;
  exclude: readonly string[];
}): Promise<string | null> {
  const releasesDir = path.join(params.prefix, PACKAGE_RELEASES_DIR);
  const excluded = new Set(
    await Promise.all(params.exclude.map((root) => fs.realpath(root).catch(() => root))),
  );
  for (const id of await fs.readdir(releasesDir).catch((): string[] => [])) {
    if (id.startsWith(".")) {
      continue;
    }
    const root = await fs
      .realpath(path.join(releasesDir, id, path.basename(gitReleaseSlot(params.prefix))))
      .catch(() => null);
    if (
      root &&
      !excluded.has(root) &&
      (await readReleaseHead(root)) === params.commit &&
      (await verifiesAsGitRelease(root))
    ) {
      return root;
    }
  }
  return null;
}

export async function readGitReleasePlacement(
  slot: PackageReleaseSlot,
  checkout?: string,
): Promise<GitReleasePlacement> {
  const current = { serving: slot.releaseRoot, fallback: slot.releaseRoot };
  const trial = await readGitReleaseTrial(slot.prefix).catch(() => null);
  const resolve = (target: string) =>
    fs.realpath(path.resolve(path.dirname(slot.slot), target)).catch(() => null);
  const leased = (root: string) =>
    readPackageReleaseLeases(slot.prefix, gitReleaseId(root)).live > 0;
  if (trial?.pending && trial.previous === slot.target) {
    const root = await resolve(trial.target);
    return root && root !== slot.releaseRoot && !leased(root)
      ? { ...current, unserved: { root, selected: false } }
      : current;
  }
  if (
    !trial ||
    trial.pending ||
    trial.target !== slot.target ||
    trial.attempts !== 0 ||
    leased(slot.releaseRoot)
  ) {
    return current;
  }
  const previous = await resolve(trial.previous);
  if (previous === slot.releaseRoot) {
    return current;
  }
  const unserved = { root: slot.releaseRoot, selected: true };
  if (previous && !isPathStrictlyInside(path.join(slot.prefix, PACKAGE_RELEASES_DIR), previous)) {
    const entries = await Promise.all(
      ["index.js", "entry.js"].map((entry) =>
        fs.stat(path.join(previous, "dist", entry)).catch(() => null),
      ),
    );
    if (entries.every((entry) => entry?.isFile())) {
      return { serving: previous, fallback: previous, unserved };
    }
    return {
      ...current,
      unserved,
      unsafeFallback: { previous: trial.previous, reason: "unverified" },
    };
  }
  const commit = previous ? await readReleaseHead(previous) : null;
  const served = Boolean(
    previous && commit && (await isCheckoutServingCommit(slot.prefix, checkout, commit)),
  );
  if (served && (await verifiesAsGitRelease(previous!))) {
    return { serving: previous!, fallback: previous!, unserved };
  }
  const known = served ? previous! : slot.releaseRoot;
  return {
    serving: known,
    fallback: known,
    unserved,
    unsafeFallback: {
      previous: trial.previous,
      reason: !previous ? "missing" : served ? "unverified" : "unproven",
      ...(served ? { commit: commit! } : {}),
    },
  };
}

export async function supersedeUnservedGitRelease(params: {
  prefix: string;
  placement: GitReleasePlacement;
}): Promise<boolean> {
  const placed = params.placement.unserved?.root;
  const before = readPackageReleaseSlotSync(gitReleaseSlot(params.prefix));
  const fresh = before ? (await readGitReleasePlacement(before)).unserved : undefined;
  if (!placed || fresh?.root !== placed) {
    return false;
  }
  await publishGitRelease({
    prefix: params.prefix,
    releaseRoot: params.placement.fallback,
    trial: false,
  });
  return true;
}

export async function collectGitReleases(params: {
  prefix: string;
  keep: readonly string[];
  prune: () => Promise<unknown>;
  runningRoot?: string | null;
}): Promise<{ removed: string[]; warnings: string[] }> {
  const slot = gitReleaseSlot(params.prefix);
  const running =
    params.runningRoot === undefined
      ? resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url })
      : params.runningRoot;
  const keep = await Promise.all(
    [...params.keep, ...(running ? [running] : [])].map((root) =>
      fs.realpath(root).catch(() => root),
    ),
  );
  const collected = await collectPackageReleases({
    slot,
    prefix: readPackageReleaseSlotSync(slot)?.prefix ?? params.prefix,
    keep,
  });
  if (collected.removed.length > 0) {
    await params.prune();
  }
  return collected;
}

export async function waitForGitReleaseSuccessor(params: {
  serviceEnv: NodeJS.ProcessEnv;
  gatewayPort: number;
  allowGitReleaseRestartSignal?: boolean;
  signal?: AbortSignal;
}): Promise<
  { status: "no-incumbent" | "changed" } | { status: "unverified"; incumbentPid?: number }
> {
  const signal = resolveCommandProcessSignal(params.signal);
  signal?.throwIfAborted();
  const readOwner = () => {
    try {
      return readGatewayOwnerLease({ env: params.serviceEnv, current: true });
    } catch {
      return null;
    }
  };
  const start = performance.now();
  const waitStartedAtMs = Date.now();
  let incumbent = readOwner();
  if (incumbent === undefined || incumbent?.state === "dead") {
    return { status: "no-incumbent" };
  }
  if (incumbent && incumbent.port !== params.gatewayPort) {
    return { status: "unverified" };
  }
  const signalAt = start + 35_000;
  let until = start + 90_000;
  let sentAt: number | undefined;
  let previousReceipt: string | undefined;
  let maySignal = params.allowGitReleaseRestartSignal === true;
  while (performance.now() < until) {
    await sleep(Math.min(1_000, until - performance.now()), signal);
    const current = readOwner();
    if (current === undefined || current?.state === "dead") {
      maySignal = false;
      continue;
    }
    if (!current || current.port !== params.gatewayPort) {
      continue;
    }
    if (!incumbent) {
      const predatesWait = [current.listeningAt, current.heartbeatAt].some(
        (at) => at !== undefined && at < waitStartedAtMs,
      );
      if (!predatesWait) {
        continue;
      }
      incumbent = current;
    }
    if (
      current.state === "live" &&
      current.owner !== incumbent.owner &&
      (current.pid !== incumbent.pid ||
        (current.startedAt !== null &&
          incumbent.startedAt !== null &&
          current.startedAt !== incumbent.startedAt))
    ) {
      return { status: "changed" };
    }
    const now = performance.now();
    if (
      current.state !== "live" ||
      current.pid !== incumbent.pid ||
      current.owner !== incumbent.owner ||
      (incumbent.startedAt !== null && current.startedAt !== incumbent.startedAt)
    ) {
      continue;
    }
    if (maySignal && sentAt === undefined && now >= signalAt) {
      signal?.throwIfAborted();
      previousReceipt = current.externalRestartReceipt;
      try {
        process.kill(incumbent.pid, "SIGUSR2");
      } catch {
        maySignal = false;
        continue;
      }
      sentAt = now;
    } else if (
      sentAt !== undefined &&
      current.externalRestartReceipt &&
      current.externalRestartReceipt !== previousReceipt
    ) {
      until =
        sentAt +
        resolveGatewayRestartDeferralTimeoutMs() +
        resolveTimeoutMs("gateway.restart-replacement", GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS);
    }
  }
  return incumbent
    ? { status: "unverified", incumbentPid: incumbent.pid }
    : { status: "unverified" };
}
