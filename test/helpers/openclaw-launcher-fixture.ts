import fs from "node:fs/promises";
import path from "node:path";
import { collectPackageRootModules } from "../../scripts/lib/package-root-modules.mts";

export const launcherFixtureModules = collectPackageRootModules([
  "openclaw.mjs",
  "runtime-process-bootstrap.generated.mjs",
]);

export async function stageLauncherFixture(root: string): Promise<void> {
  for (const name of launcherFixtureModules) {
    await fs.copyFile(path.resolve(name), path.join(root, name));
  }
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
}
