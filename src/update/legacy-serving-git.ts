import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { confirmGatewayReachable } from "../cli/daemon-cli/restart-health-probe.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceEntrypoint } from "../daemon/service-layout.js";
import type { SystemdServiceReadTarget } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { findSystemdGatewayScope } from "../daemon/systemd-scope.js";
import { hasErrnoCode } from "../infra/errno.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { readPackageReleaseIdentity } from "../infra/package-release-slot.js";
import { isPathInside } from "../infra/path-guards.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import {
  readBuiltRuntimeCommit,
  readGitRuntimeArtifactIdentity,
  readServingBuildVersion,
} from "../infra/update-git-runtime.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { resolveUpdateInstallationIdentity } from "./installation-identity.js";
import { preflight } from "./preflight.js";
import { runCheckRelease } from "./run.js";
import { resolvePrefix } from "./store.js";

export function requireRegistration(condition: unknown, reason: string): asserts condition {
  if (!condition) {
    throw new Error(`Cannot register the serving Git release: ${reason}.`);
  }
}

async function gitHead(root: string) {
  const result = await runCommandWithTimeout(["git", "-C", root, "rev-parse", "--verify", "HEAD"], {
    timeoutMs: 10000,
  });
  requireRegistration(
    result.code === 0 && /^[a-f0-9]{40}$/u.test(result.stdout.trim()),
    "unverified Git HEAD",
  );
  return result.stdout.trim();
}

async function readUserRuntime(env: NodeJS.ProcessEnv, target: SystemdServiceReadTarget) {
  const runtime = await resolveGatewayService().readRuntime(env, { systemdReadTarget: target });
  requireRegistration(
    runtime.systemd?.scope === "user" && runtime.systemd.unit === target.unitName,
    "expected the same systemd user unit",
  );
  return runtime;
}

// The old service starts dist directly. Neither checkout HEAD nor a file supplied by
// the operator establishes which build answered for this profile.
export async function observeServingGit(invokingRoot: string, env: NodeJS.ProcessEnv) {
  const service = resolveGatewayService();
  const target = await findSystemdGatewayScope(env, "user");
  requireRegistration(target?.scope === "user" && target.unitName, "expected a systemd user unit");
  const command = await service.readCommand(env, {
    requireEffective: true,
    systemdReadTarget: target,
  });
  const runtime = await readUserRuntime(env, target);
  const owner = await readActiveGatewayLockIdentity({
    env,
    requireInspection: true,
    timeoutMs: 10000,
  });
  requireRegistration(
    command &&
      owner?.ownerId &&
      owner.port &&
      owner.stateDir === resolveStateDir(env) &&
      runtime.status === "running" &&
      runtime.pid === owner.pid &&
      !runtime.inspectionFailure,
    "expected the active local Gateway service and its state owner",
  );
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  const entry = resolveServiceEntrypoint(command);
  requireRegistration(entry && path.isAbsolute(entry), "expected a direct service entry");
  const root = path.dirname(path.dirname(entry));
  const install = await resolveUpdateInstallationIdentity(invokingRoot, env);
  requireRegistration(
    entry === path.join(root, "dist", "index.js") &&
      !isPathInside(path.join(resolvePrefix(env), "releases"), root) &&
      "gitCommonDir" in install &&
      isDeepStrictEqual(await resolveUpdateInstallationIdentity(root, env), install) &&
      command.programArguments.includes("gateway") &&
      resolveStateDir(serviceEnv) === owner.stateDir &&
      resolveConfigPath(serviceEnv) === resolveConfigPath(env),
    "service, profile and invoking Git checkout must agree",
  );
  const identity = await readPackageReleaseIdentity(root);
  const { listeners } = await inspectPortUsage(owner.port);
  requireRegistration(
    listeners.length && listeners.every((l) => l.pid === owner.pid),
    "unverified Gateway listener",
  );
  const hello = await confirmGatewayReachable({
    port: owner.port,
    env,
    allowHttpVerification: false,
  });
  requireRegistration(
    hello.reachable &&
      hello.healthRpcVerified &&
      hello.gatewayBuildId &&
      hello.gatewayBuildId === identity.build &&
      hello.gatewayVersion &&
      hello.gatewayVersion === (await readServingBuildVersion(root)) &&
      hello.gatewayBootId,
    "authenticated Gateway build does not match the service",
  );
  const artifact = await readGitRuntimeArtifactIdentity(root);
  requireRegistration(
    artifact.commit && /^[a-f0-9]{40}$/u.test(artifact.commit),
    "missing serving commit",
  );
  return {
    root,
    install,
    target,
    command,
    identity,
    artifact,
    sha: artifact.commit,
    version: hello.gatewayVersion,
    build: hello.gatewayBuildId,
    boot: hello.gatewayBootId,
    owner,
  };
}

export type ServingGit = Awaited<ReturnType<typeof observeServingGit>>;

export async function verifyGitWorktrees(
  serving: ServingGit,
  release: string,
  legacy: string,
  env: NodeJS.ProcessEnv,
) {
  for (const root of [legacy, release]) {
    requireRegistration(
      isDeepStrictEqual(await resolveUpdateInstallationIdentity(root, env), serving.install) &&
        fs.lstatSync(path.join(root, ".git")).isFile() &&
        !fs.lstatSync(path.join(root, ".openclaw-launcher"), { throwIfNoEntry: false }),
      "both releases must be linked worktrees of the serving checkout",
    );
  }
  const candidate = await readPackageReleaseIdentity(release);
  requireRegistration(
    parsePackageOpenClawSchemaVersions(
      JSON.parse(fs.readFileSync(path.join(release, "package.json"), "utf8")),
    ),
    "missing release schema metadata",
  );
  for (const root of [release, serving.root]) {
    for (const name of ["index.js", "entry.js", "build-info.json"]) {
      const file = path.join(root, "dist", name);
      requireRegistration(
        fs.lstatSync(file).isFile() && fs.realpathSync(file) === file,
        "indirect or missing runtime entry",
      );
    }
  }
  requireRegistration(
    !fs.lstatSync(path.join(serving.root, ".openclaw-launcher"), { throwIfNoEntry: false }) &&
      !(
        fs.lstatSync(path.join(serving.root, ".git")).isDirectory() &&
        fs.lstatSync(path.join(serving.root, ".git/openclaw-launcher"), { throwIfNoEntry: false })
      ),
    "direct service already forwards to a launcher",
  );
  const old = await readBuiltRuntimeCommit(legacy);
  requireRegistration(
    old === (await gitHead(legacy)) && old !== serving.sha,
    "ambiguous trial commit",
  );
  requireRegistration(
    candidate.build === serving.build &&
      candidate.version === serving.version &&
      (await gitHead(release)) === serving.sha &&
      isDeepStrictEqual(await readGitRuntimeArtifactIdentity(release), serving.artifact),
    "release must contain the exact serving Git build",
  );
  const admission = await preflight({
    runningRoot: release,
    prefix: resolvePrefix(env),
    env,
    target: { kind: "git", checkout: release, sha: serving.sha, version: serving.version },
  });
  if (!admission.ok) {
    throw new Error(admission.message);
  }
  return candidate;
}

export async function checkServingLoader(release: string, env: NodeJS.ProcessEnv) {
  const check = await runCheckRelease(release, process.execPath, env, 180000);
  requireRegistration(check.ok, `serving release check failed: ${check.reason ?? "unknown"}`);
}

// Maintenance custody is intentionally non-waiting for live owners. Observe the
// operator's stop separately and never stop, restart or replace a service here.
export async function waitForServiceStop(
  serving: ServingGit,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const runtime = await readUserRuntime(env, serving.target);
    requireRegistration(
      !runtime.inspectionFailure && performance.now() < deadline,
      "unable to confirm service stop within the repair timeout",
    );
    if (runtime.status === "stopped" && runtime.state === "inactive" && !runtime.pid) {
      return;
    }
    requireRegistration(
      (runtime.status === "running" && runtime.pid === serving.owner.pid) ||
        (runtime.state === "deactivating" && (!runtime.pid || runtime.pid === serving.owner.pid)),
      "service owner changed during shutdown",
    );
    await sleep(250);
  }
}

export async function assertStoppedService(serving: ServingGit, env: NodeJS.ProcessEnv) {
  const service = resolveGatewayService();
  const runtime = await readUserRuntime(env, serving.target);
  requireRegistration(
    isDeepStrictEqual(
      await resolveUpdateInstallationIdentity(serving.root, env),
      serving.install,
    ) &&
      isDeepStrictEqual(await readPackageReleaseIdentity(serving.root), serving.identity) &&
      isDeepStrictEqual(await readGitRuntimeArtifactIdentity(serving.root), serving.artifact),
    "direct fallback changed",
  );
  requireRegistration(
    runtime.status === "stopped" &&
      runtime.state === "inactive" &&
      !runtime.pid &&
      !runtime.inspectionFailure &&
      isDeepStrictEqual(
        await service.readCommand(env, {
          requireEffective: true,
          systemdReadTarget: serving.target,
        }),
        serving.command,
      ),
    "the original service must be stopped, not replaced or restarting",
  );
}
// Legacy starts can change the link before acquiring state custody. Check again
// after fencing the entry, when no new start can read the old launcher.
export function assertNoLauncher() {
  requireRegistration(
    process.platform === "linux" && process.getuid?.() !== 0,
    "requires a Linux user service",
  );
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/u.test(pid) || Number(pid) === process.pid) {
      continue;
    }
    try {
      if (fs.statSync(`/proc/${pid}`).uid !== process.getuid?.()) {
        continue;
      }
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      requireRegistration(
        !argv.some((arg) => path.basename(arg) === GIT_RELEASE_LAUNCHER),
        "launcher in flight",
      );
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
}
