import { createHash } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { root } from "@openclaw/fs-safe/root";
import { Header } from "tar/raw";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeUpdateCompatibilityBuildFixture } from "./update-compat-chunks.test-support.js";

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

const { preparePackagedSandboxRuntime, readOfficialSandboxNodePayload } =
  await import("../../scripts/package-sandbox-runtime.mts");
const { readSandboxNodePayload } = await import("../../src/shared/sandbox-node-runtime-files.js");
const { stageSandboxNode, verifyExistingSandboxNode } =
  await import("../../src/skills/loading/sandbox-node-files.js");
const { SANDBOX_NODE_ARCHIVE, SANDBOX_NODE_ASSETS, sandboxNodeGeneration } =
  await import("../../src/shared/sandbox-node-runtime.js");
const { SANDBOX_SKILL_MANIFEST } =
  await import("../../src/skills/loading/bundled-sandbox-runtime.js");
const { runRuntimePostBuild, listCoreRuntimePostBuildOutputs } =
  await import("../../scripts/runtime-postbuild.mts");
const { cleanTsdownOutputRoots } = await import("../../scripts/tsdown-build.mts");
const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllEnvs());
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

it("verifies a complete generation published when staging checks its destination", async () => {
  const directory = directories.make("sandbox-node-published-");
  const targetRoot = await root(directory);
  const relative = `.openclaw-runtime/${sandboxNodeGeneration("x64")}`;
  const ready = path.join(directory, "ready");
  await fs.mkdir(path.join(ready, "bin"), { recursive: true });
  await fs.writeFile(path.join(ready, "bin/node"), executable, { mode: 0o555 });
  await fs.writeFile(path.join(ready, "LICENSE"), license);
  await fs.mkdir(path.join(directory, ".openclaw-runtime"));
  const exists = targetRoot.exists.bind(targetRoot);
  const observed = vi.spyOn(targetRoot, "exists").mockImplementationOnce(async (file) => {
    await fs.rename(ready, path.join(directory, relative));
    return exists(file);
  });
  try {
    await expect(stageSandboxNode(targetRoot, directory, "x64", () => {})).resolves.toMatchObject({
      executable: `${relative}/bin/node`,
    });
  } finally {
    observed.mockRestore();
  }
});

it("verifies retained bytes without creating or repairing a generation", async () => {
  const directory = directories.make("sandbox-node-retained-");
  const targetRoot = await root(directory);
  const current = vi.fn();
  await expect(verifyExistingSandboxNode(targetRoot, "x64", current)).rejects.toThrow();
  expect(await fs.readdir(directory)).toEqual([]);
  const relative = `.openclaw-runtime/${sandboxNodeGeneration("x64")}`;
  const binary = path.join(directory, relative, "bin/node");
  await fs.mkdir(path.join(directory, relative, "bin"), { recursive: true });
  await fs.writeFile(binary, executable, { mode: 0o700 });
  await fs.writeFile(path.join(directory, relative, "LICENSE"), license);
  const verified = await verifyExistingSandboxNode(targetRoot, "x64", current);
  expect(verified.executable).toBe(`${relative}/bin/node`);
  const reuse = () => verifyExistingSandboxNode(targetRoot, "x64", current, verified.stamp);
  const read = vi.spyOn(targetRoot, "read");
  try {
    await expect(reuse()).resolves.toEqual(verified);
    expect(read).not.toHaveBeenCalled();
    await fs.rm(binary);
    await expect(reuse()).rejects.toThrow();
    await fs.writeFile(binary, "node-tamper!", { mode: 0o700 });
    await expect(reuse()).rejects.toMatchObject({
      code: "SANDBOX_NODE_REPAIR_REQUIRED",
      message: `Node changed. Stop Gateway and guests. Move ${relative} out of skills. Restart, retry.`,
      cause: { message: "Sandbox Node x64 payload does not match its source pin." },
    });
  } finally {
    read.mockRestore();
  }
  expect(await fs.readFile(binary, "utf8")).toBe("node-tamper!");
  expect(current).toHaveBeenCalledTimes(2);
});

async function packageFixture(declared: boolean) {
  const directory = directories.make("sandbox-runtime-package-");
  const skill = path.join(directory, "skills", "sample");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    path.join(skill, "SKILL.md"),
    `---
name: sample
description: Sample helper.
${declared ? 'metadata: {"openclaw":{"sandboxRuntime":"node"}}\n' : ""}---
Run the helper.
`,
  );
  await fs.writeFile(path.join(skill, "helper.mjs"), "console.log('sample');\n");
  return directory;
}

async function preparedArchive(directory: string) {
  const output = path.join(directory, SANDBOX_NODE_ASSETS);
  await fs.mkdir(output, { recursive: true });
  const destination = path.join(output, SANDBOX_NODE_ARCHIVE);
  await fs.writeFile(
    destination,
    zstdCompressSync(
      Buffer.concat([
        entry("x64/bin/node", executable),
        entry("arm64/bin/node", executable),
        entry("LICENSE", license),
        Buffer.alloc(1024),
      ]),
    ),
  );
  return destination;
}

it.each(["absent", "undeclared"])(
  "prepares %s helpers offline without acquiring runtime assets",
  async (kind) => {
    const directory =
      kind === "absent" ? directories.make("sandbox-runtime-empty-") : await packageFixture(false);
    const fetchSource = vi.fn(() => {
      throw new Error("Runtime download must not start without a declaration.");
    });
    vi.stubGlobal("fetch", fetchSource);
    await preparePackagedSandboxRuntime(directory);
    const output = path.join(directory, SANDBOX_NODE_ASSETS);
    expect(await fs.readdir(output)).toEqual([SANDBOX_SKILL_MANIFEST]);
    expect(
      JSON.parse(await fs.readFile(path.join(output, SANDBOX_SKILL_MANIFEST), "utf8")),
    ).toEqual({
      version: 1,
      nodeVersion: "24.24.0",
      skills: {},
    });
    expect(fetchSource).not.toHaveBeenCalled();
  },
);

it("binds released skill revisions to their declared package origins and names", async () => {
  const directory = await packageFixture(true);
  await preparedArchive(directory);
  const sample = path.join(directory, "skills/sample/SKILL.md");
  const text = await fs.readFile(sample, "utf8");
  for (const name of ["model-usage", "skill-creator"]) {
    const skill = path.join(directory, "skills", name);
    await fs.mkdir(skill);
    await fs.writeFile(path.join(skill, "SKILL.md"), text.replace("name: sample", "name: " + name));
  }
  await preparePackagedSandboxRuntime(directory);
  const manifestPath = path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  expect(manifest.skills["skills/model-usage"].predecessors).toEqual([
    "ac1ed36d18d6723278f5f5a08ae64513e4f15a246dce7aadc15ee54cb71ff7ff",
  ]);
  expect(manifest.skills["skills/skill-creator"].predecessors).toHaveLength(2);
  expect(manifest.skills["skills/sample"].predecessors).toBeUndefined();
  for (const name of ["model-usage", "skill-creator"]) {
    const skill = path.join(directory, "skills", name);
    await fs.mkdir(path.join(skill, "scripts"));
    const helpers =
      name === "model-usage" ? ["model_usage.py"] : ["package_skill.py", "quick_validate.py"];
    for (const helper of helpers) {
      await fs.writeFile(path.join(skill, "scripts", helper), "print('released')\n");
    }
  }
  await preparePackagedSandboxRuntime(directory);
  const seeded = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  for (const name of ["model-usage", "skill-creator"]) {
    const origin = `skills/${name}`;
    const current = seeded.skills[origin];
    expect(current.predecessors).toEqual([
      ...manifest.skills[origin].predecessors,
      current.revision,
    ]);
  }
  await fs.writeFile(
    path.join(directory, "skills/model-usage/SKILL.md"),
    text.replace("name: sample", "name: renamed"),
  );
  await preparePackagedSandboxRuntime(directory);
  const renamed = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  expect(renamed.skills["skills/model-usage"].predecessors).toBeUndefined();
});

it("verifies declared cached assets and records a whole-tree revision offline", async () => {
  const directory = await packageFixture(true);
  await fs.mkdir(path.join(directory, "skills/old-helper/scripts"), { recursive: true });
  const destination = await preparedArchive(directory);
  const original = await fs.readFile(destination);
  const fetchSource = vi.fn();
  vi.stubGlobal("fetch", fetchSource);
  await preparePackagedSandboxRuntime(directory);
  const manifestFile = path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  expect(manifest.skills).toEqual({
    "skills/sample": { name: "sample", revision: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  });
  await fs.writeFile(path.join(directory, "skills/sample/helper.mjs"), "console.log('updated');\n");
  await preparePackagedSandboxRuntime(directory);
  const changed = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  expect(changed.skills["skills/sample"].revision).not.toBe(
    manifest.skills["skills/sample"].revision,
  );
  expect(await fs.readFile(destination)).toEqual(original);
  expect(fetchSource).not.toHaveBeenCalled();
});

it("refuses corrupt declared assets without downloading or replacing the prior manifest", async () => {
  const directory = await packageFixture(true);
  const destination = await preparedArchive(directory);
  await preparePackagedSandboxRuntime(directory);
  const manifestFile = path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
  const original = await fs.readFile(manifestFile);
  await fs.writeFile(destination, "corrupted");
  const fetchSource = vi.fn();
  vi.stubGlobal("fetch", fetchSource);
  await expect(preparePackagedSandboxRuntime(directory)).rejects.toThrow();
  expect(fetchSource).not.toHaveBeenCalled();
  expect(await fs.readFile(manifestFile)).toEqual(original);
});

it.each([
  [undefined, 120_000],
  [0, 120_000],
  [5_000, 5_000],
  [240_000, 240_000],
] as const)(
  "bounds asset downloads (%s ms) without publishing a manifest on failure",
  async (configured, expected) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "sandbox.skill-runtime-download": configured }),
    );
    const directory = await packageFixture(true);
    using timer = vi.spyOn(AbortSignal, "timeout");
    const fetchSource = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(timer).toHaveBeenCalledWith(expected);
      expect(init?.signal).toBe(timer.mock.results.at(-1)?.value);
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", fetchSource);
    await expect(preparePackagedSandboxRuntime(directory)).rejects.toThrow("HTTP 503");
    expect(fetchSource).toHaveBeenCalledOnce();
    expect(await fs.readdir(path.join(directory, SANDBOX_NODE_ASSETS))).toEqual([]);
  },
);

it("does not publish or acquire assets for already canceled preparation", async () => {
  const directory = await packageFixture(true);
  const stopped = new Error("preparation canceled");
  const fetchSource = vi.fn();
  vi.stubGlobal("fetch", fetchSource);
  await expect(preparePackagedSandboxRuntime(directory, AbortSignal.abort(stopped))).rejects.toBe(
    stopped,
  );
  expect(fetchSource).not.toHaveBeenCalled();
  await expect(fs.access(path.join(directory, SANDBOX_NODE_ASSETS))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("cancels source postbuild and settles a real streaming download without publishing assets", async () => {
  const directory = await packageFixture(true);
  writeUpdateCompatibilityBuildFixture(directory);
  const controller = new AbortController();
  const started = createDeferred();
  const disconnected = createDeferred();
  const server = createServer((request, response) => {
    request.socket.once("close", () => disconnected.resolve());
    response.writeHead(200);
    response.write("partial controlled archive");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Controlled download server did not bind a TCP port.");
  }
  const nativeFetch = globalThis.fetch;
  let downloadSignal: AbortSignal | null | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      downloadSignal = init?.signal;
      const response = await nativeFetch(`http://127.0.0.1:${address.port}/runtime`, init);
      started.resolve();
      return response;
    }),
  );
  const attempt = runRuntimePostBuild({
    rootDir: directory,
    timings: false,
    signal: controller.signal,
  }).catch((error: unknown) => error);
  try {
    await Promise.race([started.promise, attempt]);
    controller.abort(new Error("source command interrupted"));
    expect(downloadSignal?.aborted).toBe(true);
    expect(await attempt).toBeInstanceOf(Error);
    await disconnected.promise;
    expect(await fs.readdir(path.join(directory, SANDBOX_NODE_ASSETS))).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await attempt;
  }
});

it("keeps cached runtime bytes if it cannot publish the empty declaration", async () => {
  const directory = await packageFixture(false);
  const destination = await preparedArchive(directory);
  const bytes = await fs.readFile(destination);
  await fs.mkdir(path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
  await expect(preparePackagedSandboxRuntime(directory)).rejects.toThrow();
  expect(await fs.readFile(destination)).toEqual(bytes);
});

it("withdraws a previous declaration and its unused generated archive", async () => {
  const directory = await packageFixture(true);
  const destination = await preparedArchive(directory);
  await preparePackagedSandboxRuntime(directory);
  const document = path.join(directory, "skills/sample/SKILL.md");
  await fs.writeFile(
    document,
    "---\nname: sample\ndescription: Original interpreter helper.\n---\nRun python3 helper.py.\n",
  );
  const fetchSource = vi.fn();
  vi.stubGlobal("fetch", fetchSource);
  await preparePackagedSandboxRuntime(directory);
  await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
  const manifest = JSON.parse(
    await fs.readFile(path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST), "utf8"),
  );
  expect(manifest.skills).toEqual({});
  expect(fetchSource).not.toHaveBeenCalled();
});

it.each([false, true])(
  "prepares source-runner assets before stamping and leaves warm assets unchanged (declared=%s)",
  async (declared) => {
    const directory = await packageFixture(declared);
    writeUpdateCompatibilityBuildFixture(directory);
    const archivePath = declared ? await preparedArchive(directory) : undefined;
    const manifestPath = path.join(directory, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
    const fetchSource = vi.fn(() => {
      throw new Error("A cached or undeclared source build must stay offline.");
    });
    vi.stubGlobal("fetch", fetchSource);
    cleanTsdownOutputRoots({ cwd: directory, roots: ["dist"] });
    writeUpdateCompatibilityBuildFixture(directory);
    await runRuntimePostBuild({ rootDir: directory, timings: false });
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(Object.keys(manifest.skills)).toEqual(declared ? ["skills/sample"] : []);
    expect(listCoreRuntimePostBuildOutputs({ rootDir: directory })).toContain(
      `${SANDBOX_NODE_ASSETS}/${SANDBOX_SKILL_MANIFEST}`,
    );
    const files = archivePath ? [manifestPath, archivePath] : [manifestPath];
    const identity = async () =>
      Promise.all(
        files.map(async (file) => {
          const stat = await fs.stat(file, { bigint: true });
          return [stat.ino, stat.mtimeNs, stat.size];
        }),
      );
    const before = await identity();
    await runRuntimePostBuild({ rootDir: directory, timings: false });
    expect(await identity()).toEqual(before);
    expect(fetchSource).not.toHaveBeenCalled();
    if (archivePath) {
      await fs.rm(archivePath);
      expect(listCoreRuntimePostBuildOutputs({ rootDir: directory })).toContain(
        `${SANDBOX_NODE_ASSETS}/${SANDBOX_NODE_ARCHIVE}`,
      );
    } else {
      expect(await fs.readdir(path.dirname(manifestPath))).toEqual([SANDBOX_SKILL_MANIFEST]);
    }
  },
);
