import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { GIT_RELEASE_LAUNCHER, servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { readBuiltGatewayBuildId, readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
import {
  resolveUpdateInstallationIdentity,
  updateInstallationMismatch,
} from "./installation-identity.js";
import { isManagedReleaseLauncher } from "./launcher.js";
import { readTrial } from "./store.js";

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
    if (!trial.buildId) {
      return null;
    }
  } else if (!trial.phase && selected) {
    const { readGitReleasePlacement } = await import("../infra/git-release.js");
    const { unserved } = await readGitReleasePlacement(selected);
    if (unserved && !unserved.selected) {
      const source = await fs.readFile(launcher, "utf8");
      if (!source.includes("// OpenClaw release launcher, written by openclaw update.")) {
        throw new Error("The saved Gateway launcher cannot activate this older pending update.");
      }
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
  if (!root?.startsWith(path.join(prefix, "releases") + path.sep)) {
    return null;
  }
  if (trial.buildId && (await readBuiltGatewayBuildId(root)) !== trial.buildId) {
    return null;
  }
  return readBuiltRuntimeCommit(root);
}

export async function prepareGitReinstall(params: {
  checkout: string;
  revision: string;
  owner: string;
  prefix: string;
  runtime: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}) {
  const { checkout, revision, owner, prefix, runtime, cwd, env } = params;
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const identity = await resolveUpdateInstallationIdentity(checkout);
  if (
    (await fs.realpath(servingGitReleaseSlot(prefix))) !== owner ||
    (await updateInstallationMismatch(identity, owner))
  ) {
    throw new Error("The saved Gateway release changed. Check the service and retry.");
  }
  const previous = await nextCommit(prefix, launcher, env);
  if (previous === revision) {
    return;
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
      return;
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
}
