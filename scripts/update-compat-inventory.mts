#!/usr/bin/env node
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { extract as extractTar } from "tar/raw";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { resolveNpmJsonEntries, resolveNpmJsonString } from "./lib/npm-json-output.mts";
import { compareReleaseVersions, parseReleaseVersion } from "./lib/release-version.mjs";
import {
  parseUpdateCompatibilityInventory,
  recordUpdateCompatibilityRelease,
  readUpdateCompatibilityInventory,
  writeUpdateCompatibilityChunks,
  type UpdateCompatibilityInventory,
} from "./lib/update-compat-chunks.mts";
import { supportsUpdateSchemas } from "./lib/update-compat-contract.mjs";

const DEFAULT_OUTPUT = "scripts/lib/update-compat-inventory.json";
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const REGISTRY_DOWNLOAD_ATTEMPTS = 3;
const REGISTRY_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;

async function downloadRegistryTarball(url: URL, version: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= REGISTRY_DOWNLOAD_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimeout = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), REGISTRY_DOWNLOAD_IDLE_TIMEOUT_MS);
    };
    try {
      armIdleTimeout();
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      if (!response.body) {
        throw new Error("response body is missing");
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) {
        chunks.push(chunk);
        armIdleTimeout();
      }
      return Buffer.concat(chunks);
    } catch (error) {
      lastError = error;
      if (attempt === REGISTRY_DOWNLOAD_ATTEMPTS) {
        break;
      }
      console.warn(
        `Retrying openclaw@${version} registry tarball download after attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(idleTimer);
    }
  }
  throw new Error(
    `Failed to download openclaw@${version} tarball after ${REGISTRY_DOWNLOAD_ATTEMPTS} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    { cause: lastError },
  );
}

function npmView(packageName: string, field: string): unknown {
  return JSON.parse(
    childProcess.execFileSync("npm", ["view", packageName, field, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      shell: process.platform === "win32",
    }),
  );
}

function sortedReleases<T extends { version: string }>(releases: T[]): T[] {
  return releases.toSorted((left, right) => {
    const order = compareReleaseVersions(left.version, right.version);
    if (order === null) {
      throw new Error(`Invalid release version: ${left.version} or ${right.version}`);
    }
    return order;
  });
}

async function recordRegistryRelease(version: string) {
  if (parseReleaseVersion(version)?.version !== version) {
    throw new Error(`Invalid --registry-release ${version}; expected an exact release version`);
  }
  const integrity = resolveNpmJsonString(npmView(`openclaw@${version}`, "dist.integrity"));
  if (!INTEGRITY.test(integrity)) {
    throw new Error(`npm returned invalid SHA-512 integrity for openclaw@${version}`);
  }
  const tarball = resolveNpmJsonString(npmView(`openclaw@${version}`, "dist.tarball"));
  const url = new URL(tarball);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`npm returned unsupported tarball URL for openclaw@${version}`);
  }
  const archive = await downloadRegistryTarball(url, version);
  const actualIntegrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  if (actualIntegrity !== integrity) {
    throw new Error(`Registry tarball integrity mismatch for openclaw@${version}`);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `openclaw-update-compat-${version}-`));
  try {
    const archivePath = path.join(temp, "package.tgz");
    const packageDir = path.join(temp, "package");
    fs.writeFileSync(archivePath, archive);
    fs.mkdirSync(packageDir);
    await extractTar({ cwd: packageDir, file: archivePath, strip: 1 });
    const release = recordUpdateCompatibilityRelease({ packageDir, integrity });
    if (release.version !== version) {
      throw new Error(
        `Registry tarball identity mismatch for openclaw@${version}: received ${release.version}`,
      );
    }
    return release;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./=+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function checkRegistryCoverage(inventory: UpdateCompatibilityInventory, output: string): void {
  const entries = resolveNpmJsonEntries(npmView("openclaw", "dist-tags"));
  const tags = entries.length === 1 ? entries[0] : undefined;
  if (typeof tags !== "object" || tags === null || Array.isArray(tags)) {
    throw new Error("npm returned invalid OpenClaw dist-tags; expected latest and beta versions");
  }
  const taggedVersions: string[] = [];
  for (const tag of ["latest", "beta", "extended-stable"]) {
    const version: unknown = Reflect.get(tags, tag);
    if (tag === "extended-stable" && version === undefined) {
      continue;
    }
    if (typeof version !== "string" || parseReleaseVersion(version)?.version !== version) {
      throw new Error(`npm OpenClaw dist-tag ${tag} is missing or invalid`);
    }
    taggedVersions.push(version);
  }
  const target = JSON.parse(fs.readFileSync("package.json", "utf8")).openclaw?.schemaVersions;
  const missing = [...new Set(taggedVersions)].filter((version) => {
    if (inventory.releases.some((release) => release.version === version)) {
      return false;
    }
    const [schemas] = resolveNpmJsonEntries(
      npmView(`openclaw@${version}`, "openclaw.schemaVersions"),
    );
    const supported = supportsUpdateSchemas(schemas, target);
    if (!supported) {
      console.log(`Accounted unsupported first-hop source ${version}`);
    }
    return supported;
  });
  if (missing.length === 0) {
    return;
  }
  const command = ["pnpm update:compat:gen"];
  if (output !== DEFAULT_OUTPUT) {
    command.push(`--output ${shellArgument(output)}`);
  }
  for (const release of sortedReleases(missing.map((version) => ({ version })))) {
    command.push(`--registry-release ${shellArgument(release.version)}`);
  }
  throw new Error(
    [
      `Update compatibility inventory is missing current npm release versions: ${missing.join(", ")}.`,
      "Fetch, verify, and append the missing releases with:",
      command.join(" "),
    ].join("\n"),
  );
}

function compareInventory(baseline: string, output: string, budget?: number) {
  const qualified = readUpdateCompatibilityInventory(baseline);
  const proposal = readUpdateCompatibilityInventory(output);
  const historical = new Map(
    qualified.releases.map((row) => [row.version, new Set(row.chunks.map((chunk) => chunk.path))]),
  );
  const restored: string[] = [];
  for (const row of proposal.releases) {
    const paths = historical.get(row.version);
    if (!paths) {
      continue;
    }
    for (const chunk of row.chunks) {
      if (!paths.has(chunk.path)) {
        restored.push(`${row.version}: ${chunk.path}`);
      }
    }
  }
  const diff = childProcess.spawnSync(
    "git",
    ["diff", "--no-index", "--no-ext-diff", "--numstat", "--", baseline, output],
    { encoding: "utf8" },
  );
  if (diff.error || (diff.status !== 0 && diff.status !== 1)) {
    throw diff.error ?? new Error(`Cannot compare inventory: ${diff.stderr}`);
  }
  const counts = /^(\d+)\t(\d+)\t/u.exec(diff.stdout);
  if (diff.status === 1 && !counts) {
    throw new Error("Cannot count changed inventory lines");
  }
  const changed = counts ? Number(counts[1]) + Number(counts[2]) : 0;
  console.log(`Inventory: ${changed} changed lines; ${restored.length} new historical paths`);
  if (budget !== undefined && changed > budget) {
    console.warn(`Warning: ${changed} changed lines exceed budget ${budget}`);
  }
  if (restored.length) {
    throw new Error(
      `Paths absent from the qualified release rows:\n${restored.slice(0, 10).join("\n")}`,
    );
  }
}

async function runUpdateCompatibilityInventory(
  args: string[] = process.argv.slice(2),
): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      release: { type: "string", multiple: true },
      "registry-release": { type: "string", multiple: true },
      "expire-release": { type: "string", multiple: true },
      output: { type: "string", default: DEFAULT_OUTPUT },
      "compare-with": { type: "string" },
      "max-changed-lines": { type: "string" },
      check: { type: "boolean", default: false },
    },
  });
  const output = path.resolve(values.output);
  let inventory: UpdateCompatibilityInventory;
  const expired = new Set(values["expire-release"]);
  const appending = values.release?.length || values["registry-release"]?.length;
  if (values["compare-with"] !== undefined || values["max-changed-lines"] !== undefined) {
    const baseline = values["compare-with"];
    const limit = values["max-changed-lines"];
    if (
      !baseline ||
      (limit !== undefined && (!/^\d+$/u.test(limit) || !Number.isSafeInteger(Number(limit)))) ||
      appending ||
      expired.size ||
      values.check
    ) {
      throw new Error(
        "Use --compare-with <qualified-file> [--max-changed-lines <nonnegative integer>] separately from generation and --check",
      );
    }
    return compareInventory(
      path.resolve(baseline),
      output,
      limit === undefined ? undefined : Number(limit),
    );
  }
  if (expired.size && (appending || values.check)) {
    throw new Error("Use --expire-release separately from generation and --check");
  }
  if (appending || expired.size) {
    const recorded = fs.existsSync(output) ? readUpdateCompatibilityInventory(output).releases : [];
    for (const version of expired) {
      if (!recorded.some((row) => row.version === version)) {
        throw new Error(`Cannot expire ${version}: release not recorded`);
      }
    }
    const rejectRecorded = (version: string) => {
      if (!values.check && recorded.some((release) => release.version === version)) {
        throw new Error(
          `Update compatibility release ${version} already recorded; supply only missing versions`,
        );
      }
    };
    for (const version of values["registry-release"] ?? []) {
      rejectRecorded(version);
    }
    const localReleases = values.release?.map((release) => {
      const split = release.indexOf("=sha512-");
      if (split <= 0 || !INTEGRITY.test(release.slice(split + 1))) {
        throw new Error(
          `Invalid --release ${release}; expected <unpacked-dir>=<npm-dist.integrity>`,
        );
      }
      const row = recordUpdateCompatibilityRelease({
        packageDir: release.slice(0, split),
        integrity: release.slice(split + 1),
      });
      rejectRecorded(row.version);
      return row;
    });
    const registryReleases = await Promise.all(
      (values["registry-release"] ?? []).map(recordRegistryRelease),
    );
    const additions = sortedReleases([...(localReleases ?? []), ...registryReleases]);
    // Check the requested rows against the file, but validate bridges for the whole window.
    if (values.check) {
      const requested = parseUpdateCompatibilityInventory({
        schemaVersion: 1,
        releases: additions,
      });
      const expected = sortedReleases(
        recorded.filter((row) => additions.some(({ version }) => version === row.version)),
      );
      if (JSON.stringify(requested.releases) !== JSON.stringify(expected)) {
        throw new Error(`Stale update compatibility inventory: ${output}`);
      }
    }
    inventory = parseUpdateCompatibilityInventory({
      schemaVersion: 1,
      releases: values.check
        ? recorded
        : [...recorded.filter((row) => !expired.has(row.version)), ...additions],
    });
    const contents = `${JSON.stringify(inventory, null, 2)}\n`;
    if (values.check) {
      if (fs.readFileSync(output, "utf8") !== contents) {
        throw new Error(`Stale update compatibility inventory: ${output}`);
      }
    } else {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, contents);
    }
  } else if (values.check) {
    inventory = readUpdateCompatibilityInventory(output);
  } else {
    throw new Error(
      "Usage: pnpm update:compat:gen (--release <unpacked-dir>=<npm-dist.integrity> | --registry-release <version>) [...] [--output <file>] or pnpm update:compat:gen --expire-release <version> [...] or pnpm update:compat:check",
    );
  }
  if (values.check) {
    const distDir = path.resolve("dist");
    if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
      throw new Error("Run pnpm build before checking update compatibility: dist is missing");
    }
    writeUpdateCompatibilityChunks({
      distDir,
      sourceDir: process.cwd(),
      inventory,
      dryRun: true,
    });
    if (!values.release?.length && !values["registry-release"]?.length) {
      checkRegistryCoverage(inventory, values.output);
    }
  }
  console.log(
    `${values.check ? "Verified" : "Recorded"} update compatibility inventory: ${inventory.releases.map((release) => `${release.version} (${release.chunks.length} chunks)`).join(", ")}`,
  );
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  await runUpdateCompatibilityInventory();
}
