import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const source = new URL("./mxc-autoreview-git.rs", import.meta.url);
const owner = new URL("./mxc-autoreview-owner.rs", import.meta.url);
const filename = "git-capture-probe.exe";

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isExecutableForMachine(bytes: Buffer, machine: number): boolean {
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) {
    return false;
  }
  const offset = bytes.readUInt32LE(60);
  if (offset < 64 || offset > bytes.length - 26) {
    return false;
  }
  const size = bytes.readUInt16LE(offset + 20);
  const flags = bytes.readUInt16LE(offset + 22);
  return (
    bytes.readUInt32LE(offset) === 0x4550 &&
    bytes.readUInt16LE(offset + 4) === machine &&
    bytes.readUInt16LE(offset + 6) > 0 &&
    size >= 112 &&
    offset + 24 + size <= bytes.length &&
    (flags & 0x2) !== 0 &&
    (flags & 0x2000) === 0 &&
    bytes.readUInt16LE(offset + 24) === 0x20b
  );
}

export async function prepareMxcGitProbe(workspaceDir: string): Promise<string> {
  const arch = process.arch;
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error("Unsupported Windows Git probe architecture");
  }
  const target = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const destination = path.join(workspaceDir, filename);
  const raw = process.env.OPENCLAW_E2E_MXC_GIT_PROBE;
  if (raw === undefined) {
    await promisify(execFile)("rustc", [
      "--edition=2021",
      "--target",
      target,
      fileURLToPath(source),
      "-o",
      destination,
    ]);
    return destination;
  }
  const input: unknown = JSON.parse(raw);
  if (
    !input ||
    typeof input !== "object" ||
    !("target" in input) ||
    input.target !== target ||
    !("edition" in input) ||
    input.edition !== "2021" ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    !path.isAbsolute(input.path) ||
    path.basename(input.path) !== filename ||
    !("gitSha256" in input) ||
    !("ownerSha256" in input) ||
    !("executableSha256" in input)
  ) {
    throw new Error("Invalid prebuilt Windows Git probe receipt");
  }
  const [gitSource, ownerSource] = await Promise.all([readFile(source), readFile(owner)]);
  if (input.gitSha256 !== digest(gitSource) || input.ownerSha256 !== digest(ownerSource)) {
    throw new Error("Prebuilt Windows Git probe source identity mismatch");
  }
  if (
    !(await lstat(input.path)).isFile() ||
    path.relative(await realpath(input.path), input.path)
  ) {
    throw new Error("Prebuilt Windows Git probe requires a physical regular file");
  }
  const bytes = await readFile(input.path);
  const executableSha256 = digest(bytes);
  if (
    input.executableSha256 !== executableSha256 ||
    !isExecutableForMachine(bytes, arch === "arm64" ? 0xaa64 : 0x8664)
  ) {
    throw new Error("Prebuilt Windows Git probe binary identity or machine mismatch");
  }
  await writeFile(destination, bytes, { flag: "wx", mode: 0o700 });
  if (digest(await readFile(destination)) !== executableSha256) {
    throw new Error("User-owned Windows Git probe copy failed verification");
  }
  console.info(`[mxc-git] verified prebuilt fixture target=${target} sha256=${executableSha256}`);
  return destination;
}
