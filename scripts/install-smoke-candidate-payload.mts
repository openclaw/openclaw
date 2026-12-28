#!/usr/bin/env node
import { execFileSync, type ExecFileSyncOptionsWithBufferEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  archiveReader?: string;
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

function runArchiveTool(
  command: string,
  args: string[],
  options: ExecFileSyncOptionsWithBufferEncoding,
): Buffer {
  try {
    return execFileSync(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      throw new Error(
        `Could not start ${command}. Checkout sealing requires Go 1.20 or newer on PATH or --archive-reader <path> to a trusted reader built for this host and harness revision.`,
        { cause },
      );
    }
    throw cause;
  }
}

function readArchive(reader: string, mode: string, archive: string, member: string): Buffer {
  return runArchiveTool(reader, [mode, archive, member], {
    maxBuffer: 16 * 1024 * 1024,
  });
}

function readPackageJsonFromTarball(reader: string, tarballPath: string): Record<string, unknown> {
  const raw = readArchive(reader, "member", tarballPath, "package/package.json");
  try {
    const value = JSON.parse(raw.toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("package/package.json must be an object");
    }
    return value as Record<string, unknown>;
  } catch (error) {
    throw new Error("candidate package tarball has invalid package/package.json", { cause: error });
  }
}

function readPackageTarballMetadata(
  reader: string,
  tarballPath: string,
): {
  entryCount: number;
  unpackedSize: number;
} {
  const raw = readArchive(reader, "package-metadata", tarballPath, "");
  try {
    const value = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    if (
      typeof value.entryCount !== "number" ||
      !Number.isSafeInteger(value.entryCount) ||
      value.entryCount < 1 ||
      typeof value.unpackedSize !== "number" ||
      !Number.isSafeInteger(value.unpackedSize) ||
      value.unpackedSize < 0
    ) {
      throw new Error("package metadata has invalid archive sizes");
    }
    return { entryCount: value.entryCount, unpackedSize: value.unpackedSize };
  } catch (error) {
    throw new Error("candidate package tarball metadata is invalid", { cause: error });
  }
}

function readCandidateArchives(reader: string, archivePath: string, sourceTarballPath: string) {
  const packageJson = readPackageJsonFromTarball(reader, sourceTarballPath);
  if (packageJson.name !== "openclaw") {
    throw new Error("candidate package tarball must contain the openclaw package");
  }
  const packageVersion = assertVersion(packageJson.version, "candidate package version");
  const packageMetadata = readPackageTarballMetadata(reader, sourceTarballPath);

  const readSource = (file: string) =>
    readArchive(reader, "repo-file", archivePath, file).toString("utf8");
  const readInstaller = (name: string) =>
    assembleStandaloneInstaller(readSource(`scripts/${name}`), readSource);
  const installScript = readInstaller("install.sh");
  const cliInstallScript = readInstaller("install-cli.sh");
  return { packageVersion, packageMetadata, installScript, cliInstallScript };
}

async function readCandidateInputs(
  options: SealInstallSmokeCandidatePayloadOptions,
  sourceTarballPath: string,
) {
  if (options.archiveReader) {
    return readCandidateArchives(options.archiveReader, options.archivePath, sourceTarballPath);
  }
  // A checkout uses its own trusted source. The pinned harness supplies the
  // prebuilt reader explicitly, so sealing there needs no compiler or network.
  const source = fileURLToPath(
    new URL("./docker/install-sh-smoke/archive-reader.go", import.meta.url),
  );
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "install-smoke-archive-reader-"));
  try {
    const reader = path.join(scratch, process.platform === "win32" ? "reader.exe" : "reader");
    runArchiveTool("go", ["build", "-trimpath", "-o", reader, source], {
      cwd: path.dirname(source),
      env: {
        PATH: process.env.PATH,
        HOME: os.homedir(),
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        SystemRoot: process.env.SystemRoot,
        CGO_ENABLED: "0",
        GO111MODULE: "off",
        GOENV: "off",
        // A read-only home can still have a writable compiler cache elsewhere.
        GOCACHE: process.env.GOCACHE,
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        GOTMPDIR: scratch,
        GOTOOLCHAIN: "local",
        GOPROXY: "off",
      },
    });
    return readCandidateArchives(reader, options.archivePath, sourceTarballPath);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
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
  const { packageVersion, packageMetadata, installScript, cliInstallScript } =
    await readCandidateInputs(options, sourceTarballPath);
  const packageSize = (await fs.stat(sourceTarballPath)).size;
  await fs.copyFile(sourceTarballPath, path.join(options.outputDir, "candidate.tgz"));
  await writeExclusive(
    path.join(options.outputDir, "candidate-pack.json"),
    `${JSON.stringify(
      [
        {
          entryCount: packageMetadata.entryCount,
          filename: "candidate.tgz",
          name: "openclaw",
          size: packageSize,
          unpackedSize: packageMetadata.unpackedSize,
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
      archiveReader: argv.includes("--archive-reader")
        ? readOption(argv, "--archive-reader")
        : undefined,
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
