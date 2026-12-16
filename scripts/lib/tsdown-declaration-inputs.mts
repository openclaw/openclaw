import fs from "node:fs";
import path from "node:path";
import type { BuildContext } from "tsdown";
import { portableRelativePath } from "./build-artifact-cache.mts";
import { createDeclarationInputBoundary } from "./local-check-runtime.mts";

export type NativeDeclarationScratch = { stage: string; configFile: string };

const stagePrefix = (root: string) =>
  path.join(fs.realpathSync.native(root), ".artifacts/plugin-sdk-staging-");
const receiptPath = (output: string, name: string) =>
  path.join(output, "..", "compiler-inputs", `${name}.json`);

function declarationStage(root: string, output: string) {
  const stage = path.dirname(output);
  const prefix = stagePrefix(root);
  if (
    path.basename(output) !== "dist" ||
    path.dirname(stage) !== path.dirname(prefix) ||
    !stage.startsWith(prefix)
  ) {
    return undefined;
  }
  return stage;
}

export function requestDeclarationNativeScratch(output: string) {
  fs.mkdirSync(path.join(output, "..", "native"));
}

export function createDeclarationNativeScratch(root: string, output: string, configFile: string) {
  const group = declarationStage(root, output);
  if (!group) {
    return undefined;
  }
  const native = path.join(group, "native");
  if (!fs.existsSync(native)) {
    return undefined;
  }
  const stage = fs.mkdtempSync(path.join(native, "compile-"));
  const leaf = path.join(
    path.dirname(configFile),
    `${path.basename(group)}-${path.basename(stage)}.tsconfig.json`,
  );
  if (fs.existsSync(leaf)) {
    throw new Error(`Native declaration config already exists: ${leaf}`);
  }
  const receipt = path.join(stage, "config-path");
  fs.writeFileSync(`${receipt}.tmp`, portableRelativePath(root, leaf), {
    flag: "wx",
  });
  fs.renameSync(`${receipt}.tmp`, receipt);
  return { stage, configFile: leaf } satisfies NativeDeclarationScratch;
}

export function cleanupDeclarationNativeScratch(root: string, group: string) {
  const native = path.join(group, "native");
  if (!fs.existsSync(native)) {
    return;
  }
  const boundary = createDeclarationInputBoundary(root);
  for (const entry of fs.readdirSync(native, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("compile-")) {
      continue;
    }
    const stage = path.join(native, entry.name);
    const file = path.join(stage, "config-path");
    if (!fs.existsSync(file)) {
      continue;
    }
    const config = boundary.assert(boundary.resolve(fs.readFileSync(file, "utf8")));
    if (path.basename(config) !== `${path.basename(group)}-${entry.name}.tsconfig.json`) {
      throw new Error(`Invalid native declaration cleanup path: ${config}`);
    }
    fs.rmSync(config, { force: true });
  }
}

export function createDeclarationStage(root: string) {
  return fs.mkdtempSync(stagePrefix(root));
}

export function requestDeclarationInputs(output: string, name: string, roots: string[]) {
  const file = receiptPath(output, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ roots }), { flag: "wx" });
}

export function createDeclarationInputCapture(name: string) {
  return async ({ options }: BuildContext) => {
    const boundary = createDeclarationInputBoundary(options.cwd);
    const output = boundary.resolve(options.outDir);
    if (!declarationStage(boundary.root, output)) {
      return;
    }
    const file = receiptPath(output, name);
    if (!fs.existsSync(file)) {
      return;
    }
    const request: { roots: string[] } = JSON.parse(fs.readFileSync(file, "utf8"));
    const { readDeclarationBuildInputs } = await import("./tsdown-declaration-boundary.mts");
    const compilation = readDeclarationBuildInputs(options);
    if (request.roots.some((root) => !compilation.roots.has(boundary.resolve(root)))) {
      throw new Error(`Incomplete compiler membership for ${name}`);
    }
    const inputs = [...compilation.inputs]
      .map((input) => portableRelativePath(boundary.root, boundary.assert(input)))
      .toSorted();
    fs.writeFileSync(file, JSON.stringify({ ...request, inputs }));
  };
}

export function readDeclarationInputs(output: string, name: string) {
  const receipt: { roots: string[]; inputs?: unknown } = JSON.parse(
    fs.readFileSync(receiptPath(output, name), "utf8"),
  );
  if (
    !Array.isArray(receipt.inputs) ||
    (!receipt.inputs.length && receipt.roots.length > 0) ||
    !receipt.inputs.every((input): input is string => typeof input === "string")
  ) {
    throw new Error(`Missing successful compiler membership for ${name}`);
  }
  return receipt.inputs;
}
