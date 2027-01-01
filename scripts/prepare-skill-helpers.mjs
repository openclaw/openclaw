import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = "skills/model-usage/scripts/json-reader.mjs";

async function buildReader() {
  const result = await build({
    absWorkingDir: root,
    stdin: {
      contents: 'export { parseTree, getNodeValue } from "jsonc-parser";',
      resolveDir: root,
    },
    bundle: true,
    platform: "neutral",
    mainFields: ["module"],
    format: "esm",
    target: "node24",
    minify: true,
    legalComments: "eof",
    metafile: true,
    write: false,
  });
  const text = result.outputFiles[0].text;
  if (
    Object.values(result.metafile.outputs).some((entry) => entry.imports.length) ||
    text.includes("JSON.parse")
  ) {
    throw new Error(
      "The detached report reader must parse JSON without native parsing or external modules.",
    );
  }
  const license = await readFile(
    new URL("./LICENSE.md", import.meta.resolve("jsonc-parser/package.json")),
    "utf8",
  );
  return "/*! jsonc-parser\n" + license.trim() + "\n*/\n" + text;
}

async function prepare() {
  const check = process.argv[2] === "--check";
  if (process.argv.length > (check ? 3 : 2)) {
    throw new Error("Usage: prepare-skill-helpers.mjs [--check]");
  }
  const target = path.join(root, output);
  const next = await buildReader();
  const current = await readFile(target, "utf8").catch((/** @type {unknown} */ error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (next === current) {
    return;
  }
  if (check) {
    throw new Error(output + " is missing or stale. Run pnpm skills:helpers:gen.");
  }
  const scratch = path.join(root, ".tmp");
  await mkdir(scratch, { recursive: true });
  const stage = await mkdtemp(path.join(scratch, "skill-helpers-"));
  try {
    const staged = path.join(stage, path.basename(target));
    await writeFile(staged, next);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(staged, target);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

try {
  await prepare();
} catch (error) {
  console.error(error.message);
  console.error("[prepare-skill-helpers] FAILED (exit 1)");
  process.exitCode = 1;
}
