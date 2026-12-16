import fs from "node:fs/promises";
import path from "node:path";
import { assertGlobalUpdateOwner } from "../cli/update-cli/shared.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { readPackageReleaseIdentity } from "../infra/package-release-slot.js";
import { resolveGatewayUpdateRefusal } from "../infra/process-respawn.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import { preflight } from "./preflight.js";
import { preparePackage } from "./prepare-package.js";
import { assertNoLiveSlotSibling } from "./serving-release.js";
import { allocateStaging, publishStaging, readUpdateLock, resolvePrefix } from "./store.js";
import { resolveTarget, type UpdateTarget } from "./target.js";

type Preparation = { runningRoot: string; signal: AbortSignal; log: (message: string) => void };

const PREPARED = "prepared";
let latest: { version: string; done: Promise<void> } | undefined;

export async function prepareAhead(version: string, params: Preparation): Promise<void> {
  if (version === VERSION || latest?.version === version || resolveGatewayUpdateRefusal()) {
    return;
  }
  const done = Promise.allSettled([latest?.done]).then(() => stageRelease(version, params));
  latest = { version, done };
  await done;
}

async function readPrepared(prefix: string, version: string) {
  const dir = path.join(prefix, "releases", PREPARED);
  const releaseRoot = path.join(dir, "openclaw");
  const release = await readPackageReleaseIdentity(releaseRoot).catch(() => undefined);
  return release?.version === version && release.build
    ? ({ ok: true, path: dir, releaseRoot, version, buildId: release.build } as const)
    : undefined;
}

async function stageRelease(version: string, { runningRoot, signal, log }: Preparation) {
  const timeoutMs = AUTO_UPDATE_STEP_TIMEOUT_MS;
  await assertGlobalUpdateOwner({ root: runningRoot, installKind: "package", timeoutMs });
  const prefix = resolvePrefix();
  if (
    (await readPrepared(prefix, version)) ||
    !(await canWriteUpdatePackage(runningRoot, "package"))
  ) {
    return;
  }
  await assertNoLiveSlotSibling(path.join(prefix, "openclaw"), process.env);
  if ((await readUpdateLock(prefix))?.dead === false) {
    throw new Error("Another update is already running.");
  }
  for (const name of [PREPARED, `.staging-${PREPARED}`]) {
    await fs.rm(path.join(prefix, "releases", name), { recursive: true, force: true });
  }
  const target = await resolveTarget({ kind: "package", channel: "stable", tag: version, signal });
  const checked = await preflight({ target, runningRoot, prefix });
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  const staging = await allocateStaging({ id: PREPARED }, prefix);
  try {
    const prepared = await preparePackage({
      spec: `openclaw@${version}`,
      staging: staging.path,
      npm: resolveNpmCommand([]),
      node: process.execPath,
      timeoutMs,
      signal,
    });
    if (!prepared.ok) {
      throw new Error(prepared.stderrTail);
    }
    await publishStaging(staging);
    log(`OpenClaw ${version} is prepared for the update`);
  } finally {
    await fs.rm(staging.path, { recursive: true, force: true });
  }
}

export async function takePrepared(target: UpdateTarget, prefix: string, deadline: number) {
  if (target.kind !== "package" || target.spec !== `openclaw@${target.version}`) {
    return undefined;
  }
  const done = latest?.version === target.version ? latest.done : undefined;
  await awaitWithinDeadline(async () => await done?.catch(() => {}), deadline);
  return await readPrepared(prefix, target.version);
}
