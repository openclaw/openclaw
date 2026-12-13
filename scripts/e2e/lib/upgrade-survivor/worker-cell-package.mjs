import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const baselineVersion = "2026.9.4";
const baselineCommit = "3a9d69db306cd7f081e06254cb89c4bcc14a7107";
const baselineUrl = "https://registry.npmjs.org/openclaw/-/openclaw-2026.9.4.tgz";
const baselineIntegrity =
  "sha512-lTQpEEe1Xm3u2PCHaPEr+vP8paGk1vLdHuzdItsNToaLI6hAqRVvgJYg+GxukJhETJp4tPy/S1Gftl4KuB8n7A==";

function hash(bytes, algorithm = "sha256", encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

// Verification runs next to the resident Gateway. Do not retain the full archive
// or individual dist assets in memory while hashing them.
const digestBuffer = Buffer.allocUnsafe(64 * 1024);

function hashFile(file, ...algorithms) {
  const hashes = algorithms.map((algorithm) => createHash(algorithm));
  const fd = fs.openSync(file, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, digestBuffer)) > 0) {
      const chunk = digestBuffer.subarray(0, count);
      for (const digest of hashes) {
        digest.update(chunk);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return hashes;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function residentPackageManifestBytes(packedBytes) {
  const manifest = JSON.parse(packedBytes.toString());
  // src/update/prepare-package.ts:115-128 removes these development-only fields.
  delete manifest.devDependencies;
  if (manifest.scripts) {
    delete manifest.scripts.prepare;
  }
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
}

// npm owns dependency reification. Compare the immutable application payload,
// including its complete dist inventory, separately from installed node_modules.
export function readWorkerCellPackageIdentity(packageRoot) {
  /** @type {Record<string, { symlink: string, sha256?: never } | { sha256: string, size: number }>} */
  const files = {};
  const visit = (relative) => {
    const file = path.join(packageRoot, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      files[relative] = { symlink: fs.readlinkSync(file) };
    } else if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).toSorted((a, b) => a.localeCompare(b))) {
        visit(path.posix.join(relative, name));
      }
    } else {
      assert(stat.isFile(), `Unsupported package entry: ${relative}`);
      files[relative] = { sha256: hashFile(file, "sha256")[0].digest("hex"), size: stat.size };
    }
  };
  for (const relative of ["package.json", "openclaw.mjs", "dist"]) {
    visit(relative);
  }
  const manifest = readJson(path.join(packageRoot, "package.json"));
  assert.equal(manifest.name, "openclaw");
  const buildInfo = readJson(path.join(packageRoot, "dist/build-info.json"));
  assert.equal(buildInfo.version, manifest.version);
  assert.match(buildInfo.commit, /^[a-f0-9]{40}$/u);
  return { version: manifest.version, buildInfo, files };
}

export function assertWorkerCellPackageIdentity(actual, expected) {
  assert.deepEqual(
    actual,
    expected,
    "Installed application payload differs from the frozen tarball",
  );
}

export function resolveWorkerCellExport(source, name) {
  const matches = [];
  for (const block of source.matchAll(/export\s*\{([^}]+)\}\s*;/gu)) {
    for (const specifier of block[1].split(",")) {
      const parts = specifier.trim().split(/\s+as\s+/u);
      if (parts[0] === name && parts.length <= 2) {
        matches.push(parts[1] ?? parts[0]);
      }
    }
  }
  assert(matches.length <= 1, `Ambiguous compiled export ${name}`);
  return matches[0];
}

/** Generated forwarding entries can share the defining owner's filename prefix. */
export async function resolveWorkerCellFunctionBinding(
  identity,
  packageRoot,
  prefix,
  symbol,
  parser,
) {
  const ts = await import("typescript/ast");
  const root = fs.realpathSync(packageRoot);
  const sources = [];
  for (const relative of Object.keys(identity.files)) {
    const name = path.posix.basename(relative);
    if (
      path.posix.dirname(relative) !== "dist" ||
      !name.startsWith(`${prefix}-`) ||
      !name.endsWith(".mjs")
    ) {
      continue;
    }
    const file = path.join(root, relative);
    assert.equal(fs.realpathSync(file), file, `Owner must be a regular package path: ${relative}`);
    assert(fs.lstatSync(file).isFile());
    const bytes = fs.readFileSync(file);
    const expectedHash = identity.files[relative].sha256;
    assert.equal(hash(bytes), expectedHash, `Package owner changed: ${relative}`);
    sources.push({ fileName: file, text: bytes.toString("utf8"), name, expectedHash });
  }
  const sourceFiles = parser.parseSourceFiles(sources);
  const resolveFunctionExport = (sourceFile) => {
    assert.equal(
      parser.getSyntacticDiagnostics(sourceFile.fileName).length,
      0,
      `Cannot parse package owner: ${sourceFile.fileName}`,
    );
    const definitions = sourceFile.statements.filter(
      (entry) => ts.isFunctionDeclaration(entry) && entry.name?.text === symbol && entry.body,
    );
    if (definitions.length === 0) {
      return undefined;
    }
    assert.equal(definitions.length, 1, `Ambiguous local definition: ${symbol}`);
    return resolveWorkerCellExport(sourceFile.text, symbol);
  };
  const matches = [];
  for (const [index, sourceFile] of sourceFiles.entries()) {
    if (resolveFunctionExport(sourceFile)) {
      const { name, expectedHash } = sources[index];
      matches.push([name, symbol, expectedHash]);
    }
  }
  assert.equal(matches.length, 1, `Expected one installed defining ${prefix} owner`);
  return matches[0];
}

function inspectTarball(tarball, runtimeRoot) {
  const [sha256Hash, sha512Hash] = hashFile(tarball, "sha256", "sha512");
  const sha256 = sha256Hash.digest("hex");
  const integrity = `sha512-${sha512Hash.digest("base64")}`;
  const scratch = fs.mkdtempSync(path.join(runtimeRoot, "package-identity-"));
  try {
    execFileSync(
      "tar",
      [
        "-xzf",
        tarball,
        "-C",
        scratch,
        "package/package.json",
        "package/openclaw.mjs",
        "package/dist",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    return { sha256, integrity, ...readWorkerCellPackageIdentity(path.join(scratch, "package")) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const [mode, packageRoot, candidateTarball, baselineIdentityPath] = process.argv.slice(2);
  const artifacts = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT;
  const runtimeRoot = process.env.OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT;
  assert(artifacts && runtimeRoot && packageRoot, "Missing isolated worker-cell paths");
  if (mode === "baseline") {
    const installedVersion = readJson(path.join(packageRoot, "package.json")).version;
    const currentCronBaseline =
      process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO === "cron-owner-doctor" &&
      installedVersion === "2026.9.7";
    const published = currentCronBaseline
      ? {
          version: "2026.9.7",
          url: "https://registry.npmjs.org/openclaw/-/openclaw-2026.9.7.tgz",
          integrity:
            "sha512-/8N2LnfTFQPvnZizi8qKSFfnLQaPvSG3Cb4xo1YV7b4JhYiUc43ZNRpXJ01bWghLK0Ezk3HVeo/DGHcIRQwRWA==",
        }
      : { version: baselineVersion, url: baselineUrl, integrity: baselineIntegrity };
    const response = await fetch(published.url);
    assert(response.ok, `Published baseline download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(`sha512-${hash(bytes, "sha512", "base64")}`, published.integrity);
    const tarball = path.join(runtimeRoot, "published-driver.tgz");
    fs.writeFileSync(tarball, bytes, { flag: "wx" });
    const expected = inspectTarball(tarball, runtimeRoot);
    assert.equal(expected.version, published.version);
    if (!currentCronBaseline) {
      assert.equal(expected.buildInfo.commit, baselineCommit);
    }
    const actual = readWorkerCellPackageIdentity(packageRoot);
    assertWorkerCellPackageIdentity(actual, {
      version: expected.version,
      buildInfo: expected.buildInfo,
      files: expected.files,
    });
    writeJson(path.join(artifacts, "baseline-package-identity.json"), {
      url: published.url,
      cli: fs.realpathSync(path.join(packageRoot, "openclaw.mjs")),
      ...expected,
    });
  } else if (mode === "candidate") {
    assert(candidateTarball, "Missing frozen candidate tarball");
    const expected = inspectTarball(candidateTarball, runtimeRoot);
    assert.equal(
      expected.buildInfo.commit,
      process.env.OPENCLAW_DOCKER_E2E_SELECTED_SHA,
      "Candidate build commit must equal the selected source SHA",
    );
    // Only audited baseline flows produce this receipt; generic survivor flows
    // verify the selected source and installed payload without a baseline audit.
    if (baselineIdentityPath) {
      const baseline = readJson(baselineIdentityPath);
      assert.notEqual(
        expected.buildInfo.commit,
        baseline.buildInfo.commit,
        "Candidate still contains published bytes",
      );
    }
    writeJson(path.join(artifacts, "candidate-package-identity.json"), expected);
  } else if (mode === "installed" || mode === "installed-resident") {
    const expected = readJson(path.join(artifacts, "candidate-package-identity.json"));
    let tarballSha256;
    try {
      tarballSha256 = hashFile(candidateTarball, "sha256")[0].digest("hex");
    } catch (cause) {
      throw new Error("Candidate tarball changed: cannot read the frozen tarball", { cause });
    }
    assert.equal(tarballSha256, expected.sha256, "Candidate tarball changed");
    let actual;
    try {
      actual = readWorkerCellPackageIdentity(packageRoot);
    } catch (cause) {
      throw new Error(
        "Installed application payload differs from the frozen tarball: cannot read the installed package",
        { cause },
      );
    }
    const expectedFiles = { ...expected.files };
    if (
      mode === "installed-resident" &&
      actual.files["package.json"].sha256 !== expectedFiles["package.json"].sha256
    ) {
      const manifest = residentPackageManifestBytes(
        execFileSync("tar", ["-xOf", candidateTarball, "package/package.json"]),
      );
      expectedFiles["package.json"] = { sha256: hash(manifest), size: manifest.byteLength };
    }
    assertWorkerCellPackageIdentity(actual, {
      version: expected.version,
      buildInfo: expected.buildInfo,
      files: expectedFiles,
    });
    writeJson(path.join(artifacts, "installed-package-identity.json"), {
      cli: fs.realpathSync(path.join(packageRoot, "openclaw.mjs")),
      ...actual,
    });
  } else {
    throw new Error("Expected baseline, candidate, or installed package-identity mode");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
