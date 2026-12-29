import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { constants, createZstdCompress, gunzipSync } from "node:zlib";
import { create as createTar, Parser } from "tar/raw";
import { hasErrnoCode } from "../src/infra/errno.js";
import { settleWithCleanup } from "../src/infra/error-graph-internal.js";
import {
  LINUX_NODE_RUNTIME_TARGETS,
  NODE_RUNTIME_VERSION,
  type LinuxNodeRuntimeArch,
} from "../src/shared/node-runtime-release.js";
import {
  readSandboxNodePayload,
  verifySandboxNodePayload,
} from "../src/shared/sandbox-node-runtime-files.js";
import { SANDBOX_NODE_ASSETS, SANDBOX_NODE_ARCHIVE } from "../src/shared/sandbox-node-runtime.js";
import {
  collectBundledSandboxSkills,
  SANDBOX_SKILL_MANIFEST,
} from "../src/skills/loading/bundled-sandbox-runtime.js";
import { readBoundedRegularFile } from "./lib/actions-artifact-archive.mjs";
import { writeTextFileIfChanged } from "./runtime-postbuild-shared.mjs";

const MAX_DOWNLOAD_BYTES = 96 * 1024 * 1024;

export function readOfficialSandboxNodePayload(archivePath: string, arch: LinuxNodeRuntimeArch) {
  const compressed = readBoundedRegularFile(archivePath, {
    label: "Official sandbox Node archive",
    maxBytes: MAX_DOWNLOAD_BYTES,
  });
  if (
    createHash("sha256").update(compressed).digest("hex") !==
    LINUX_NODE_RUNTIME_TARGETS[arch].archiveSha256
  ) {
    throw new Error(`Sandbox Node ${arch} source archive does not match its source pin.`);
  }
  // Official Node archives use GNU long-name records. Match their effective names,
  // not the truncated raw headers; no source archive entry is extracted to disk.
  const tar = gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  const parser = new Parser({ strict: true, platform: "posix" });
  parser.push(tar);
  parser.end();
  const prefix = `node-v${NODE_RUNTIME_VERSION}-linux-${arch}/`;
  const sizes = new Map([
    [`${prefix}bin/node`, LINUX_NODE_RUNTIME_TARGETS[arch].executableBytes],
    [`${prefix}LICENSE`, 1024 * 1024],
  ]);
  const files = new Map<string, Buffer>();
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type !== "entry") {
      continue;
    }
    const { path: name, type, size } = event.entry;
    const limit = sizes.get(name);
    if (limit === undefined) {
      continue;
    }
    if (
      type !== "File" ||
      files.has(name) ||
      size <= 0 ||
      size > limit ||
      parser.offset + size > tar.length
    ) {
      throw new Error("Official sandbox Node payload has an invalid or duplicate entry.");
    }
    files.set(name, Buffer.from(tar.subarray(parser.offset, parser.offset + size)));
  }
  if (files.size !== 2) {
    throw new Error("Official sandbox Node payload is missing an entry.");
  }
  const payload = {
    executable: files.get(`${prefix}bin/node`)!,
    license: files.get(`${prefix}LICENSE`)!,
  };
  verifySandboxNodePayload(payload, arch);
  return payload;
}

async function downloadNodeArchive(
  destination: string,
  arch: LinuxNodeRuntimeArch,
  signal?: AbortSignal,
): Promise<void> {
  const name = `node-v${NODE_RUNTIME_VERSION}-linux-${arch}.tar.gz`;
  const timeout = AbortSignal.timeout(120_000);
  const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`https://nodejs.org/dist/v${NODE_RUNTIME_VERSION}/${name}`, {
    redirect: "error",
    signal: downloadSignal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Sandbox Node ${arch} source download failed: HTTP ${response.status}.`);
  }
  let bytes = 0;
  await pipeline(
    // Node fetch supplies a Node web stream; DOM fetch types use a different iterator signature.
    Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_DOWNLOAD_BYTES) {
          callback(new Error("Sandbox Node source archive exceeded its byte limit."));
          return;
        }
        callback(null, chunk);
      },
    }),
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal: downloadSignal },
  );
}

async function prepareSandboxNodeArchive(output: string, signal?: AbortSignal): Promise<void> {
  const arches = Object.keys(LINUX_NODE_RUNTIME_TARGETS) as LinuxNodeRuntimeArch[];
  const destination = path.join(output, SANDBOX_NODE_ARCHIVE);
  try {
    for (const arch of arches) {
      await readSandboxNodePayload(destination, arch);
      signal?.throwIfAborted();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    const temporary = await fs.mkdtemp(path.join(output, ".prepare-"));
    await settleWithCleanup(
      (async () => {
        for (const arch of arches) {
          signal?.throwIfAborted();
          const downloaded = path.join(temporary, `${arch}.tar.gz`);
          await downloadNodeArchive(downloaded, arch, signal);
          signal?.throwIfAborted();
          const payload = readOfficialSandboxNodePayload(downloaded, arch);
          await fs.mkdir(path.join(temporary, arch, "bin"), { recursive: true });
          await fs.writeFile(path.join(temporary, arch, "bin/node"), payload.executable, {
            flag: "wx",
            mode: 0o555,
            signal,
          });
          if (arch === arches[0]) {
            await fs.writeFile(path.join(temporary, "LICENSE"), payload.license, {
              flag: "wx",
              mode: 0o444,
              signal,
            });
          }
        }
        const prepared = path.join(temporary, "runtime.tar.zst");
        // One frame shares the binaries' identical built-in data without changing either
        // executable. Both fs-safe decoders support this 128 MiB window; only the guest's
        // selected executable is materialized, with the common pinned upstream license.
        await pipeline(
          createTar({ cwd: temporary, portable: true, noMtime: true }, [
            ...arches.map((arch) => `${arch}/bin/node`),
            "LICENSE",
          ]),
          createZstdCompress({
            params: {
              [constants.ZSTD_c_compressionLevel]: 22,
              [constants.ZSTD_c_windowLog]: 27,
              [constants.ZSTD_c_checksumFlag]: 1,
            },
          }),
          createWriteStream(prepared, { flags: "wx", mode: 0o644 }),
          { signal },
        );
        for (const arch of arches) {
          signal?.throwIfAborted();
          await readSandboxNodePayload(prepared, arch);
        }
        signal?.throwIfAborted();
        await fs.rename(prepared, destination);
      })(),
      () => fs.rm(temporary, { recursive: true, force: true }),
      "Packaged runtime preparation and retirement both failed.",
    );
  }
}

export async function preparePackagedSandboxRuntime(
  rootDir: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const declarations = await collectBundledSandboxSkills(rootDir);
  signal?.throwIfAborted();
  const output = path.join(rootDir, SANDBOX_NODE_ASSETS);
  await fs.mkdir(output, { recursive: true });
  signal?.throwIfAborted();
  if (Object.keys(declarations.skills).length > 0) {
    await prepareSandboxNodeArchive(output, signal);
  } else {
    await fs.rm(path.join(output, SANDBOX_NODE_ARCHIVE), { force: true });
  }
  // The caller retains its publication lease until preparation and cleanup settle.
  // Do not publish a manifest for interrupted preparation.
  signal?.throwIfAborted();
  // An empty manifest records withdrawn declarations without acquiring runtime assets.
  writeTextFileIfChanged(
    path.join(output, SANDBOX_SKILL_MANIFEST),
    `${JSON.stringify(declarations)}\n`,
  );
}
