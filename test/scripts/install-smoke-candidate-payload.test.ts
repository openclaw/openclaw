import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { createSync } from "tar/raw";
import { afterEach, describe, expect, it } from "vitest";
import {
  sealInstallSmokeCandidatePayload,
  verifyInstallSmokeCandidatePayload,
} from "../../scripts/install-smoke-candidate-payload.mts";
import { packToArchive } from "../../src/plugins/test-helpers/archive-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeTarball } from "./prepublish-plugin-registry.fixture.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const IDENTITY = {
  harnessRepository: "openclaw/openclaw",
  harnessSha: "1".repeat(40),
  repository: "openclaw/openclaw",
  runAttempt: "2",
  runId: "12345",
  targetSha: "2".repeat(40),
};
const PACKAGE_VERSION = "2026.8.1-beta.3";
const POLICY_INCLUDE =
  '#!/bin/bash\nsource "${BASH_SOURCE[0]%${BASH_SOURCE[0]##*/}}./install-policy.sh"\n';
type FixtureOptions = { symlinkInstaller?: boolean; symlinkPackage?: boolean };
const write = (dir: string, name: string, content: string) =>
  fs.writeFileSync(path.join(dir, name), content);
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createTarball(root: string) {
  return packToArchive({
    pkgDir: path.join(root, "candidate-root"),
    outDir: root,
    outName: "candidate.tar.gz",
  });
}

async function createFixture(options: FixtureOptions = {}) {
  const root = tempDirs.make("install-smoke-candidate-payload-");
  const scriptsDir = path.join(root, "candidate-root/scripts");
  const packageDir = path.join(root, "package-output");
  const payloadDir = path.join(root, "payload");
  for (const dir of [scriptsDir, packageDir, payloadDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  write(scriptsDir, "install-target.sh", "#!/bin/sh\necho install\n");
  if (options.symlinkInstaller) {
    fs.symlinkSync("install-target.sh", path.join(scriptsDir, "install.sh"));
  } else {
    write(scriptsDir, "install.sh", "#!/bin/sh\necho install\n");
  }
  write(scriptsDir, "install-cli.sh", "#!/bin/sh\necho cli\n");
  const archivePath = await createTarball(root);

  const packagePath = path.join(packageDir, "candidate.tgz");
  writeTarball(root, packagePath, "openclaw", PACKAGE_VERSION);
  if (options.symlinkPackage) {
    fs.unlinkSync(packagePath);
    fs.symlinkSync(path.join(root, "candidate.tar.gz"), packagePath);
  }
  return { archivePath, packageDir, packagePath, payloadDir, root, scriptsDir };
}

async function sealFixture() {
  const fixture = await createFixture();
  const manifest = await seal(fixture);
  const manifestPath = path.join(fixture.payloadDir, "install-smoke-candidate-payload.json");
  const expectedManifestSha256 = sha256(manifestPath);
  return {
    ...fixture,
    manifest,
    verify: (overrides: Partial<Parameters<typeof verifyInstallSmokeCandidatePayload>[0]> = {}) =>
      verifyInstallSmokeCandidatePayload({
        ...IDENTITY,
        expectedManifestSha256,
        expectedPackageVersion: PACKAGE_VERSION,
        expectedSourceArchiveSha256: manifest.sourceArchiveSha256,
        payloadDir: fixture.payloadDir,
        ...overrides,
      }),
  };
}

function seal(fixture: Awaited<ReturnType<typeof createFixture>>) {
  return sealInstallSmokeCandidatePayload({
    ...IDENTITY,
    archivePath: fixture.archivePath,
    outputDir: fixture.payloadDir,
    packageDir: fixture.packageDir,
  });
}

describe("install smoke candidate payload", () => {
  it("embeds the archived launchd probe without importing it", async () => {
    const fixture = await createFixture();
    const daemon = path.join(fixture.root, "candidate-root/src/daemon");
    fs.mkdirSync(daemon, { recursive: true });
    const probe = 'throw new Error("candidate probe executed");';
    write(daemon, "launchd-system-probe.mjs", probe);
    write(fixture.scriptsDir, "install.sh", read("scripts", "install.sh"));
    write(fixture.scriptsDir, "install-policy.sh", "true");
    await createTarball(fixture.root);
    fs.unlinkSync(path.join(daemon, "launchd-system-probe.mjs"));
    await seal(fixture);
    expect(read(fixture.payloadDir, "install.sh")).toContain(Buffer.from(probe).toString("base64"));
  });

  it("inlines archived policy without executing candidate code or reading mutable sources", async () => {
    const fixture = await createFixture();
    const marker = path.join(fixture.root, "executed");
    write(fixture.scriptsDir, "install.sh", `${POLICY_INCLUDE}echo install\n`);
    write(fixture.scriptsDir, "install-policy.sh", `touch '${marker}'\n`);
    await createTarball(fixture.root);
    write(fixture.scriptsDir, "install-policy.sh", "mutable source must not be used\n");
    await seal(fixture);
    expect(fs.existsSync(marker)).toBe(false);
    expect(read(fixture.payloadDir, "install.sh")).toBe(
      `#!/bin/bash\ntouch '${marker}'\necho install\n`,
    );
  });

  it("reads the last manifest and counts both regular entries when a package repeats its name", async () => {
    const fixture = await createFixture();
    const staging = path.join(fixture.root, "repack");
    const directory = path.join(staging, "package");
    fs.mkdirSync(directory, { recursive: true });
    const previous = JSON.stringify({ name: "openclaw", version: "1.0.0" });
    write(directory, "package.json", previous);
    createSync({ cwd: staging, file: path.join(staging, "first.tar") }, ["package/package.json"]);
    const manifest = JSON.stringify({ name: "openclaw", version: PACKAGE_VERSION });
    write(directory, "package.json", manifest);
    createSync({ cwd: staging, file: fixture.packagePath, gzip: true }, [
      "@first.tar",
      "package/package.json",
    ]);
    await seal(fixture);
    expect(JSON.parse(read(fixture.payloadDir, "candidate-pack.json"))[0]).toMatchObject({
      entryCount: 2,
      unpackedSize: Buffer.byteLength(previous) + Buffer.byteLength(manifest),
      version: PACKAGE_VERSION,
    });
  });

  it("requires a single repository root even when the installers are present", async () => {
    const fixture = await createFixture();
    write(fixture.root, "another-root", "unrelated");
    createSync({ cwd: fixture.root, file: fixture.archivePath, gzip: true }, [
      "candidate-root",
      "another-root",
    ]);
    await expect(seal(fixture)).rejects.toThrow(
      "candidate archive must contain one repository root",
    );
  });

  it("seals source installers and package bytes into a fully bound payload", async () => {
    const fixture = await sealFixture();
    const verified = await fixture.verify();

    expect(verified).toEqual(fixture.manifest);
    expect(verified).toMatchObject({
      ...IDENTITY,
      packageVersion: PACKAGE_VERSION,
      schema: "openclaw.install-smoke-candidate-payload/v1",
      sourceArchiveSha256: sha256(fixture.archivePath),
    });
    expect(JSON.parse(read(fixture.payloadDir, "candidate-pack.json"))).toEqual([
      {
        entryCount: 1,
        filename: "candidate.tgz",
        name: "openclaw",
        size: fs.statSync(fixture.packagePath).size,
        unpackedSize: Buffer.byteLength(
          JSON.stringify({ name: "openclaw", version: PACKAGE_VERSION }) + "\n",
        ),
        version: PACKAGE_VERSION,
      },
    ]);
    expect(read(fixture.payloadDir, "install.sh")).toContain("echo install");
  });

  it("rejects a policy include backed by an archive symlink", async () => {
    const fixture = await createFixture();
    write(fixture.scriptsDir, "install.sh", POLICY_INCLUDE);
    fs.symlinkSync("install-target.sh", path.join(fixture.scriptsDir, "install-policy.sh"));
    await createTarball(fixture.root);
    await expect(seal(fixture)).rejects.toThrow("scripts/install-policy.sh must be a regular file");
  });

  it.each([
    ["install-cli.sh", "tampered\n", /payload digest.*install-cli.sh/],
    ["install-smoke-candidate-payload.json", "{}\n", /manifest digest/],
    ["extra", "unexpected\n", /missing or unexpected files/],
  ] as const)("rejects tampering with %s after sealing", async (name, content, error) => {
    const fixture = await sealFixture();
    write(fixture.payloadDir, name, content);
    await expect(fixture.verify()).rejects.toThrow(error);
  });

  it.each([
    [{ targetSha: "3".repeat(40) }, /targetSha.*expected tuple/],
    [{ expectedSourceArchiveSha256: "4".repeat(64) }, /source archive digest/],
  ] as const)("rejects tuple drift %j", async (overrides, error) => {
    await expect((await sealFixture()).verify(overrides)).rejects.toThrow(error);
  });

  it.each([
    [{ symlinkInstaller: true }, "scripts/install.sh must be a regular file"],
    [{ symlinkPackage: true }, "candidate package tarball must be a regular file"],
  ] as const)("rejects symlinked candidate inputs %j before sealing", async (options, error) => {
    await expect(seal(await createFixture(options))).rejects.toThrow(error);
  });
});
