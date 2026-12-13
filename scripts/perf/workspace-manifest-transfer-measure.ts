/**
 * Run with node --expose-gc --import ./scripts/tsx.mjs
 * scripts/perf/workspace-manifest-transfer-measure.ts <temporary-root> <timing|allocation>.
 * Run five alternating A/A/B rounds from pinned checkouts. Compare identical golden
 * digests, main-thread CPU and allocation, total CPU, and wall time. Require a main
 * CPU/allocation win on the 20k/60k uploads beyond A/A noise, and investigate any
 * reproducible wall or total CPU regression. Fixture and final outputs are untraced.
 * Add --small-upload-tail for a longer timing sample of the 1k small delta.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  readNodeWorkspaceUpload,
  removeNodeWorkspaceUpload,
} from "../../src/gateway/worker-environments/node-workspace-upload-reader.js";
import { prepareWorkspaceReconciliation } from "../../src/gateway/worker-environments/workspace-manifest-comparison.js";
import {
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "../../src/gateway/worker-environments/workspace-manifest.js";
import { drainGlobalSingletonLifecycleState } from "../../src/shared/global-singleton.js";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const [temporaryRoot, mode, scope] = process.argv.slice(2);
assert(temporaryRoot && (mode === "timing" || mode === "allocation"));
assert(scope === undefined || (mode === "timing" && scope === "--small-upload-tail"));
const smallUploadTail = scope === "--small-upload-tail";
assert(global.gc, "requires --expose-gc");
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const baseContent = Buffer.alloc(18_330, "b");
const content = Buffer.alloc(baseContent.length, "c");
const baseHash = sha256(baseContent);
const currentHash = sha256(content);
const frame = (bytes: Buffer, width: 4 | 8) => {
  const header = Buffer.alloc(width);
  if (width === 4) {
    header.writeUInt32BE(bytes.byteLength);
  } else {
    header.writeBigUInt64BE(BigInt(bytes.byteLength));
  }
  return [header, bytes];
};
const sumCpu = ({ user, system }: NodeJS.CpuUsage) => (user + system) / 1000;
// Digests from the baseline owner and real upload reader.
const baselineGoldens = {
  1000: {
    none: "c946fe057f66c4b00407a02b2ed24c8fc3789de7ef77d74a57b4d312d24815ce",
    small: "29659e7dd4683059356c7437e4ce4a627066be9b9192ff8e1262f3b22cecfb70",
    large: "cefdee4fe0ec9f8bc334e53928956192208284aedbd01df6b608547bf3934624",
  },
  20000: {
    none: "ae5ab80c36de3dae308e2c658a326e540729eedf10290bb5a1bfe62b7765a1dd",
    small: "45d39bd43bde72cc1e2abfbfb319d4b769be3f27857794f5d49f49fdd92341ff",
    large: "ab106f79db3fbfaa66810d0330351e850ed370f6f881c9b3d27098aaf0debad4",
  },
  60000: {
    none: "f7b8c0ca0cfebf26c34141ef78fbd45120eafd2876562b46263db54cb04a3973",
    small: "134690407dc2b08115863ee5501415f9c8944146c2cbfd68549d6d1188bfc55f",
    large: "bb83a139b32ffd04bccb46fb467d0fb8aa85601935e41c092eb4e625fc6167b2",
  },
};

await fs.mkdir(temporaryRoot, { recursive: true });
const root = await fs.mkdtemp(path.join(temporaryRoot, "manifest-transfer-"));
try {
  for (const count of smallUploadTail ? ([1_000] as const) : ([1_000, 20_000, 60_000] as const)) {
    const directories = ["packages"];
    for (let index = 0; index < count / 100; index++) {
      const directory = `packages/pkg-${String(index).padStart(3, "0")}`;
      directories.push(directory, `${directory}/src`);
    }
    const entries = Array.from({ length: count }, (_, index) => ({
      path: `packages/pkg-${String(Math.floor(index / 100)).padStart(3, "0")}/src/file-${String(index % 100).padStart(2, "0")}.ts`,
      type: "file" as const,
      mode: 0o644,
      size: baseContent.byteLength,
      sha256: baseHash,
    }));
    const base = { version: 1, baseCommit: "a".repeat(40), directories, entries } as const;
    const baseRaw = serializeWorkerWorkspaceManifest(base);
    const baseRef = `sha256:${sha256(baseRaw)}`;
    for (const delta of smallUploadTail
      ? (["small"] as const)
      : (["none", "small", "large"] as const)) {
      const changed = new Map<string, WorkerWorkspaceManifestEntry>();
      if (delta !== "none") {
        for (const entry of entries.slice(0, delta === "small" ? 2 : 64)) {
          changed.set(entry.path, { ...entry, sha256: currentHash });
        }
        const link = entries.at(-1)!;
        changed.set(link.path, {
          path: link.path,
          type: "symlink",
          mode: 0o777,
          target: "file-00.ts",
        });
      }
      const removed = delta === "large" ? Math.floor(count * 0.4) : delta === "small" ? 1 : 0;
      const current: WorkerWorkspaceManifest =
        delta === "none"
          ? base
          : {
              ...base,
              entries: entries.flatMap((entry, index) => {
                const replacement = changed.get(entry.path);
                return (
                  replacement ??
                  (index >= count - 1 - removed && index < count - 1
                    ? []
                    : Object.assign({}, entry))
                );
              }),
            };
      const currentRaw = serializeWorkerWorkspaceManifest(current);
      const currentRef = `sha256:${sha256(currentRaw)}`;
      const bytes = Buffer.concat([
        ...frame(Buffer.from(baseRaw), 4),
        ...frame(Buffer.from(currentRaw), 4),
        ...[...changed.values()].flatMap((entry) =>
          entry.type === "file" ? frame(content, 8) : [],
        ),
      ]);
      const chunks = Array.from({ length: Math.ceil(bytes.length / 65_536) }, (_, index) =>
        bytes.subarray(index * 65_536, (index + 1) * 65_536),
      );
      const upload = () => {
        const request = Object.assign(Readable.from(chunks), {
          headers: { "content-length": String(bytes.byteLength) },
        }) as unknown as IncomingMessage;
        return readNodeWorkspaceUpload({
          request,
          baseManifestRef: baseRef,
          temporaryRoot: root,
          signal: new AbortController().signal,
          assertCurrent: () => {},
          isAuthorized: () => true,
        });
      };
      const prepare = () => prepareWorkspaceReconciliation(base, current);
      const preparation = prepare();
      assert.equal(preparation.preflight.changedPaths.length, changed.size + removed);
      const staged = await upload();
      assert.equal(staged.baseManifestRef, baseRef);
      assert.equal(staged.currentManifestRef, currentRef);
      const stagedPayload = [];
      for (const entry of changed.values()) {
        const target = path.join(staged.stagingRoot, entry.path);
        const identity =
          entry.type === "file" ? sha256(await fs.readFile(target)) : await fs.readlink(target);
        assert.equal(identity, entry.type === "file" ? entry.sha256 : entry.target);
        stagedPayload.push([entry.path, identity]);
      }
      await removeNodeWorkspaceUpload(staged);
      const golden = sha256(
        JSON.stringify({
          ...preparation,
          includePaths: [...(preparation.includePaths ?? [])],
          base: serializeWorkerWorkspaceManifest(staged.base),
          current: serializeWorkerWorkspaceManifest(staged.current),
          stagedPayload,
        }),
      );
      assert.equal(golden, baselineGoldens[count][delta]);
      const prepareIterations = count === 1_000 ? 160 : count === 20_000 ? 24 : 12;
      const uploadIterations = smallUploadTail ? 160 : count === 1_000 ? 12 : 5;
      for (const workload of smallUploadTail
        ? (["upload"] as const)
        : (["prepare", "upload"] as const)) {
        const iterations = workload === "prepare" ? prepareIterations : uploadIterations;
        global.gc();
        const inspector = new Session();
        if (mode === "allocation") {
          await startCollectedHeapSampling(inspector, 8192);
        }
        const hostLoad = loadavg();
        const wallSamples: number[] = [];
        let mainCpu = 0;
        let cpu = 0;
        const stagingRoots: string[] = [];
        for (let index = 0; index < iterations; index++) {
          const processStart = process.cpuUsage();
          const threadStart = process.threadCpuUsage();
          const start = performance.now();
          const result = workload === "upload" ? await upload() : prepare();
          wallSamples.push(performance.now() - start);
          mainCpu += sumCpu(process.threadCpuUsage(threadStart));
          cpu += sumCpu(process.cpuUsage(processStart));
          if ("stagingRoot" in result) {
            stagingRoots.push(result.stagingRoot);
          }
        }
        let allocation: number | undefined;
        if (mode === "allocation") {
          const { profile } = await inspector.post("HeapProfiler.stopSampling");
          allocation = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
          inspector.disconnect();
        }
        for (const stagingRoot of stagingRoots) {
          await removeNodeWorkspaceUpload({ stagingRoot });
        }
        console.log(
          JSON.stringify({
            count,
            delta,
            workload,
            mode,
            golden,
            iterations,
            hostLoad,
            wallMs: wallSamples.reduce((sum, sample) => sum + sample, 0) / iterations,
            wallP95Ms: wallSamples.toSorted((a, b) => a - b)[Math.ceil(iterations * 0.95) - 1],
            mainCpuMs: mainCpu / iterations,
            cpuMs: cpu / iterations,
            allocatedBytes: allocation === undefined ? undefined : allocation / iterations,
          }),
        );
      }
    }
  }
} finally {
  await drainGlobalSingletonLifecycleState();
  await fs.rm(root, { recursive: true, force: true });
}
