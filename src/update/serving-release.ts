import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertManagedGatewayArtifactPublication } from "../cli/update-cli/update-command-service-revalidation.js";
import {
  findPinnedGatewayReleaseEntry,
  gatewayServiceCommandOverlapsPhysicalInstallation,
} from "../daemon/service-layout.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { gitCommitPrefixesMatch, resolveLoadedCommitHash } from "../infra/git-commit.js";
import { executeGitCommand } from "../infra/git-exec.js";
import { gitReleaseSlot, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import {
  packageReleaseGlobalRoot,
  readPackageReleaseSlotSync,
} from "../infra/package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  type PackageReleaseSlotCapture,
} from "../infra/package-release-slot.js";
import { readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import {
  resolveUpdateInstallationIdentity,
  updateInstallationMismatch,
} from "./installation-identity.js";
import type { Trial } from "./store.js";

export type ServingRelease = {
  root: string;
  version: string;
  sha: string | null;
  schemas: OpenClawSchemaVersions | undefined;
  selection?: {
    slot: string;
    capture: Extract<PackageReleaseSlotCapture, { kind: "link" }>;
    sourceRollback: boolean;
  };
};

export async function readReleaseSchemas(root: string) {
  return parsePackageOpenClawSchemaVersions(
    JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")),
  );
}

export async function inspectGitObject(root: string, sha: string, timeoutMs: number) {
  const args = ["cat-file", "--batch-check=%(objectname) %(objecttype)"];
  const result = await executeGitCommand(root, args, { input: `${sha}\n`, timeoutMs });
  return result.code === 0 ? result.stdout.trim().split(" ") : [];
}

export async function servingCommit(root: string) {
  const sha = await readBuiltRuntimeCommit(root);
  const nested = path.basename(path.dirname(root)) === "node_modules";
  if (!nested || !sha || sha.length === 40 || !/^[a-f0-9]{7,63}$/iu.test(sha)) {
    return sha;
  }
  const [commit, type] = await inspectGitObject(root, sha, 10_000);
  return type === "commit" && commit && gitCommitPrefixesMatch(commit, sha) ? commit : null;
}

export async function readNestedGitSlot(prefix: string, restart = false) {
  const slot = path.join(packageReleaseGlobalRoot(prefix), "openclaw");
  const nested = readPackageReleaseSlotSync(slot);
  if (!nested) {
    return undefined;
  }
  const canonical = gitReleaseSlot(prefix);
  const selected = readPackageReleaseSlotSync(canonical);
  const root = selected?.releaseRoot ?? (await fs.realpath(canonical).catch(ignoreMissingPath));
  if (root && root !== nested.releaseRoot) {
    const sha = selected && (await servingCommit(nested.releaseRoot));
    if (!sha || sha !== (await readBuiltRuntimeCommit(root))) {
      return undefined;
    }
  }
  const exists = (file: string) =>
    fs.lstat(path.join(root ?? nested.releaseRoot, file)).catch(ignoreMissingPath);
  return (await exists(".git")) && !(restart && (await exists("src/update/check-release.ts")))
    ? { nested: selected ? undefined : slot }
    : undefined;
}

export async function captureServingRelease(params: {
  runningRoot: string;
  runningVersion: string;
  prefix: string;
  trial: Trial | null;
  nestedSlot?: string;
  env: NodeJS.ProcessEnv;
}): Promise<ServingRelease> {
  const trial = params.trial;
  const selectsPrevious = trial?.phase === "pending" || trial?.phase === "rolled-back";
  const selectedTarget = selectsPrevious
    ? trial.previous
    : trial?.phase === "committed"
      ? trial.target
      : undefined;
  const trialRoot = selectedTarget
    ? await fs.realpath(path.resolve(params.prefix, selectedTarget)).catch(ignoreMissingPath)
    : undefined;
  const rollbackRoot = selectsPrevious ? trialRoot : undefined;
  const slot = params.nestedSlot ?? gitReleaseSlot(params.prefix);
  const selected = readPackageReleaseSlotSync(slot);
  if (!selected && !rollbackRoot && !params.nestedSlot) {
    if (trial !== null) {
      throw new Error(
        "The release trial has no valid selected release. Repair its selection before updating.",
      );
    }
    return {
      root: await fs.realpath(params.runningRoot),
      version: params.runningVersion,
      sha: resolveLoadedCommitHash(),
      schemas: { state: OPENCLAW_STATE_SCHEMA_VERSION, agent: OPENCLAW_AGENT_SCHEMA_VERSION },
    };
  }
  const capture = await capturePackageReleaseSlot(slot);
  if (
    capture.kind !== "link" ||
    (selected
      ? capture.target !== selected.target || capture.release.path !== selected.releaseRoot
      : capture.release.path !== rollbackRoot) ||
    !capture.release.version
  ) {
    throw new Error("The selected release changed while the update was starting.");
  }
  const mismatch = await updateInstallationMismatch(
    await resolveUpdateInstallationIdentity(params.runningRoot, params.env),
    capture.release.path,
    params.env,
  );
  if (mismatch) {
    throw new UpdatePreMutationError("installation-mismatch", mismatch);
  }
  if (trial && trialRoot !== capture.release.path) {
    throw new UpdatePreMutationError(
      "release-selection-mismatch",
      "The selected release disagrees with the trial. Repair the release selection before updating.",
    );
  }
  return {
    root: capture.release.path,
    version: capture.release.version,
    sha: await servingCommit(capture.release.path),
    schemas: await readReleaseSchemas(capture.release.path),
    selection: { slot, capture, sourceRollback: !selected },
  };
}

export async function assertNoLiveSlotSibling(slot: string, env: NodeJS.ProcessEnv) {
  const prefix = resolveGitReleasePrefix(env);
  const releases = path.join(prefix, "releases");
  const nested = path.join(packageReleaseGlobalRoot(prefix), "openclaw");
  await assertManagedGatewayArtifactPublication({
    roots: readPackageReleaseSlotSync(nested) ? [nested, gitReleaseSlot(prefix)] : [slot],
    env,
    timeoutMs: 10_000,
    assertCurrent: () => {},
    updateInstallKind: "unknown",
    shouldRestart: false,
    inspectOverlap: async (root, command) =>
      Boolean(command && (await findPinnedGatewayReleaseEntry(command, releases))) &&
      (await gatewayServiceCommandOverlapsPhysicalInstallation(root, command)),
  });
}

export async function verifyServingRelease(release: ServingRelease, env?: NodeJS.ProcessEnv) {
  if (!release.selection) {
    return;
  }
  if (env) {
    await assertNoLiveSlotSibling(release.selection.slot, env);
  }
  const actual = await capturePackageReleaseSlot(release.selection.slot);
  if (
    !isDeepStrictEqual(actual, release.selection.capture) ||
    (await servingCommit(release.root)) !== release.sha ||
    !isDeepStrictEqual(await readReleaseSchemas(release.root), release.schemas)
  ) {
    throw new Error(
      "The selected release changed during preparation. Its selection was left unchanged.",
    );
  }
}
