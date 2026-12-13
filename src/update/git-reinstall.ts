import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { satisfies } from "semver";
import type { DaemonStatus } from "../cli/daemon-cli/status.gather.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import {
  resolveOwnedManagedUpdateEnv,
  resolveServiceRefreshEnv,
  stripGatewayServiceMarkerEnv,
} from "../cli/update-cli/update-command-service-env.js";
import { resolveStateDir } from "../config/paths.js";
import { readLaunchAgentProgramArguments } from "../daemon/launchd.js";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { resolveRecordedDaemonRuntime } from "../daemon/runtime-paths.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { GIT_RELEASE_LAUNCHER, servingGitReleaseSlot } from "../infra/git-release-paths.js";
import {
  packageReleasePrefixOfRoot,
  readPackageReleaseSlotSync,
} from "../infra/package-release-slot-path.js";
import { readBuiltGatewayBuildId, readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
import {
  resolveUpdateInstallationIdentity,
  updateInstallationMismatch,
} from "./installation-identity.js";
import { isManagedReleaseLauncher } from "./launcher.js";
import { readTrial } from "./store.js";

async function readService(file: string | undefined) {
  if (!file) {
    return undefined;
  }
  const text = await fs.readFile(file, "utf8");
  if (!text) {
    return undefined;
  }
  const status: DaemonStatus = JSON.parse(text);
  return status.service;
}

function stopped(service: DaemonStatus["service"]) {
  return (
    service.loaded === false || (service.loaded === true && service.runtime?.status === "stopped")
  );
}

async function nextCommit(prefix: string, launcher: string, env: NodeJS.ProcessEnv) {
  const slot = servingGitReleaseSlot(prefix);
  const selected = readPackageReleaseSlotSync(slot);
  const trial = await readTrial(prefix);
  if (!trial || trial.phase === "rolled-back" || trial.phase === "committed") {
    return selected && readBuiltRuntimeCommit(selected.releaseRoot);
  }
  let root: string | undefined;
  if (trial.phase === "pending" && (await isManagedReleaseLauncher(launcher, env))) {
    root = await fs.realpath(path.resolve(prefix, trial.target));
    if (!root.startsWith(path.join(prefix, "releases") + path.sep) || !trial.buildId) {
      return null;
    }
  } else if (!trial.phase && selected) {
    const { readGitReleasePlacement } = await import("../infra/git-release.js");
    const { unserved } = await readGitReleasePlacement(selected);
    if (unserved && !unserved.selected) {
      root = unserved.root;
    } else if (
      trial.buildId &&
      trial.previous &&
      trial.target &&
      !trial.restoring &&
      trial.attempts < 2
    ) {
      const base = path.dirname(slot);
      if (path.resolve(base, trial.target) === path.resolve(base, selected.target)) {
        root = selected.releaseRoot;
      }
    }
  }
  if (!root || (trial.buildId && (await readBuiltGatewayBuildId(root)) !== trial.buildId)) {
    return null;
  }
  return readBuiltRuntimeCommit(root);
}

async function prepare() {
  const [checkout, beforeFile, currentFile, revision, dirty, invocationCwd] = process.argv.slice(2);
  if (!checkout || !currentFile || !revision) {
    throw new Error("Missing Git checkout, saved Gateway status or revision.");
  }
  const before = await readService(beforeFile);
  if (
    before &&
    (before.targetRole === "diagnostic-only" || (before.loaded === true && !stopped(before)))
  ) {
    return undefined;
  }
  const service = await readService(currentFile);
  if (!service || typeof service.loaded !== "boolean") {
    throw new Error(
      "Could not check which release the saved Gateway will start. Run openclaw gateway status --deep, then retry.",
    );
  }
  if (service.targetRole === "diagnostic-only" || !stopped(service) || !service.command) {
    return undefined;
  }
  let layout = service.layout;
  if (!layout?.packageRootReal && layout?.entrypoint?.endsWith(`/${GIT_RELEASE_LAUNCHER}`)) {
    const { summarizeGatewayServiceLayout } = await import("../daemon/service-layout.js");
    layout = await summarizeGatewayServiceLayout(service.command);
  }
  if (!layout?.packageRootReal) {
    throw new Error(
      "Could not find the release directory for the saved Gateway. Run openclaw gateway status --deep and check the saved command before retrying.",
    );
  }
  const { entrypoint: entry, packageRootReal: root } = layout;
  if (!entry) {
    return undefined;
  }
  const argv = service.command.programArguments;
  if (!argv.some((arg) => path.basename(arg) === GIT_RELEASE_LAUNCHER)) {
    const release = packageReleasePrefixOfRoot(root);
    return release &&
      path.basename(path.resolve(release, "../..")) === "git-install" &&
      entry.startsWith(root + path.sep) &&
      !(await updateInstallationMismatch(await resolveUpdateInstallationIdentity(checkout), root))
      ? "pinned"
      : undefined;
  }
  if (before?.layout?.packageRootReal && before.layout.packageRootReal !== root) {
    throw new Error(
      "The saved Gateway release changed. Check openclaw gateway status --deep and retry.",
    );
  }
  let runtime: string | undefined;
  const command = await readLaunchAgentProgramArguments(process.env, {
    requireEffective: true,
    allowMissingDefinition: true,
    onEffectiveExecutable: (value) => {
      runtime = value;
    },
  });
  if (
    !command ||
    !runtime ||
    !path.isAbsolute(runtime) ||
    command.sourcePath !== service.command.sourcePath ||
    !isDeepStrictEqual(command.programArguments, service.command.programArguments)
  ) {
    throw new Error(
      "The saved Gateway command changed. Check openclaw gateway status --deep and retry.",
    );
  }
  const args = [runtime, ...command.programArguments.slice(1)];
  const { position } = resolveRuntimeScriptPosition(args);
  if (typeof position !== "number") {
    return undefined;
  }
  const script = args[position];
  if (!script || path.basename(script) !== GIT_RELEASE_LAUNCHER) {
    return undefined;
  }
  const cwd = path.resolve("/", command.workingDirectory || ".");
  const launcher = await fs.realpath(path.resolve(cwd, script));
  const prefix = path.dirname(launcher);
  const slot = servingGitReleaseSlot(prefix);
  if (
    path.basename(prefix) !== "git-install" ||
    (await fs.realpath(slot)) !== root ||
    (await fs.realpath(path.dirname(path.dirname(entry)))) !== root ||
    (await updateInstallationMismatch(await resolveUpdateInstallationIdentity(checkout), root))
  ) {
    return undefined;
  }
  if (dirty === "dirty") {
    return "dirty";
  }
  const profile = parseCliProfileArgs([runtime, ...args.slice(position)]);
  if (!profile.ok) {
    throw new Error("Could not resolve the saved Gateway profile.");
  }
  const serviceEnv = resolveServiceRefreshEnv(mergeGatewayServiceEnv(process.env, command), cwd);
  const env = stripGatewayServiceMarkerEnv(
    resolveOwnedManagedUpdateEnv({
      serviceEnv,
      serviceDefinitionEnv: command.environment,
      invocationCwd,
    }),
  );
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env });
  }
  if ((await fs.realpath(resolveStateDir(env))) !== path.dirname(prefix)) {
    throw new Error(
      "Could not match the saved Gateway release to its state directory. Run openclaw gateway status --deep.",
    );
  }
  env.OPENCLAW_STATE_DIR = path.dirname(prefix);
  env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED = "1";
  const info = await resolveRecordedDaemonRuntime(runtime, env);
  const manifest: { engines?: { node?: string } } = JSON.parse(
    await fs.readFile(path.join(checkout, "package.json"), "utf8"),
  );
  if (
    info?.status !== "supported" ||
    (info.runtime === "node" &&
      manifest.engines?.node &&
      !satisfies(info.version ?? "", manifest.engines.node, { includePrerelease: true }))
  ) {
    throw new Error(
      `The saved Gateway cannot run this checkout with ${runtime}. Update its runtime and rerun the installer.`,
    );
  }
  const previous = await nextCommit(prefix, launcher, env);
  if (previous === revision) {
    return "current";
  }
  const rebuilt = path.join(checkout, "dist/entry.js");
  for (const updater of [rebuilt, launcher]) {
    const run = spawnSync(
      runtime,
      [updater, "update", "--sha", revision, "--no-restart", "--yes"],
      { cwd, env, encoding: "utf8" },
    );
    if (run.error) {
      throw run.error;
    }
    const next = await nextCommit(prefix, launcher, env);
    if (run.status === 0 && next === revision) {
      return "prepared";
    }
    const output = run.stdout + run.stderr;
    if (
      updater === rebuilt &&
      (run.status === 0
        ? next === previous
        : /--sha needs a checkout that tracks an upstream branch|unknown option ['"]?--sha/.test(
            output,
          ))
    ) {
      continue;
    }
    throw new Error(
      output +
        "\nCould not verify the requested Git revision and build for the next Gateway start. Run openclaw update status.",
    );
  }
  return undefined;
}

try {
  process.stdout.write((await prepare()) ?? "");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
