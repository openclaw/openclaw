import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertManagedGatewayArtifactPublication } from "../cli/update-cli/update-command-service-revalidation.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveLoadedCommitHash } from "../infra/git-commit.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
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

const SELECTION_RECOVERY =
  "See https://docs.openclaw.ai/install/updating/rollback-and-recovery#missing-or-inconsistent-release-selection for read-only checks and support steps.";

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

export function assertTrialIdle(trial: Trial | null) {
  if (trial?.phase === "trial" || trial?.phase === "restoring") {
    throw new UpdatePreMutationError(
      "update-running",
      "Another update is switching releases. Wait for the Gateway to finish starting, then update again.",
    );
  }
}

export function isTrialRetry(trial: Trial | null, sha?: string, sourceRollback = false) {
  return Boolean(sha && (trial?.phase === "pending" || sourceRollback));
}

export async function readReleaseSchemas(
  root: string,
): Promise<OpenClawSchemaVersions | undefined> {
  return parsePackageOpenClawSchemaVersions(
    JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")),
  );
}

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
  const slot = path.join(params.prefix, "openclaw");
  const selected = readPackageReleaseSlotSync(slot);
  if (!selected && !(selectsPrevious && trialRoot)) {
    if (trial !== null) {
      throw new UpdatePreMutationError(
        "release-selection-mismatch",
        `The release trial has no valid selected release. ${SELECTION_RECOVERY}`,
      );
    }
    return {
      root: await fs.realpath(params.runningRoot),
      version: params.runningVersion,
      sha: resolveLoadedCommitHash(),
      schemas: { state: OPENCLAW_STATE_SCHEMA_VERSION, agent: OPENCLAW_AGENT_SCHEMA_VERSION },
    };
  }
  const capture = await capturePackageReleaseSlot(slot).catch(ignoreMissingPath);
  if (
    capture?.kind !== "link" ||
    (selected
      ? capture.target !== selected.target || capture.release.path !== selected.releaseRoot
      : capture.release.path !== trialRoot) ||
    !capture.release.version
  ) {
    throw new UpdatePreMutationError(
      "release-selection-mismatch",
      `The selected release changed while the update was starting. ${SELECTION_RECOVERY}`,
    );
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
      `The selected release disagrees with the trial. ${SELECTION_RECOVERY}`,
    );
  }
  return {
    root: capture.release.path,
    version: capture.release.version,
    sha: await readBuiltRuntimeCommit(capture.release.path),
    schemas: await readReleaseSchemas(capture.release.path),
    selection: { slot, capture, sourceRollback: !selected },
  };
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
    (await readBuiltRuntimeCommit(release.root)) !== release.sha ||
    !isDeepStrictEqual(await readReleaseSchemas(release.root), release.schemas)
  ) {
    throw new Error(
      "The selected release changed during preparation. Its selection was left unchanged.",
    );
  }
}

export async function assertNoLiveSlotSibling(slot: string, env: NodeJS.ProcessEnv) {
  await assertManagedGatewayArtifactPublication({
    roots: [slot],
    selectedRoot: slot,
    env,
    timeoutMs: 10_000,
    assertCurrent: () => {},
    updateInstallKind: "unknown",
    shouldRestart: false,
  });
}
