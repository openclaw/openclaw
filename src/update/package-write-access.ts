import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { resolveForwardingMarkers } from "../infra/update-npm-frontend.js";
import { resolvePrefix } from "./store.js";

export async function canWriteUpdatePackage(
  root: string,
  installKind: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const releases = path.join(await realpathOrResolve(resolvePrefix(env)), "releases");
  const real = await realpathOrResolve(root);
  if (installKind !== "package" || real.startsWith(releases + path.sep)) {
    return true;
  }
  try {
    const [marker] = resolveForwardingMarkers(root, env);
    const exists = await fs.stat(marker).catch(ignoreMissingPath);
    await fs.access(exists ? marker : root, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
