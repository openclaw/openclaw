import fs from "node:fs";
import path from "node:path";
import * as tar from "tar/raw";

export async function packToArchive(params: {
  pkgDir: string;
  outDir: string;
  outName: string;
  flatRoot?: boolean;
}) {
  const dest = path.join(params.outDir, params.outName);
  fs.rmSync(dest, { force: true });
  await tar.c(
    {
      gzip: true,
      file: dest,
      cwd: params.flatRoot ? params.pkgDir : path.dirname(params.pkgDir),
    },
    [params.flatRoot ? "." : path.basename(params.pkgDir)],
  );
  return dest;
}
