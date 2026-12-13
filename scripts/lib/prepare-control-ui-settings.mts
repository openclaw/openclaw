import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export async function prepareControlUiSettings(
  repoRoot: string,
  scripts = path.resolve(import.meta.dirname, ".."),
  signal?: AbortSignal,
): Promise<void> {
  if (!fs.existsSync(path.join(repoRoot, "extensions"))) {
    return;
  }
  const { runDistArtifactChild }: typeof import("./dist-artifact-ownership.mts") = createRequire(
    import.meta.url,
  )(path.join(scripts, "lib/dist-artifact-ownership.mts"));
  const status = await runDistArtifactChild(
    repoRoot,
    path.join(scripts, "build-plugin-control-ui.mts"),
    ["--prepare-settings", repoRoot],
    { signal },
  );
  if (status !== 0) {
    throw new Error(`Control UI Settings preparation failed (exit ${status})`);
  }
}
