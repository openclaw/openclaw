import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vitestWorkerRuntimeAssets } from "../../scripts/lib/package-root-modules.mts";
import {
  resolvePostgresSchemaAssetInputs,
  resolveSqliteSchemaAssetInputs,
} from "../../scripts/lib/sqlite-schema-assets.mts";
import { prepareCompiledSdkHost } from "../plugins/compiled-sdk-host.test-support.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";

let preparedHost: ReturnType<typeof prepareCompiledSdkHost> | undefined;

export function createUpdatePackageRuntime(makeRoot: (prefix: string) => string) {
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
  const postgresSchemaDir = path.join("dist", "assets", "postgres-schema");
  for (const source of resolvePostgresSchemaAssetInputs()) {
    const asset = path.join(postgresSchemaDir, path.basename(source));
    const generationAsset = path.join(generation, asset);
    if (fs.existsSync(generationAsset)) {
      fs.mkdirSync(path.join(root, postgresSchemaDir), { recursive: true });
      fs.copyFileSync(generationAsset, path.join(root, asset));
    }
  }
  return { root, generation };
}
