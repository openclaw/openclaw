import { setTimeout as sleep } from "node:timers/promises";
import { readTrial } from "../update/store.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "./install-source-utils.js";
import { realpathOrResolve } from "./path-existence.js";
import { resolveForwardingMarkers } from "./update-npm-frontend.js";

type PackageUpdate = { tag?: string; timeoutMs?: number };

/** Whether a named profile is given the folder of this package, in any spelling. */
export async function appliesPackageFolder(root: string, tag?: string): Promise<boolean> {
  const [own] = resolveForwardingMarkers(root, process.env);
  const folder = tag?.startsWith("file:") && (await realpathOrResolve(tag.slice(5)));
  return (
    own !== resolveForwardingMarkers(root, {})[0] && folder === (await realpathOrResolve(root))
  );
}

/** Older releases write the shared marker for a package folder. Gives them an archive for a named profile, and attaches the package to the profile once its new release is due to start. */
export async function applyInstalledPackage<T>(
  root: string,
  { tag, timeoutMs }: PackageUpdate,
  update: (options: PackageUpdate) => Promise<T>,
  attach: () => Promise<void>,
): Promise<T> {
  if (!(await appliesPackageFolder(root, tag))) {
    return await update({ tag, timeoutMs });
  }
  const packMs = timeoutMs ?? 30 * 60_000;
  const deadline = Date.now() + packMs;
  return await withInstallWorkspace("openclaw-update-", async (cwd) => {
    const packed = await packNpmSpecToArchive({
      spec: `file:${await realpathOrResolve(root)}`,
      cwd,
      timeoutMs: packMs,
      workTimeoutMs: packMs,
    });
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        "The time limit was reached while npm packed the installed package. Nothing was changed. Run the update again with a longer --timeout.",
      );
    }
    if (!packed.ok) {
      throw new Error(packed.error);
    }
    const readRunId = async () => (await readTrial().catch(() => undefined))?.runId;
    const previous = await readRunId();
    const result = update({
      tag: `file:${packed.archivePath}`,
      timeoutMs: timeoutMs && remainingMs,
    });
    for (let ended = false; !ended;) {
      ended = await Promise.race([result.then(() => true), sleep(250, false)]);
      if (((await readRunId()) ?? previous) !== previous) {
        await attach();
        break;
      }
    }
    return await result;
  });
}
