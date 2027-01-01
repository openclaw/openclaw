import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDir = path.join(root, "skills/skill-creator/scripts");
const output = path.join(outputDir, "skill-creator.mjs");
const check = process.argv[2] === "--check";

async function standaloneCli() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/skill-creator.mjs"],
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "node24",
    external: ["node:*"],
    minify: true,
    legalComments: "eof",
    metafile: true,
    write: false,
  });
  const yamlRoot = path.dirname(fileURLToPath(import.meta.resolve("yaml/package.json")));
  const zipRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.resolve("@zip.js/zip.js/lib/zip-core-writer.js"))),
    "..",
  );
  const notices = new Set(
    await Promise.all(
      [yamlRoot, zipRoot].map((dir) => readFile(path.join(dir, "LICENSE"), "utf8")),
    ),
  );
  for (const source of Object.keys(result.metafile.inputs).toSorted()) {
    const relative = path.relative(zipRoot, path.resolve(root, source));
    if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      continue;
    }
    const contents = await readFile(path.resolve(root, source), "utf8");
    const header = contents.match(/^\s*\/\*[\s\S]*?\*\//)?.[0]?.trim();
    if (header && /copyright|licen[cs]e/i.test(header)) {
      notices.add(header);
    }
  }
  const banner = [...notices]
    .map((notice) =>
      notice
        .trim()
        .split(/\r?\n/)
        .map((line) => "// " + line.trimEnd())
        .join("\n"),
    )
    .join("\n");
  return (
    "// Generated from scripts/skill-creator.mjs and pinned npm packages.\n" +
    banner +
    "\n" +
    result.outputFiles[0].text
  );
}

async function prepare() {
  if (process.argv.length > (check ? 3 : 2)) {
    throw new Error("Usage: prepare-skill-creator.mjs [--check]");
  }
  const next = await standaloneCli();
  const current = await readFile(output, "utf8").catch((/** @type {unknown} */ error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (current === next) {
    return;
  }
  if (check) {
    throw new Error(
      "The bundled skill-creator CLI is missing or stale. Run pnpm skills:creator:gen.",
    );
  }
  const scratch = path.join(root, ".tmp");
  await mkdir(scratch, { recursive: true });
  const staging = await mkdtemp(path.join(scratch, "skill-creator-"));
  try {
    const staged = path.join(staging, "skill-creator.mjs");
    await writeFile(staged, next);
    execFileSync(process.execPath, [staged, "validate", path.dirname(outputDir)], {
      stdio: "pipe",
    });
    await mkdir(outputDir, { recursive: true });
    await rename(staged, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

try {
  await prepare();
} catch (error) {
  console.error(error.message);
  console.error("[prepare-skill-creator] FAILED (exit 1)");
  process.exitCode = 1;
}
