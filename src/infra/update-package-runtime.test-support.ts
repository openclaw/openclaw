import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vitestWorkerRuntimeAssets } from "../../scripts/lib/package-root-modules.mts";
import { resolveSqliteSchemaAssetInputs } from "../../scripts/lib/sqlite-schema-assets.mts";
import { prepareCompiledSdkHost } from "../plugins/compiled-sdk-host.test-support.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";

let preparedHost: ReturnType<typeof prepareCompiledSdkHost> | undefined;

export function createUpdatePackageRuntime(makeRoot: (prefix: string) => string) {
  // Workers launched through the manifest are not literal imports of the finalizer.
  preparedHost ??= prepareCompiledSdkHost(Object.values(runtimeProcessEntrypoints));
  const root = preparedHost(makeRoot);
  assert(root, "Update package fixture requires a compiled worker generation");
  const worker = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.updateMigratedFinalize);
  const generation = fileURLToPath(new URL("../../", worker));
  for (const asset of vitestWorkerRuntimeAssets) {
    fs.copyFileSync(path.join(generation, asset), path.join(root, asset));
  }
  const schemaDir = path.join("dist", "assets", "sqlite-schema");
  fs.mkdirSync(path.join(root, schemaDir), { recursive: true });
  for (const source of resolveSqliteSchemaAssetInputs()) {
    const asset = path.join(schemaDir, path.basename(source));
    fs.copyFileSync(path.join(generation, asset), path.join(root, asset));
  }
  return { root, generation };
}
