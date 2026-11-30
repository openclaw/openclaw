import fs from "node:fs/promises";
import path from "node:path";
import { sha256File } from "../infra/crypto-digest.js";
import { resolveProfileStateDir } from "./profile-utils.js";

const appEntry =
  /^([^/]+)\/lib\/node_modules\/openclaw\/(?:openclaw\.mjs|dist\/(?:entry|index)\.m?js)$/u;

async function isPhysicalFile(file: string, expected: string): Promise<boolean> {
  return (await fs.realpath(file)) === expected && (await fs.stat(file)).isFile();
}

export async function assertReplacementDoctorInstallation(
  args: readonly string[],
  capturedEntrypoint: string,
  env: NodeJS.ProcessEnv,
) {
  const mismatch = new Error("Replacement Doctor cannot verify the captured app runtime and CLI.");
  const home = env.HOME;
  const gateway = args.indexOf("gateway");
  const entry = args[gateway - 1];
  const bun = args[0];
  if (
    !home ||
    !path.isAbsolute(home) ||
    gateway < 2 ||
    !entry ||
    !bun ||
    !args
      .slice(1, gateway - 1)
      .every(
        (arg) =>
          arg === "--no-install" ||
          /^--(?:max-old-space-size(?:-percentage)?|max-heap-size)=/u.test(arg),
      )
  ) {
    throw mismatch;
  }
  const state = resolveProfileStateDir(
    env.OPENCLAW_PROFILE ?? "default",
    { HOME: home },
    () => home,
  );
  const builds = path.join(state, "runtime");
  const relative = path.relative(builds, entry);
  const build = appEntry.exec(relative)?.[1];
  if (
    !build ||
    [".", "..", "current", "previous", "service"].includes(build) ||
    build.includes(".partial-") ||
    entry !== path.join(builds, relative)
  ) {
    throw mismatch;
  }
  const physicalBuilds = path.join(await fs.realpath(home), path.basename(state), "runtime");
  const buildBun = path.join(builds, build, "bin/bun");
  const stableBun = path.join(builds, "service/bun");
  if (
    capturedEntrypoint !== path.join(physicalBuilds, relative) ||
    (bun !== buildBun && bun !== stableBun) ||
    !(await isPhysicalFile(buildBun, path.join(physicalBuilds, build, "bin/bun")))
  ) {
    throw mismatch;
  }
  await fs.access(bun, fs.constants.X_OK);
  if (bun === stableBun) {
    if (!(await isPhysicalFile(bun, path.join(physicalBuilds, "service/bun")))) {
      throw mismatch;
    }
    const [stableHash, buildHash] = await Promise.all([sha256File(bun), sha256File(buildBun)]);
    if (stableHash !== buildHash) {
      throw mismatch;
    }
  }
  if (!(await isPhysicalFile(entry, capturedEntrypoint))) {
    throw mismatch;
  }
}
