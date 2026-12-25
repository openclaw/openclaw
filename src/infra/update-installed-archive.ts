import { setTimeout as sleep } from "node:timers/promises";
import { readTrial } from "../update/store.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "./install-source-utils.js";
import { realpathOrResolve } from "./path-existence.js";
import { resolveForwardingMarkers } from "./update-npm-frontend.js";

/** Older releases write the shared marker for a package folder. Gives them an archive for a named profile, and attaches the package to the profile once its new release is due to start. */
export async function applyInstalledPackage<T>(
  params: { root: string; tag?: string; timeoutMs: number; attach: () => Promise<void> },
  update: (tag?: string) => Promise<T>,
): Promise<T> {
  const { root, tag, timeoutMs } = params;
  const [own] = resolveForwardingMarkers(root, process.env);
  const folder = await realpathOrResolve(root);
  const target = tag?.startsWith("file:") && (await realpathOrResolve(tag.slice(5)));
  if (own === resolveForwardingMarkers(root, {})[0] || target !== folder) {
    return await update(tag);
  }
  return await withInstallWorkspace("openclaw-update-", async (cwd) => {
    const packed = await packNpmSpecToArchive({
      spec: `file:${folder}`,
      cwd,
      timeoutMs,
      workTimeoutMs: timeoutMs,
    });
    if (!packed.ok) {
      throw new Error(packed.error);
    }
    const readRunId = async () => (await readTrial().catch(() => undefined))?.runId;
    const previous = await readRunId();
    const result = update(`file:${packed.archivePath}`);
    for (let ended = false; !ended;) {
      ended = await Promise.race([result.then(() => true), sleep(250, false)]);
      if (((await readRunId()) ?? previous) !== previous) {
        await params.attach();
        break;
      }
    }
    return await result;
  });
}
