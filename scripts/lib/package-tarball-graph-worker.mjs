import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { collectPackageDistImportErrors } from "./package-dist-imports.mjs";

const { files, root, rootManifest } = workerData;
const start = performance.now();
const errors = collectPackageDistImportErrors({
  files,
  readText(entry) {
    if (entry === "package.json") {
      return rootManifest;
    }
    const file = path.join(root, entry);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  },
});
parentPort.postMessage({ errors, durationMs: Math.round(performance.now() - start) }, []);
