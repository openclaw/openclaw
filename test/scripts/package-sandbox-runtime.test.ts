import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { Header } from "tar/raw";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const target = vi.hoisted(() => ({
  archiveSha256: "",
  executableSha256: "65a17563f11178c25f84e19117cdba3ae641662c664309296a9797cdaa000282",
  executableBytes: 12,
}));
// mock-isolation: Replace release byte identities with bounded fixture payloads.
vi.mock("../../src/shared/node-runtime-release.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/node-runtime-release.js")>()),
  LINUX_NODE_RUNTIME_TARGETS: { x64: target, arm64: target },
  NODE_RUNTIME_LICENSE_SHA256: "18097fce1e5cc5962042659d0b20d7f687abdbfd92aba38068b073fbb6cbd28c",
}));

const { readOfficialSandboxNodePayload } =
  await import("../../scripts/package-sandbox-runtime.mts");
const { readSandboxNodePayload } = await import("../../src/shared/sandbox-node-runtime-files.js");
const directories = useAutoCleanupTempDirTracker(afterEach);
const prefix = "node-v24.24.0-linux-x64/";
const executable = Buffer.from("node-fixture");
const license = Buffer.from("license-fixture\n");

function entry(
  name: string,
  bytes: Buffer,
  type: "File" | "SymbolicLink" | "NextFileHasLongPath" = "File",
) {
  const header = Buffer.alloc(512);
  new Header({ path: name, type, size: bytes.length, mode: 0o444 }).encode(header);
  return Buffer.concat([header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}

function archive(entries: Buffer[]) {
  const file = path.join(directories.make("sandbox-node-source-"), "source.tar.gz");
  const bytes = gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
  target.archiveSha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(file, bytes);
  return file;
}

const nodeEntry = () => entry(`${prefix}bin/node`, executable);
const licenseEntry = () => entry(`${prefix}LICENSE`, license);

it("reads effective GNU names before validating the pinned payload", () => {
  const rawName = `${"x".repeat(99)}/`;
  const unrelated = entry(rawName, Buffer.from("ignored"));
  // GNU writers truncate this field at 100 bytes; the preceding record owns the full name.
  unrelated.fill(0, 0, 100);
  unrelated.write(rawName, 0, 100);
  unrelated.fill(32, 148, 156);
  const checksum = unrelated.subarray(0, 512).reduce((sum, value) => sum + value, 0);
  unrelated.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  expect(unrelated[99]).toBe(47);
  expect(unrelated[156]).toBe(48);
  const file = archive([
    entry(
      "././@LongLink",
      Buffer.from(`${prefix}${"x".repeat(110)}/file.txt\0`),
      "NextFileHasLongPath",
    ),
    unrelated,
    nodeEntry(),
    licenseEntry(),
  ]);
  expect(readOfficialSandboxNodePayload(file, "x64")).toEqual({ executable, license });
});

it("rejects changed source bytes before decompressing them", () => {
  const file = archive([nodeEntry(), licenseEntry()]);
  writeFileSync(file, "not gzip");
  expect(() => readOfficialSandboxNodePayload(file, "x64")).toThrow("source pin");
});

it("reads only the selected architecture from the common runtime archive", async () => {
  const file = path.join(directories.make("sandbox-node-selected-"), "runtime.tar.zst");
  writeFileSync(
    file,
    zstdCompressSync(
      Buffer.concat([
        entry("x64/bin/node", executable),
        entry("arm64/bin/node", Buffer.from("node-tamper!")),
        entry("LICENSE", license),
        Buffer.alloc(1024),
      ]),
    ),
  );
  await expect(readSandboxNodePayload(file, "x64")).resolves.toEqual({ executable, license });
  await expect(readSandboxNodePayload(file, "arm64")).rejects.toThrow("source pin");
});

it.each([
  ["duplicate", () => [nodeEntry(), licenseEntry(), licenseEntry()]],
  ["linked", () => [entry(`${prefix}bin/node`, executable, "SymbolicLink"), licenseEntry()]],
  ["missing", () => [nodeEntry()]],
  ["oversized", () => [entry(`${prefix}bin/node`, Buffer.alloc(13)), licenseEntry()]],
  [
    "changed payload",
    () => [entry(`${prefix}bin/node`, Buffer.from("node-tamper!")), licenseEntry()],
  ],
] as const)("rejects a %s payload even inside a pinned source archive", (_name, entries) => {
  const file = archive(entries());
  expect(() => readOfficialSandboxNodePayload(file, "x64")).toThrow();
});
