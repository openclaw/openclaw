// pnpm exec tsx scripts/perf/snapshot-checkpoint-uploads.mts <scratch-root> <baseline-actions.ts>
// Real node workspace commands and HTTP receivers; five interleaved pairs on warm local storage.
// Acceptance: identical manifests/publication, two upload commands become concurrent,
// and lower median/p95 reconcile time. No provider or full-Gateway latency claim.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { createNodeWorkerWorkspaceActions } from "../../src/gateway/worker-environments/node-worker-workspace-actions.ts";
import {
  createNodeWorkspaceTransferHttpCallback,
  handleNodeWorkspaceTransferHttpRequest,
} from "../../src/gateway/worker-environments/node-workspace-transfer-http.ts";
import { createNodeWorkspaceTransferService } from "../../src/gateway/worker-environments/node-workspace-transfer-service.ts";
import type { WorkerWorkspaceReconcileRequest } from "../../src/gateway/worker-environments/tunnel-contract.ts";
import { parseWorkerWorkspaceManifest } from "../../src/gateway/worker-environments/workspace-manifest.ts";
import { NodeWorkerWorkspaceRuntime } from "../../src/node-host/node-worker-workspace.ts";

const { createNodeWorkerWorkspaceActions: baselineActions } = await import(
  pathToFileURL(path.resolve(process.argv[3]!)).href
);
const scratch = path.resolve(process.argv[2]!);
await fs.mkdir(scratch, { recursive: true });
const root = await fs.mkdtemp(path.join(scratch, "checkpoint-uploads-"));
process.env.OPENCLAW_STATE_DIR = path.join(root, "gateway-state");
const environmentId = "environment-perf";
const sessionId = "session-perf";
const ownerSignal = new AbortController().signal;
const service = createNodeWorkspaceTransferService({
  temporaryRoot: path.join(root, "transfers"),
  getOwner: () => ({
    credential: { ownerEpoch: 1, sessionId },
    environment: {
      ownerEpoch: 1,
      attachedSessionIds: [sessionId],
      destroyRequestedAtMs: null,
      state: "attached",
    },
  }),
});
const callback = createNodeWorkspaceTransferHttpCallback(service);
const server = http.createServer((req, res) => {
  void handleNodeWorkspaceTransferHttpRequest({ req, res, clientIp: "127.0.0.1", callback }).catch(
    (error: unknown) => res.destroy(error instanceof Error ? error : new Error(String(error))),
  );
});
try {
  const origin = path.join(root, "origin");
  const home = path.join(root, "node-home");
  await fs.mkdir(origin);
  const fileCount = 512;
  for (let i = 0; i < fileCount; i++) {
    await fs.writeFile(path.join(origin, `${i}.txt`), Buffer.alloc(1024, i % 256));
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", origin, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=Benchmark",
    "-c",
    "user.email=benchmark@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "base",
  );
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const gateway = { url: `ws://127.0.0.1:${address.port}` };
  const runtime = new NodeWorkerWorkspaceRuntime({
    root: path.join(home, "node-host"),
    env: { HOME: home, PATH: process.env.PATH },
  });
  let active = 0,
    peak = 0;
  const options = {
    environmentId,
    ownerEpoch: 1,
    sessionId,
    ownerSignal,
    isOwnerCurrent: () => true,
    workspaceTransfer: service,
    runWorkspaceCommand: async (
      command: Parameters<
        Parameters<typeof createNodeWorkerWorkspaceActions>[0]["runWorkspaceCommand"]
      >[0],
    ) => {
      const upload = command.transfer?.direction === "upload";
      if (upload) {
        peak = Math.max(peak, ++active);
      }
      try {
        return await runtime.exec(
          {
            gatewayNamespace: "gateway-perf",
            environmentId,
            sessionId,
            generation: 1,
            ...command,
            argv: [...command.argv],
          },
          ownerSignal,
          gateway,
        );
      } finally {
        if (upload) {
          active--;
        }
      }
    },
  };
  const initial = createNodeWorkerWorkspaceActions(options);
  const synced = await initial.syncWorkspace({
    sessionId,
    generation: 1,
    source: {
      kind: "repository",
      url: pathToFileURL(origin).href,
      ref: "HEAD",
      branch: "openclaw/perf",
    },
  });
  assert(synced.mode === "repository");
  await fs.writeFile(
    path.join(synced.remoteWorkspaceDir, "changed.txt"),
    Buffer.alloc(1024 * 1024, 42),
  );
  const restoredWorkspace = {
    remoteWorkspaceDir: synced.remoteWorkspaceDir,
    manifestRef: synced.manifestRef,
    source: {
      kind: "repository" as const,
      baseCommit: synced.baseCommit,
      baseManifestRef: synced.baseManifestRef,
    },
  };
  const source: Extract<WorkerWorkspaceReconcileRequest["source"], { kind: "repository" }> = {
    kind: "repository",
    referenceManifestRef: synced.manifestRef,
    prepareCheckpoint: async (payload) => {
      assert(payload.publicationDigest && payload.publicationStagingRoot);
      const manifest = parseWorkerWorkspaceManifest(
        payload.currentManifestRaw,
        payload.currentManifestRef,
      );
      const changed = manifest.entries.find((entry) => entry.path === "changed.txt");
      assert(changed?.type === "file");
      assert.equal(changed.size, 1024 * 1024);
      return { verify: async () => {}, publish: async () => {}, discard: async () => {} };
    },
  };
  const measure = async (kind: string) => {
    const actions = (kind === "baseline" ? baselineActions : createNodeWorkerWorkspaceActions)({
      ...options,
      restoredWorkspace,
    });
    peak = 0;
    const started = performance.now();
    const checkpoint = await actions.reconcileWorkspace({
      remoteWorkspaceDir: synced.remoteWorkspaceDir,
      baseManifestRef: synced.baseManifestRef,
      source,
    });
    const ms = performance.now() - started;
    await checkpoint.verifyStable();
    await checkpoint.discardPreparedStagedResult();
    return { kind, ms, peakUploadCommands: peak, manifestRef: checkpoint.manifestRef };
  };
  await measure("baseline");
  await measure("candidate");
  const rows: Awaited<ReturnType<typeof measure>>[] = [];
  for (let i = 0; i < 5; i++) {
    for (const kind of ["baseline", "candidate"]) {
      rows.push(await measure(kind));
    }
  }
  assert.equal(new Set(rows.map((row) => row.manifestRef)).size, 1);
  console.log(
    JSON.stringify(
      {
        workload: { fileCount, changedBytes: 1024 * 1024 },
        node: process.version,
        loadAverage: os.loadavg(),
        rows,
        summary: Object.fromEntries(
          ["baseline", "candidate"].map((kind) => {
            const samples = rows.filter((row) => row.kind === kind);
            const times = samples.map((row) => row.ms).toSorted((a, b) => a - b);
            return [
              kind,
              {
                medianMs: times[2],
                p95Ms: times[4],
                rangeMs: [times[0], times[4]],
                peakUploadCommands: samples.map((row) => row.peakUploadCommands),
              },
            ];
          }),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  await service.closeAll();
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await fs.rm(root, { recursive: true, force: true });
}
