import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveLoadedCommitHash } from "../infra/git-commit.js";
import { gitReleaseSlot } from "../infra/git-release-paths.js";
import {
  packageReleaseGlobalRoot,
  readPackageReleaseSlotSync,
} from "../infra/package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  type PackageReleaseSlotCapture,
} from "../infra/package-release-slot.js";
import { readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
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

export class ServingReleaseError extends Error {
  constructor(
    readonly reason: "installation-mismatch" | "release-selection-mismatch",
    message: string,
  ) {
    super(message);
  }
}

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

async function readSchemas(root: string): Promise<OpenClawSchemaVersions | undefined> {
  return parsePackageOpenClawSchemaVersions(
    JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")),
  );
}

export async function readNestedGitSlot(prefix: string, restart = false) {
  const slot = path.join(packageReleaseGlobalRoot(prefix), "openclaw");
  const canonical = gitReleaseSlot(prefix);
  const entry = await fs.lstat(canonical).catch(ignoreMissingPath);
  const selected = readPackageReleaseSlotSync(entry ? canonical : slot);
  const link = entry && (await fs.readlink(slot).catch(() => ""));
  if (!selected || (entry && (!link || path.resolve(path.dirname(slot), link) !== canonical))) {
    return undefined;
  }
  const exists = (file: string) =>
    fs.lstat(path.join(selected.releaseRoot, file)).catch(ignoreMissingPath);
  return (await exists(".git")) && !(restart && (await exists("src/update/check-release.ts")))
    ? { canonical, nested: entry ? undefined : slot }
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
    throw new ServingReleaseError("installation-mismatch", mismatch);
  }
  if (trial && trialRoot !== capture.release.path) {
    throw new ServingReleaseError(
      "release-selection-mismatch",
      "The selected release disagrees with the trial. Repair the release selection before updating.",
    );
  }
  return {
    root: capture.release.path,
    version: capture.release.version,
    sha: await readBuiltRuntimeCommit(capture.release.path),
    schemas: await readSchemas(capture.release.path),
    selection: { slot, capture, sourceRollback: !selected },
  };
}

export async function verifyServingRelease(release: ServingRelease): Promise<void> {
  if (!release.selection) {
    return;
  }
  const actual = await capturePackageReleaseSlot(release.selection.slot);
  if (
    !isDeepStrictEqual(actual, release.selection.capture) ||
    (await readBuiltRuntimeCommit(release.root)) !== release.sha ||
    !isDeepStrictEqual(await readSchemas(release.root), release.schemas)
  ) {
    throw new Error(
      "The selected release changed during preparation. Its selection was left unchanged.",
    );
  }
}
