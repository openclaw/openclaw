import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  inspectManagedGatewayServiceBeforeUpdate,
  observedSystemdManagerUid,
} from "../cli/update-cli/update-command-service-plan.js";
import { createSelectedManagedGatewayConsumer } from "../cli/update-cli/update-command-service-revalidation.js";
import {
  describeManagedGatewayBinding,
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
  type ManagedGatewayBinding,
} from "../daemon/managed-gateway-bindings.js";
import {
  gatewayServiceCommandOverlapsPhysicalInstallation,
  summarizeGatewayServiceLayout,
} from "../daemon/service-layout.js";
import { isGatewayServiceStateLive } from "../daemon/service-runtime.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveLoadedCommitHash } from "../infra/git-commit.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  type PackageReleaseSlotCapture,
} from "../infra/package-release-slot.js";
import { isPathInside, normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import type { UpdateFailureFact } from "../infra/update-failure-facts.js";
import { readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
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

export function hasKnownServingBuild(
  serving: ServingRelease,
  owner?: { root: string; version: string | null },
): boolean {
  return (
    !owner ||
    Boolean(serving.selection && owner.root === serving.root && owner.version === serving.version)
  );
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
    ? await fs.realpath(path.resolve(params.prefix, selectedTarget)).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return undefined;
      })
    : undefined;
  const rollbackRoot = selectsPrevious ? trialRoot : undefined;
  const slot = path.join(params.prefix, "openclaw");
  const selected = readPackageReleaseSlotSync(slot);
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
    schemas: await readReleaseSchemas(capture.release.path),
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
    !isDeepStrictEqual(await readReleaseSchemas(release.root), release.schemas)
  ) {
    throw new Error(
      "The selected release changed during preparation. Its selection was left unchanged.",
    );
  }
}

export type LiveSiblingManagedGatewayConflict = {
  message: string;
  nextAction: string;
  failureFacts: readonly UpdateFailureFact[];
};

function normalizeComparisonPath(value: string): string {
  if (process.platform === "win32") {
    const unwrapped = value.startsWith("\\\\?\\")
      ? normalizeWindowsPathPreservingCase(value)
      : value;
    const resolved = /^[a-zA-Z]:[/\\]|^\\\\/.test(unwrapped)
      ? path.win32.resolve(unwrapped)
      : path.resolve(unwrapped);
    return resolved.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  }
  return path.resolve(value);
}

function pathMatchesRoot(root: string, candidate: string): boolean {
  if (process.platform === "win32") {
    const base = normalizeComparisonPath(root);
    const target = normalizeComparisonPath(candidate);
    return target === base || target.startsWith(`${base}/`);
  }
  return isPathInside(path.resolve(root), path.resolve(candidate));
}

async function managedGatewayOverlapsSlot(params: {
  slot: string;
  resolvedRoot?: string;
  launcher: string;
  launcherReal?: string;
  command: Parameters<typeof summarizeGatewayServiceLayout>[0];
}): Promise<boolean> {
  if (!params.command) {
    return false;
  }
  const layout = await summarizeGatewayServiceLayout(params.command);
  const candidates = [layout?.entrypoint, layout?.entrypointReal].filter((entry): entry is string =>
    Boolean(entry),
  );
  for (const entry of candidates) {
    const normalizedEntry = normalizeComparisonPath(entry);
    if (
      pathMatchesRoot(params.slot, entry) ||
      (params.resolvedRoot && pathMatchesRoot(params.resolvedRoot, entry)) ||
      normalizedEntry === normalizeComparisonPath(params.launcher) ||
      (params.launcherReal && normalizedEntry === normalizeComparisonPath(params.launcherReal))
    ) {
      return true;
    }
  }
  const roots = [params.slot, params.resolvedRoot].filter((root): root is string => Boolean(root));
  for (const root of new Set(roots)) {
    if ((await gatewayServiceCommandOverlapsPhysicalInstallation(root, params.command)) === true) {
      return true;
    }
  }
  return false;
}

export async function findLiveSiblingManagedGatewayForSlot(params: {
  slot: string;
  resolvedRoot?: string;
  prefix: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<LiveSiblingManagedGatewayConflict | undefined> {
  const bindings = await discoverManagedGatewayBindings(params.env);
  if (bindings.length === 0) {
    return undefined;
  }
  const launcher = path.join(params.prefix, "openclaw-launcher.mjs");
  const launcherReal = await fs.realpath(launcher).catch(() => undefined);
  const readBinding = (binding: ManagedGatewayBinding) =>
    readManagedGatewayBindingState(binding, { timeoutMs: params.timeoutMs }).catch(
      (error: unknown) => {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        return undefined;
      },
    );
  const selected = await readBinding({ env: params.env });
  const selectedConsumer = createSelectedManagedGatewayConsumer({
    ...(selected && isGatewayServiceStateLive(selected)
      ? {
          before: {
            serviceEnv: selected.env,
            servicePid: selected.runtime?.pid,
            serviceManagerUid: observedSystemdManagerUid(selected),
            serviceUpdateVerdict: await inspectManagedGatewayServiceBeforeUpdate({
              state: selected,
              root: params.resolvedRoot ?? params.slot,
              retainedCommand: true,
            }),
            running: true,
            stopped: false,
            inspected: true,
            runtimeInspected: true,
          },
          selectedState: selected,
        }
      : {}),
    timeoutMs: params.timeoutMs ?? 10_000,
    allowMatchingPid: true,
  });
  for (const binding of bindings) {
    const state = await readBinding(binding);
    if (!state || !isGatewayServiceStateLive(state)) {
      continue;
    }
    const overlaps = await managedGatewayOverlapsSlot({
      slot: params.slot,
      resolvedRoot: params.resolvedRoot,
      launcher,
      launcherReal,
      command: state.command,
    });
    if (!overlaps || (await selectedConsumer(binding, state))) {
      continue;
    }
    const description = describeManagedGatewayBinding(binding, state);
    const message = `${description} still uses this installation.`;
    const nextAction = "Stop that Gateway, retry the update, then start it again.";
    return {
      message,
      nextAction,
      failureFacts: [message, nextAction].map((detail) => ({
        check: "shared-install-gateway",
        code: "runtime-artifact-publication",
        message: detail,
      })),
    };
  }
  return undefined;
}
