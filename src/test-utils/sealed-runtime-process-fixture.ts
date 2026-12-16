import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createSealedRuntimeProcessEntrypoints,
  registerSealedRuntimeProcessEntrypoints,
  resolveRuntimeProcessEntrypointUrl,
} from "../infra/runtime-process-url.js";
import { runtimeNeedsTypeScriptLoader } from "../infra/runtime-worker-url.js";

/** Give fixture workers the same filenames as a sealed deployment without replacing its resolver. */
export async function writeSealedRuntimeProcessFixture(
  directory: string,
  group: Parameters<typeof createSealedRuntimeProcessEntrypoints>[0],
  targets: Partial<Record<Parameters<typeof resolveRuntimeProcessEntrypointUrl>[0], URL>>,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const bootstrap = pathToFileURL(path.join(directory, "fixture.mjs")).href;
  for (const { name, url } of createSealedRuntimeProcessEntrypoints(group, bootstrap)) {
    const target = targets[name];
    if (!target) {
      continue;
    }
    const preload = runtimeNeedsTypeScriptLoader(fileURLToPath(target))
      ? `await import(${JSON.stringify(import.meta.resolve("tsx/esm"))});\n`
      : "";
    await writeFile(
      fileURLToPath(url),
      `${preload}await import(${JSON.stringify(target.href)});\n`,
    );
  }
  return bootstrap;
}

export async function registerBundledLinuxProcessOwnerFixture(directory: string): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  const bootstrap = pathToFileURL(path.join(directory, "fixture.mjs")).href;
  const anchor = createSealedRuntimeProcessEntrypoints("serviceChildRelay", bootstrap).find(
    ({ name }) => name === "serviceChildGroupAnchor",
  );
  if (!anchor) {
    throw new Error("Missing sealed service child group anchor.");
  }
  await symlink(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(directory, "node_modules"),
  );
  const { build } = await import("esbuild");
  await build({
    entryPoints: [fileURLToPath(resolveRuntimeProcessEntrypointUrl("serviceChildGroupAnchor"))],
    outfile: fileURLToPath(anchor.url),
    bundle: true,
    format: "esm",
    packages: "external",
    platform: "node",
  });
  registerSealedRuntimeProcessEntrypoints("serviceChildRelay", bootstrap);
}
