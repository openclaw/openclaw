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
import { switchLink, writeTrial, type Trial } from "./store.js";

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
  const { prefix, trial } = params;
  const slot = path.join(prefix, "openclaw");
  const selected = readPackageReleaseSlotSync(slot);
  const finished = trial?.phase === "committed" || trial?.phase === "rolled-back";
  const canRevert = trial?.phase === "pending" || (trial?.phase === "rolled-back" && !selected);
  let rollbackRoot =
    canRevert && (await fs.realpath(path.resolve(prefix, trial.previous)).catch(ignoreMissingPath));
  if (canRevert && !rollbackRoot && !(await fs.stat(slot).catch(ignoreMissingPath))) {
    trial.previous = rollbackRoot = await fs.realpath(params.runningRoot);
    await fs.rm(slot, { force: true });
    await switchLink(trial.previous, prefix);
    await writeTrial(trial, prefix);
  }
  if (!selected && !trial) {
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
      : capture.release.path !== rollbackRoot) ||
    !capture.release.version
  ) {
    throw new Error("The selected release is missing or changed. Repair its selection and retry.");
  }
  const mismatch = await updateInstallationMismatch(
    await resolveUpdateInstallationIdentity(params.runningRoot, params.env),
    capture.release.path,
    params.env,
  );
  if (mismatch) {
    throw new UpdatePreMutationError("installation-mismatch", mismatch);
  }
  if (trial && !finished && rollbackRoot !== capture.release.path) {
    throw new UpdatePreMutationError(
      "release-selection-mismatch",
      "The selected release disagrees with the trial. Repair the release selection before updating.",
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
