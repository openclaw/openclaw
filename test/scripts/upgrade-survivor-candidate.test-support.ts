import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packToArchive } from "../../src/plugins/test-helpers/archive-fixtures.js";

export function packUpgradeCandidate(
  root: string,
  outName: string,
  build: { version: string; buildId: string },
) {
  const pkgDir = join(root, "package");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "openclaw", version: build.version }),
  );
  writeFileSync(join(pkgDir, "dist/build-info.json"), JSON.stringify(build));
  return packToArchive({ pkgDir, outDir: root, outName });
}
