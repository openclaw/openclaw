import { fileURLToPath } from "node:url";
import type { UserConfig } from "tsdown";
import { packageActivationRuntimeEntrypoint } from "../../src/infra/package-update-activation-runtime-assets.ts";
import {
  managedHandoffPostgresBridgeEntrypoint,
  managedHandoffRuntimeEntrypoint,
} from "../../src/infra/update-managed-service-handoff-runtime-assets.ts";
import { createFsSafeWindowsHelperAssetPlugin } from "./fs-safe-windows-helper-asset.mts";
import { createStateSchemaInlinePlugin } from "./state-schema-inline-plugin.mts";

export function createManagedHandoffBuildConfigs() {
  return [
    managedHandoffRuntimeEntrypoint,
    packageActivationRuntimeEntrypoint,
    managedHandoffPostgresBridgeEntrypoint,
  ].map((entry) => createSealedRecoveryBuildConfig(entry));
}

function createSealedRecoveryBuildConfig(entry: typeof managedHandoffRuntimeEntrypoint) {
  const identityReader = fileURLToPath(
    new URL("../../src/shared/freebsd-process-identity.ts", import.meta.url),
  );
  const nativeLoader = fileURLToPath(
    entry === managedHandoffRuntimeEntrypoint
      ? new URL("../../src/infra/update-managed-service-handoff-native-loader.ts", import.meta.url)
      : new URL("../../src/infra/package-update-activation-native-loader.ts", import.meta.url),
  );
  return {
    entry: {
      [entry.distWorkerPath.replace(/\.mjs$/u, "")]: fileURLToPath(
        new URL(`../../${entry.sourceModulePath}`, import.meta.url),
      ),
    },
    outDir: "dist",
    format: "esm",
    platform: "node",
    target: "node22",
    dts: false,
    envPrefix: [],
    define: { SEALED_RUNTIME_BUILD: "true" },
    plugins: [
      createFsSafeWindowsHelperAssetPlugin(),
      createStateSchemaInlinePlugin(),
      {
        name: "openclaw:managed-handoff-native-loader",
        resolveId(source, importer) {
          return source === "./freebsd-process-identity-native.ts" && importer === identityReader
            ? nativeLoader
            : null;
        },
      },
    ],
    deps: { alwaysBundle: () => true, onlyBundle: false },
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    minify: { codegen: true, compress: true, mangle: { keepNames: true } },
    shims: true,
    sourcemap: false,
  } satisfies UserConfig;
}
