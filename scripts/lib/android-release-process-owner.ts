import { symlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { registerSealedRuntimeProcessEntrypoints } from "../../src/infra/runtime-process-url.js";
import { writeSealedRuntimeProcessFixture } from "../../src/test-utils/sealed-runtime-process-fixture.js";
import {
  getStandaloneRuntimeProcessOutputOptions,
  standaloneRuntimeProcessBuildEntries,
} from "./runtime-process-core-build-entries.mts";

export async function prepareAndroidGatewayProcessOwner(repo: string, root: string) {
  const outDir = path.join(root, "process-owner", "dist");
  await symlink(path.join(repo, "node_modules"), path.join(root, "node_modules"), "dir");
  const { build } = await import("tsdown");
  const buildWorker = async (name: string) => {
    const entry = standaloneRuntimeProcessBuildEntries[name];
    if (!entry) {
      throw new Error("gateway-process-owner-entry-missing");
    }
    await build({
      config: false,
      cwd: repo,
      entry: { [name]: entry },
      outDir,
      format: "esm",
      platform: "node",
      tsconfig: path.join(repo, "tsconfig.json"),
      dts: false,
      envPrefix: [],
      clean: false,
      outExtensions: () => ({ js: ".js" }),
      outputOptions: getStandaloneRuntimeProcessOutputOptions(name),
      logLevel: "warn",
    });
    return pathToFileURL(path.join(outDir, `${name}.js`));
  };
  // Retained Linux custody launches the outer relay before the native group anchor.
  const bootstrap = await writeSealedRuntimeProcessFixture(
    path.join(root, "process-owner", "sealed"),
    "serviceChildRelay",
    {
      serviceChildRelay: await buildWorker("process/supervisor/service-child-relay"),
      serviceChildGroupAnchor: await buildWorker("process/supervisor/service-child-group-anchor"),
    },
  );
  registerSealedRuntimeProcessEntrypoints("serviceChildRelay", bootstrap);
}
