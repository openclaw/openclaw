import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertManagedGatewayArtifactPublication } from "../cli/update-cli/update-command-service-revalidation.js";
import {
  findPinnedGatewayReleaseEntry,
  gatewayServiceCommandOverlapsPhysicalInstallation,
} from "../daemon/service-layout.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveLoadedCommitHash } from "../infra/git-commit.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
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

/** An updater can run from another worktree of the installation it prepares. */
export async function captureServingRelease(params: {
  runningRoot: string;
  runningVersion: string;
  prefix: string;
  trial: Trial | null;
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
  const slot = path.join(params.prefix, "openclaw");
  const selected = readPackageReleaseSlotSync(slot);
  // A first-conversion rollback can select its original source outside releases/.
  if (!selected && !rollbackRoot) {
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

export async function assertNoLiveSlotSibling(slot: string, env: NodeJS.ProcessEnv) {
  await assertManagedGatewayArtifactPublication({
    roots: [slot],
    env,
    timeoutMs: 10_000,
    assertCurrent: () => {},
    updateInstallKind: "unknown",
    shouldRestart: false,
    inspectOverlap: async (root, command) =>
      Boolean(
        command &&
        (await findPinnedGatewayReleaseEntry(command, path.join(root, "..", "releases"))),
      ) && (await gatewayServiceCommandOverlapsPhysicalInstallation(root, command)),
  });
}

/** Preserve the captured rollback target if another actor replaces the selected release. */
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
    (await readBuiltRuntimeCommit(release.root)) !== release.sha ||
    !isDeepStrictEqual(await readSchemas(release.root), release.schemas)
  ) {
    throw new Error(
      "The selected release changed during preparation. Its selection was left unchanged.",
    );
  }
}
