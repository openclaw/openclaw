import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = `Usage: node scripts/perf/sandbox-projection-fetch-fixture.mjs --output <new-directory>
  [--files 62000] [--file-bytes 19050] [--revisions 750] [--updates 1000]

Create a synthetic Git repository and three branch tips for sandbox-projection-fetch-measure.ts.
Use full option names for dimensions and ASCII decimal digits, with an optional + and internal underscores.
The default current tree occupies 1.1 GiB. fixture.json records the local fetch URL and revisions.`;
const remote = "https://github.com/example/projection.git";

function options() {
  const { values } = parseArgs({
    options: {
      output: { type: "string" },
      files: { type: "string", default: "62000" },
      "file-bytes": { type: "string", default: "19050" },
      revisions: { type: "string", default: "750" },
      updates: { type: "string", default: "1000" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  if (!values.output) {
    throw new Error("--output is required");
  }
  function dimension(key) {
    const raw = values[key].trim();
    const number = Number(raw.replaceAll("_", ""));
    if (!/^\+?\d+(?:_\d+)*$/u.test(raw) || !Number.isSafeInteger(number) || number < 1) {
      throw new Error(`--${key} must be a positive integer`);
    }
    return number;
  }
  const files = dimension("files");
  const updates = dimension("updates");
  const fileBytes = dimension("file-bytes");
  const revisions = dimension("revisions");
  if (updates > files || revisions < 3) {
    throw new Error("updates must not exceed files; at least three revisions are needed");
  }
  return { output: values.output, files, updates, fileBytes, revisions };
}

function* fastImportRecords({ files, updates, fileBytes, revisions }) {
  const fillerBlock = "export const syntheticFixture = 'workspace source only';\n".repeat(1024);
  function commit(ref, mark, message, parent) {
    return (
      `commit refs/heads/${ref}\nmark :${mark}\n` +
      `committer Synthetic fixture <fixture@example.invalid> ${1700000000 + mark} +0000\n` +
      `data ${message.length}\n${message}\n` +
      (parent === undefined ? "" : `from :${parent}\n`)
    );
  }
  function* file(index, revision, size) {
    const header = `// synthetic file ${index}, revision ${revision}\n`;
    const entropy = createHash("shake256", { outputLength: 768 }).update(header).digest("hex");
    const prefix = (header + entropy + "\n").slice(0, size);
    const directory = String(index % updates).padStart(4, "0");
    const name = String(index).padStart(5, "0");
    let chunk = `M 100644 inline src/d${directory}/file${name}.ts\ndata ${size}\n${prefix}`;
    let remaining = size - prefix.length;
    while (remaining > fillerBlock.length) {
      yield chunk + fillerBlock;
      chunk = "";
      remaining -= fillerBlock.length;
    }
    yield chunk + fillerBlock.slice(0, remaining) + "\n";
  }
  yield commit("main", 1, "initial synthetic source");
  for (let i = 0; i < files; i++) {
    yield* file(i, 0, fileBytes);
  }
  yield "\n";
  for (let revision = 1; revision <= revisions; revision++) {
    yield commit("main", revision + 1, `synthetic history ${revision}`);
    for (let i = 0; i < updates; i++) {
      yield* file(i, revision, 1536);
    }
    yield "\n";
    if (revision % 100 === 0) {
      console.log(`streamed ${revision}/${revisions} history commits`);
    }
  }
  yield commit("main", revisions + 2, "selected projection base");
  for (let i = 0; i < updates; i++) {
    yield* file(i, revisions + 1, fileBytes);
  }
  yield "\n";
  const branchParentMarks = [
    Math.floor(revisions / 3) + 1,
    Math.floor((2 * revisions) / 3) + 1,
    revisions + 1,
  ];
  for (const [i, parent] of branchParentMarks.entries()) {
    yield commit(`pr-${i + 1}`, revisions + 3 + i, `synthetic PR ${i + 1}`, parent);
    yield* file(i, revisions + 2 + i, fileBytes);
    yield "\n";
  }
  yield "done\n";
}

async function prepare(args) {
  let output = args.output;
  while (path.basename(output) === ".") {
    const parent = path.dirname(output);
    if (parent === output) {
      break;
    }
    output = parent;
  }
  mkdirSync(path.dirname(output), { recursive: true });
  mkdirSync(output);
  const root = realpathSync.native(output);
  const source = path.join(root, "source");
  mkdirSync(source);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...argv) =>
    execFileSync("git", ["-C", source, ...argv], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim();
  const started = performance.now();
  git("init", "--quiet", "-b", "main");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "remote.origin.url", remote);
  git("config", "gc.auto", "0");
  git("config", "maintenance.auto", "false");
  git("config", "pack.threads", "1");
  const logPath = path.join(root, "fast-import.log");
  const log = openSync(logPath, "w");
  try {
    const child = spawn("git", ["-C", source, "fast-import", "--quiet"], {
      env,
      stdio: ["pipe", log, log],
    });
    const [input, exit] = await Promise.allSettled([
      pipeline(fastImportRecords(args), child.stdin),
      once(child, "close"),
    ]);
    if (exit.status === "rejected") {
      throw exit.reason;
    }
    const [code, signal] = exit.value;
    if (code !== 0) {
      throw new Error(`fast-import failed (${signal ?? code}); inspect ${logPath}`);
    }
    if (input.status === "rejected") {
      throw input.reason;
    }
  } finally {
    closeSync(log);
  }
  git("checkout", "--quiet", "main");
  git("read-tree", "--reset", "-u", "HEAD");
  const fetchUrl = pathToFileURL(source);
  if (process.platform !== "win32") {
    fetchUrl.pathname = fetchUrl.pathname.replace(
      /[^a-zA-Z0-9%/_.~-]/gu,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  }
  const report = {
    source,
    base: git("rev-parse", "main"),
    heads: [1, 2, 3].map((n) => git("rev-parse", `pr-${n}`)),
    remote,
    insteadOf: fetchUrl.href,
    files: args.files,
    currentTreeBytes: args.files * args.fileBytes,
    historyRevisions: args.revisions,
    updatedPathsPerRevision: args.updates,
    gitCountObjects: git("count-objects", "-v"),
    elapsedSeconds: (performance.now() - started) / 1000,
  };
  const json = JSON.stringify(report, null, 2);
  writeFileSync(path.join(root, "fixture.json"), json + "\n");
  console.log(json);
}

let args;
try {
  args = options();
} catch (error) {
  console.error(error.message, "\n" + usage);
  console.error("[sandbox-projection-fetch-fixture] FAILED (exit 2)");
  process.exit(2);
}
try {
  await prepare(args);
} catch (error) {
  console.error(error.message);
  console.error("[sandbox-projection-fetch-fixture] FAILED (exit 1)");
  process.exitCode = 1;
}
