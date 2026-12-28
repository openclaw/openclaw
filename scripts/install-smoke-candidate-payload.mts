#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { assembleStandaloneInstaller } from "./lib/standalone-installers.mjs";

const MANIFEST_NAME = "install-smoke-candidate-payload.json";
const SCHEMA = "openclaw.install-smoke-candidate-payload/v1";
const PAYLOAD_FILES = [
  { name: "candidate.tgz", role: "package" },
  { name: "candidate-pack.json", role: "package-metadata" },
  { name: "install.sh", role: "installer" },
  { name: "install-cli.sh", role: "cli-installer" },
] as const;

type PayloadIdentity = {
  harnessRepository: string;
  harnessSha: string;
  repository: string;
  runAttempt: string;
  runId: string;
  targetSha: string;
};

type PayloadFile = {
  name: string;
  role: (typeof PAYLOAD_FILES)[number]["role"];
  sha256: string;
  size: number;
};

type InstallSmokeCandidatePayloadManifest = PayloadIdentity & {
  files: PayloadFile[];
  packageVersion: string;
  schema: typeof SCHEMA;
  sourceArchiveSha256: string;
};

type SealInstallSmokeCandidatePayloadOptions = PayloadIdentity & {
  archivePath: string;
  outputDir: string;
  packageDir: string;
};

type VerifyInstallSmokeCandidatePayloadOptions = PayloadIdentity & {
  expectedManifestSha256: string;
  expectedPackageVersion: string;
  expectedSourceArchiveSha256: string;
  payloadDir: string;
};

function assertRepository(value: string, label: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)) {
    throw new Error(`${label} must be an owner/repository slug`);
  }
  return value;
}

function assertSha(value: string, label: string): string {
  if (!/^[0-9a-f]{40}$/u.test(value)) {
    throw new Error(`${label} must be a full lowercase commit SHA`);
  }
  return value;
}

function assertPositiveInteger(value: string, label: string): string {
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function assertVersion(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(value)) {
    throw new Error(`${label} must be a package version`);
  }
  return value;
}

function validateIdentity(identity: PayloadIdentity): PayloadIdentity {
  return {
    harnessRepository: assertRepository(identity.harnessRepository, "harness repository"),
    harnessSha: assertSha(identity.harnessSha, "harness SHA"),
    repository: assertRepository(identity.repository, "repository"),
    runAttempt: assertPositiveInteger(identity.runAttempt, "run attempt"),
    runId: assertPositiveInteger(identity.runId, "run ID"),
    targetSha: assertSha(identity.targetSha, "target SHA"),
  };
}

async function assertRegularFile(filePath: string, label: string): Promise<void> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file`);
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update(await fs.readFile(filePath));
  return hash.digest("hex");
}

async function describeFile(
  filePath: string,
  descriptor: (typeof PAYLOAD_FILES)[number],
): Promise<PayloadFile> {
  await assertRegularFile(filePath, descriptor.name);
  const stat = await fs.stat(filePath);
  return {
    name: descriptor.name,
    role: descriptor.role,
    sha256: await sha256File(filePath),
    size: stat.size,
  };
}

async function readJson(filePath: string, label: string): Promise<unknown> {
  await assertRegularFile(filePath, label);
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`${label} must contain valid JSON`, { cause: error });
  }
}

type ArchiveEntry = {
  path: string;
  type: string;
  size: number;
  on(event: "data", listener: (chunk: Buffer) => void): void;
};

const MEMBER_LIMIT = 16 * 1024 * 1024;

async function readCandidateArchive(archivePath: string, names: string[], repository = false) {
  // The offline sealing container mounts a clean harness without node_modules.
  // Use the tar reader bundled in its trusted npm, never dependencies from the candidate.
  const { resolveNpmRunner } = await import("./npm-runner.mts");
  const require = createRequire(import.meta.url);
  const npmRequire = createRequire(
    resolveNpmRunner().packageJsonPath ?? require.resolve("npm/package.json"),
  );
  const tar: {
    list(options: { strict: boolean; onentry(entry: ArchiveEntry): void }): NodeJS.WritableStream;
  } = npmRequire("tar");
  const wanted = new Set(names);
  const members = new Map<string, Buffer[] | Error>();
  let repositoryRoot: string | undefined;
  let multipleRoots = false;
  let entryCount = 0;
  let unpackedSize = 0;

  await pipeline(
    createReadStream(archivePath),
    createGunzip(),
    tar.list({
      strict: true,
      onentry(entry) {
        const regular =
          entry.type === "File" || entry.type === "OldFile" || entry.type === "ContiguousFile";
        if (regular) {
          entryCount++;
          unpackedSize += entry.size;
        }
        let name = entry.type === "Directory" ? entry.path.replace(/\/+$/u, "") : entry.path;
        if (repository) {
          const slash = name.indexOf("/");
          const root = slash < 0 ? name : name.slice(0, slash);
          if (!root || root.startsWith("._")) {
            return;
          }
          repositoryRoot ??= root;
          multipleRoots ||= root !== repositoryRoot;
          name = slash < 0 ? "" : name.slice(slash + 1);
        }
        if (!wanted.has(name)) {
          return;
        }
        // Tar lookups use the last entry of a given name, including its type.
        if (!regular || entry.size > MEMBER_LIMIT) {
          members.set(
            name,
            new Error(
              !regular
                ? `${name} must be a regular file in the candidate archive`
                : `${name} exceeds the candidate archive member limit`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        members.set(name, chunks);
        entry.on("data", (chunk) => chunks.push(chunk));
      },
    }),
  );
  if (repository && (!repositoryRoot || multipleRoots)) {
    throw new Error("candidate archive must contain one repository root");
  }
  return {
    entryCount,
    unpackedSize,
    read(name: string) {
      const member = members.get(name);
      if (!member || member instanceof Error) {
        throw member ?? new Error(`candidate archive member not found: ${name}`);
      }
      return Buffer.concat(member).toString("utf8");
    },
  };
}

function readPackageJson(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("package/package.json must be an object");
    }
    return value as Record<string, unknown>;
  } catch (error) {
    throw new Error("candidate package tarball has invalid package/package.json", { cause: error });
  }
}

async function writeExclusive(filePath: string, contents: string | Uint8Array): Promise<void> {
  await fs.writeFile(filePath, contents, { flag: "wx", mode: 0o644 });
}

export async function sealInstallSmokeCandidatePayload(
  options: SealInstallSmokeCandidatePayloadOptions,
): Promise<InstallSmokeCandidatePayloadManifest> {
  const identity = validateIdentity(options);
  await assertRegularFile(options.archivePath, "candidate source archive");
  await fs.mkdir(options.outputDir, { recursive: true });
  const existing = await fs.readdir(options.outputDir);
  if (existing.length > 0) {
    throw new Error("candidate payload output directory must be empty");
  }

  const sourceTarballPath = path.join(options.packageDir, "candidate.tgz");
  await assertRegularFile(sourceTarballPath, "candidate package tarball");
  const pkg = await readCandidateArchive(sourceTarballPath, ["package/package.json"]);
  const packageJson = readPackageJson(pkg.read("package/package.json"));
  if (packageJson.name !== "openclaw") {
    throw new Error("candidate package tarball must contain the openclaw package");
  }
  const packageVersion = assertVersion(packageJson.version, "candidate package version");
  if (
    !Number.isSafeInteger(pkg.unpackedSize) ||
    !Number.isSafeInteger(pkg.entryCount) ||
    pkg.entryCount < 1
  ) {
    throw new Error("candidate package tarball metadata is invalid");
  }
  const packageSize = (await fs.stat(sourceTarballPath)).size;

  const { read: readSource } = await readCandidateArchive(
    options.archivePath,
    [
      "scripts/install.sh",
      "scripts/install-cli.sh",
      "scripts/install-policy.sh",
      "src/daemon/launchd-system-probe.mjs",
    ],
    true,
  );
  const readInstaller = (name: string) =>
    assembleStandaloneInstaller(readSource(`scripts/${name}`), readSource);
  const installScript = readInstaller("install.sh");
  const cliInstallScript = readInstaller("install-cli.sh");
  await fs.copyFile(sourceTarballPath, path.join(options.outputDir, "candidate.tgz"));
  await writeExclusive(
    path.join(options.outputDir, "candidate-pack.json"),
    `${JSON.stringify(
      [
        {
          entryCount: pkg.entryCount,
          filename: "candidate.tgz",
          name: "openclaw",
          size: packageSize,
          unpackedSize: pkg.unpackedSize,
          version: packageVersion,
        },
      ],
      null,
      2,
    )}\n`,
  );
  await writeExclusive(path.join(options.outputDir, "install.sh"), installScript);
  await writeExclusive(path.join(options.outputDir, "install-cli.sh"), cliInstallScript);

  const files = await Promise.all(
    PAYLOAD_FILES.map((descriptor) =>
      describeFile(path.join(options.outputDir, descriptor.name), descriptor),
    ),
  );
  const manifest: InstallSmokeCandidatePayloadManifest = {
    ...identity,
    files,
    packageVersion,
    schema: SCHEMA,
    sourceArchiveSha256: await sha256File(options.archivePath),
  };
  await writeExclusive(
    path.join(options.outputDir, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

function validateManifest(
  value: unknown,
  expectedIdentity: PayloadIdentity,
  expectedPackageVersion: string,
  expectedSourceArchiveSha256: string,
): InstallSmokeCandidatePayloadManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("candidate payload manifest must be an object");
  }
  const manifest = value as Partial<InstallSmokeCandidatePayloadManifest>;
  if (manifest.schema !== SCHEMA) {
    throw new Error("candidate payload manifest schema is invalid");
  }
  for (const [key, expected] of Object.entries(expectedIdentity)) {
    if (manifest[key as keyof PayloadIdentity] !== expected) {
      throw new Error(`candidate payload manifest ${key} does not match the expected tuple`);
    }
  }
  if (manifest.packageVersion !== expectedPackageVersion) {
    throw new Error("candidate payload package version does not match the expected version");
  }
  if (manifest.sourceArchiveSha256 !== expectedSourceArchiveSha256) {
    throw new Error("candidate payload source archive digest does not match producer output");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length !== PAYLOAD_FILES.length) {
    throw new Error("candidate payload manifest file inventory is invalid");
  }
  return manifest as InstallSmokeCandidatePayloadManifest;
}

export async function verifyInstallSmokeCandidatePayload(
  options: VerifyInstallSmokeCandidatePayloadOptions,
): Promise<InstallSmokeCandidatePayloadManifest> {
  const identity = validateIdentity(options);
  const expectedPackageVersion = assertVersion(
    options.expectedPackageVersion,
    "expected package version",
  );
  if (!/^[0-9a-f]{64}$/u.test(options.expectedManifestSha256)) {
    throw new Error("expected manifest SHA-256 must be lowercase hexadecimal");
  }
  if (!/^[0-9a-f]{64}$/u.test(options.expectedSourceArchiveSha256)) {
    throw new Error("expected source archive SHA-256 must be lowercase hexadecimal");
  }
  const entries = (await fs.readdir(options.payloadDir)).toSorted();
  const expectedEntries = [...PAYLOAD_FILES.map(({ name }) => name), MANIFEST_NAME].toSorted();
  if (JSON.stringify(entries) !== JSON.stringify(expectedEntries)) {
    throw new Error("candidate payload contains missing or unexpected files");
  }
  const manifestPath = path.join(options.payloadDir, MANIFEST_NAME);
  await assertRegularFile(manifestPath, "candidate payload manifest");
  if ((await sha256File(manifestPath)) !== options.expectedManifestSha256) {
    throw new Error("candidate payload manifest digest does not match producer output");
  }
  const manifest = validateManifest(
    await readJson(manifestPath, "candidate payload manifest"),
    identity,
    expectedPackageVersion,
    options.expectedSourceArchiveSha256,
  );
  for (let index = 0; index < PAYLOAD_FILES.length; index += 1) {
    const descriptor = PAYLOAD_FILES[index]!;
    const expected = manifest.files[index];
    if (
      !expected ||
      expected.name !== descriptor.name ||
      expected.role !== descriptor.role ||
      !/^[0-9a-f]{64}$/u.test(expected.sha256) ||
      !Number.isSafeInteger(expected.size) ||
      expected.size < 0
    ) {
      throw new Error(`candidate payload manifest entry is invalid for ${descriptor.name}`);
    }
    const actual = await describeFile(path.join(options.payloadDir, descriptor.name), descriptor);
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) {
      throw new Error(`candidate payload digest does not match for ${descriptor.name}`);
    }
  }
  return manifest;
}

function readOption(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  if (index === -1 || !argv[index + 1] || argv[index + 1]!.startsWith("--")) {
    throw new Error(`${name} is required`);
  }
  if (argv.includes(name, index + 1)) {
    throw new Error(`${name} may only be provided once`);
  }
  return argv[index + 1]!;
}

function readIdentity(argv: string[]): PayloadIdentity {
  return {
    harnessRepository: readOption(argv, "--harness-repository"),
    harnessSha: readOption(argv, "--harness-sha"),
    repository: readOption(argv, "--repository"),
    runAttempt: readOption(argv, "--run-attempt"),
    runId: readOption(argv, "--run-id"),
    targetSha: readOption(argv, "--target-sha"),
  };
}

async function main(): Promise<void> {
  const [command, ...argv] = process.argv.slice(2);
  if (command === "seal") {
    const manifest = await sealInstallSmokeCandidatePayload({
      ...readIdentity(argv),
      archivePath: readOption(argv, "--archive"),
      outputDir: readOption(argv, "--output-dir"),
      packageDir: readOption(argv, "--package-dir"),
    });
    process.stdout.write(`${JSON.stringify(manifest)}\n`);
    return;
  }
  if (command === "verify") {
    const manifest = await verifyInstallSmokeCandidatePayload({
      ...readIdentity(argv),
      expectedManifestSha256: readOption(argv, "--manifest-sha256"),
      expectedPackageVersion: readOption(argv, "--package-version"),
      expectedSourceArchiveSha256: readOption(argv, "--source-archive-sha256"),
      payloadDir: readOption(argv, "--payload-dir"),
    });
    process.stdout.write(`${JSON.stringify(manifest)}\n`);
    return;
  }
  throw new Error("usage: install-smoke-candidate-payload.mts <seal|verify> [options]");
}

if (
  process.argv[1] &&
  (await fs.realpath(process.argv[1])) === (await fs.realpath(fileURLToPath(import.meta.url)))
) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
