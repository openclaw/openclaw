import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createSync, extractSync, listSync } from "tar";
import { readBoundedRegularFile } from "./lib/actions-artifact-archive.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  createVitestWorkerCache,
  retainVitestWorkerArtifacts,
} from "./lib/vitest-worker-cache.mts";

const cacheRoot = ".artifacts/vitest-worker-cache/run-cache-0";
const artifactRoot = ".artifacts/ci-vitest-worker-seed";
const maxArchiveBytes = 256 * 1024 * 1024;
const maxExpandedBytes = 512 * 1024 * 1024;
const maxEntries = 100_000;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function identity(root: string, env: NodeJS.ProcessEnv) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const sha = head.stdout?.trim();
  if (
    head.status !== 0 ||
    !/^[a-f0-9]{40}$/u.test(sha ?? "") ||
    sha !== env.CHECKOUT_SHA ||
    env.GITHUB_REPOSITORY !== "openclaw/openclaw" ||
    !/^[1-9]\d*$/u.test(env.GITHUB_RUN_ID ?? "") ||
    !/^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT ?? "") ||
    !/^blacksmith-(2|4|8|16|32)vcpu-ubuntu-2404$/u.test(env.WORKER_SEED_RUNNER ?? "")
  ) {
    throw new Error("Worker seed requires an exact checkout, workflow attempt and runner class");
  }
  return {
    version: 1,
    preset: "full",
    repository: env.GITHUB_REPOSITORY,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    sha,
    runner: env.WORKER_SEED_RUNNER,
    root: fs.realpathSync(root),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  };
}

function requireLocalParents(root: string, relative: string) {
  let directory = root;
  for (const part of relative.split("/")) {
    directory = path.join(directory, part);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) {
      throw new Error("Worker seed directory must not traverse a file or link");
    }
  }
}

export function packVitestWorkerSeed(root: string, env: NodeJS.ProcessEnv) {
  const inputs = identity(root, env);
  requireLocalParents(root, cacheRoot);
  for (const file of ["stamp.json", "outputs/manifest.json"]) {
    readBoundedRegularFile(path.join(root, cacheRoot, file), {
      maxBytes: 32 * 1024 * 1024,
      label: "Retained worker cache record",
    });
  }
  requireLocalParents(root, artifactRoot);
  const directory = path.join(root, artifactRoot);
  fs.mkdirSync(directory, { recursive: true });
  const archive = path.join(directory, "workers.tgz");
  let bytes = 0;
  let count = 0;
  createSync(
    {
      cwd: root,
      file: archive,
      gzip: { level: 1 },
      portable: true,
      filter(_name, stat) {
        bytes += stat.size;
        if (
          !(stat instanceof fs.Stats) ||
          (!stat.isFile() && !stat.isDirectory()) ||
          ++count > maxEntries ||
          bytes > maxExpandedBytes
        ) {
          throw new Error("Retained worker cache exceeds the regular-file transfer budget");
        }
        return true;
      },
    },
    [cacheRoot],
  );
  const packed = readBoundedRegularFile(archive, {
    maxBytes: maxArchiveBytes,
    label: "Worker seed archive",
  });
  gunzipSync(packed, { maxOutputLength: maxExpandedBytes });
  fs.writeFileSync(
    path.join(directory, "manifest.json"),
    JSON.stringify({ inputs, sha256: digest(packed) }),
  );
  console.log(`Packed full worker seed: ${count} entries, ${packed.length} bytes`);
}

export function restoreVitestWorkerSeed(root: string, env: NodeJS.ProcessEnv) {
  requireLocalParents(root, artifactRoot);
  const directory = path.join(root, artifactRoot);
  const manifest: unknown = JSON.parse(
    readBoundedRegularFile(path.join(directory, "manifest.json"), {
      maxBytes: 64 * 1024,
      label: "Worker seed manifest",
    }).toString("utf8"),
  );
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("inputs" in manifest) ||
    !("sha256" in manifest)
  ) {
    throw new Error("Invalid worker seed manifest");
  }
  if (JSON.stringify(manifest.inputs) !== JSON.stringify(identity(root, env))) {
    throw new Error("Worker seed does not match this checkout, attempt and runner");
  }
  const packed = readBoundedRegularFile(path.join(directory, "workers.tgz"), {
    maxBytes: maxArchiveBytes,
    label: "Worker seed archive",
  });
  if (digest(packed) !== manifest.sha256) {
    throw new Error("Worker seed archive digest does not match");
  }
  const input = gunzipSync(packed, { maxOutputLength: maxExpandedBytes });
  const tarInput = { input, strict: true, maxDecompressionRatio: 1 };
  const entries = new Set<string>();
  let bytes = 0;
  listSync({
    ...tarInput,
    onEntry(entry) {
      const name = entry.path.replace(/\/$/u, "");
      bytes += entry.size;
      if (
        path.posix.normalize(name) !== name ||
        name.includes("\\") ||
        (name !== cacheRoot && !name.startsWith(`${cacheRoot}/`)) ||
        !["File", "Directory"].includes(entry.type) ||
        entries.has(name) ||
        entries.size >= maxEntries ||
        bytes > maxExpandedBytes
      ) {
        throw new Error("Worker seed archive contains an invalid cache entry");
      }
      entries.add(name);
    },
  });
  if (
    !entries.has(`${cacheRoot}/stamp.json`) ||
    !entries.has(`${cacheRoot}/outputs/manifest.json`)
  ) {
    throw new Error("Worker seed archive is missing retained records");
  }
  if (fs.existsSync(path.join(root, cacheRoot, "stamp.json"))) {
    console.log("Keeping the existing protected worker cache for native validation");
    return false;
  }
  const staging = fs.mkdtempSync(path.join(directory, "restore-"));
  try {
    extractSync({ ...tarInput, cwd: staging });
    requireLocalParents(root, path.posix.dirname(cacheRoot));
    const target = path.join(root, cacheRoot);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(path.join(staging, cacheRoot), target);
    console.log(`Restored full worker seed: ${entries.size} entries; native validation pending`);
    return true;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function admitVitestWorkerSeed(root: string, env: NodeJS.ProcessEnv) {
  if (!restoreVitestWorkerSeed(root, env)) {
    return false;
  }
  const relative = ".artifacts/vitest-workers/run-cache-0";
  const directory = path.join(root, relative);
  let ownsDirectory = false;
  let accepted = false;
  try {
    requireLocalParents(root, path.posix.dirname(relative));
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.mkdirSync(directory, { mode: 0o700 });
    ownsDirectory = true;
    fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}\n');
    const cache = await createVitestWorkerCache(root, directory);
    const manifest = await cache?.restore();
    if (!manifest || !(await retainVitestWorkerArtifacts(root, directory, manifest))) {
      throw new Error(`Native worker seed validation failed: ${cache?.missReason ?? "retention"}`);
    }
    accepted = true;
    console.log("Validated shared full worker seed with the native cache owner");
    return true;
  } finally {
    if (ownsDirectory) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    if (!accepted) {
      fs.rmSync(path.join(root, cacheRoot), { recursive: true, force: true });
    }
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const root = fs.realpathSync(process.cwd());
  if (process.argv[2] === "pack") {
    packVitestWorkerSeed(root, process.env);
  } else if (process.argv[2] === "restore") {
    try {
      const environmentFile = process.env.GITHUB_ENV;
      if (!environmentFile) {
        throw new Error("Worker seed restore requires the job environment file");
      }
      if (await admitVitestWorkerSeed(root, process.env)) {
        fs.appendFileSync(environmentFile, "OPENCLAW_VITEST_WORKER_CACHE=1\n");
        if (process.env.GITHUB_OUTPUT) {
          fs.appendFileSync(process.env.GITHUB_OUTPUT, "restored=true\n");
        }
      }
    } catch (error) {
      console.warn(`Shared worker seed unavailable; compiling locally: ${String(error)}`);
    }
  } else {
    throw new Error("Choose pack or restore");
  }
}
