import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const fsSafeRoot = path.dirname(require.resolve("@openclaw/fs-safe/package.json"));
const requireFromFsSafe = createRequire(path.join(fsSafeRoot, "package.json"));
const manifest = JSON.parse(fs.readFileSync(path.join(fsSafeRoot, "package.json"), "utf8")) as {
  optionalDependencies: Record<string, string>;
};

export function copyFsSafePackageFixture(packageRoot: string) {
  const dependencyRoot = path.join(packageRoot, "node_modules/@openclaw/fs-safe");
  fs.cpSync(fsSafeRoot, dependencyRoot, { recursive: true });
  const nativePackages: Array<{ name: string; root: string }> = [];
  for (const name of Object.keys(manifest.optionalDependencies)) {
    if (!name.startsWith("@openclaw/fs-safe-")) {
      continue;
    }
    let installed: string;
    try {
      installed = path.dirname(requireFromFsSafe.resolve(`${name}/package.json`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") {
        throw error;
      }
      continue;
    }
    const destination = path.join(dependencyRoot, "node_modules", name);
    fs.cpSync(installed, destination, { recursive: true });
    nativePackages.push({ name, root: destination });
  }
  return { dependencyRoot, nativePackages };
}

export async function copyCompiledFsSafeRuntimeFixture(generation: string, packageRoot: string) {
  const { collectRuntimeImportClosure } =
    await import("../../scripts/lib/runtime-import-closure.mts");
  const repoRoot = process.cwd();
  const entry = path.join(generation, "dist/plugin-sdk/file-access-runtime.js");
  const closure = collectRuntimeImportClosure(repoRoot, [entry], { includeDynamicImports: true });
  for (const file of closure) {
    const source = path.resolve(repoRoot, file);
    const relative = path.relative(generation, source);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Compiled fs-safe fixture dependency escaped its generation: ${file}`);
    }
    const destination = path.join(packageRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
  fs.writeFileSync(path.join(packageRoot, "package.json"), '{"type":"module"}');
  return copyFsSafePackageFixture(packageRoot);
}
