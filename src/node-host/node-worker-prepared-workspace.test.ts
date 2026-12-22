import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { createServer } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WebSocket,
  WebSocketServer,
} from "../../packages/gateway-client/src/websocket.test-support.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createNodeWorkspaceTransferService } from "../gateway/worker-environments/node-workspace-transfer-service.js";
import { startNodeWorkspaceTransferTestServer } from "../gateway/worker-environments/node-workspace-transfer.test-support.js";
import { prepareRepositoryCheckpoint } from "../gateway/worker-environments/prepared-repository-checkpoint.js";
import * as workspaceManifestWorker from "../gateway/worker-environments/workspace-manifest-worker.js";
import { captureWorkspaceManifest } from "../gateway/worker-environments/workspace-manifest-worker.js";
import {
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
} from "../gateway/worker-environments/workspace-manifest.js";
import { workspaceProcessTestEntrypoints } from "../gateway/worker-environments/workspace-process-runtime.test-support.js";
import { onInternalDiagnosticEvent } from "../infra/diagnostic-events.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import * as processExec from "../process/exec.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import type {
  NodeWorkerPreparedWorkspaceBinding,
  NodeWorkerPreparedWorkspaceInput,
} from "../worker/node-workspace-prepared-protocol.js";
import { NODE_WORKSPACE_DRAIN_COMMAND } from "../worker/node-workspace-protocol.js";
import { NODE_WORKSPACE_EMPTY_MANIFEST_REF } from "../worker/node-workspace-transfer-protocol.js";
import { buildBundleFixture } from "./node-worker-bundle-installer.test-support.js";
import { NodeWorkerPreparedWorkspaceStore } from "./node-worker-prepared-workspace-store.js";
import { waitForNodeWorkerTerminal } from "./node-worker-supervisor.fixture.test-support.js";
import { createNodeWorkerSupervisor } from "./node-worker-supervisor.js";
import {
  TEST_WORKER_ENDPOINT,
  TEST_WORKER_SOURCE,
  testWorkerLaunchInput,
} from "./node-worker-supervisor.test-support.js";
import { listen } from "./node-worker-transfer-client.test-support.js";
import * as workspaceCommands from "./node-worker-workspace-commands.js";
import { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);
afterEach(() => vi.restoreAllMocks());
const preparationKey = "a".repeat(64);
const cacheKey = "c".repeat(64);
const binding: NodeWorkerPreparedWorkspaceBinding = {
  action: "bind",
  gatewayNamespace: "gateway-prepared",
  environmentId: "environment-prepared",
  preparationKey,
  cacheKey,
  sessionId: "session-prepared",
  sessionKey: "agent:main:prepared",
  ownerEpoch: 2,
};

async function fixture(setupWrites = false, setupPath = "source.txt") {
  const root = fs.realpathSync.native(tempDirs.make("node-prepared-workspace-"));
  const ownerRoot = path.join(
    root,
    ".openclaw-worker",
    "prepared",
    binding.gatewayNamespace,
    cacheKey,
  );
  const workspaceDir = path.join(ownerRoot, "workspace");
  const homeDir = path.join(ownerRoot, "home");
  await fsp.mkdir(ownerRoot, { recursive: true, mode: 0o700 });
  await Promise.all([
    fsp.mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    fsp.mkdir(homeDir, { recursive: true, mode: 0o700 }),
  ]);
  const git = async (...args: string[]) =>
    (
      await processExec.runExec("git", ["-C", workspaceDir, ...args], { timeoutMs: 10_000 })
    ).stdout.trim();
  await git("init", "--quiet");
  await fsp.writeFile(path.join(workspaceDir, ".gitignore"), ".venv/\n");
  await fsp.writeFile(path.join(workspaceDir, "source.txt"), "prepared source\n");
  await fsp.mkdir(path.join(workspaceDir, "tracked-dir"));
  await fsp.writeFile(path.join(workspaceDir, "tracked-dir", "input.txt"), "pristine child\n");
  await git("add", ".");
  await git(
    "-c",
    "user.name=Prepared Test",
    "-c",
    "user.email=prepared@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "prepared source",
  );
  const baseCommit = await git("rev-parse", "HEAD");
  const { manifestRef: sourceManifestRef, manifest } = await captureWorkspaceManifest({
    root: workspaceDir,
    baseCommit,
  });
  const manifests = path.join(homeDir, ".openclaw-worker", "manifests");
  await fsp.mkdir(manifests, { recursive: true });
  await fsp.writeFile(
    path.join(manifests, `${sourceManifestRef.slice(7)}.json`),
    serializeWorkerWorkspaceManifest(manifest),
  );
  await fsp.mkdir(path.join(workspaceDir, ".venv"));
  await fsp.writeFile(
    path.join(workspaceDir, ".venv", "absolute-path"),
    `${workspaceDir}\n${homeDir}`,
  );
  if (setupWrites) {
    await fsp.writeFile(path.join(workspaceDir, setupPath), "setup changed source\n");
    await fsp.writeFile(path.join(workspaceDir, "setup-output.txt"), "eligible setup output\n");
  }
  const prepared = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
  await fsp.writeFile(
    path.join(manifests, `${prepared.manifestRef.slice(7)}.json`),
    serializeWorkerWorkspaceManifest(prepared.manifest),
  );
  const env = { ...process.env, HOME: root, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const options = { env, ephemeral: true, gatewayProxyEnv: env };
  const runtime = new NodeWorkerWorkspaceRuntime(options);
  const registration = {
    action: "register" as const,
    gatewayNamespace: binding.gatewayNamespace,
    environmentId: binding.environmentId,
    preparationKey,
    cacheKey,
    workspaceDir,
    homeDir,
    sourceManifestRef,
    preparedManifestRef: prepared.manifestRef,
  };
  const request = {
    workspaceDir,
    environmentId: binding.environmentId,
    sessionId: binding.sessionId,
    sessionKey: binding.sessionKey,
    ownerEpoch: binding.ownerEpoch,
  };
  const command = {
    gatewayNamespace: binding.gatewayNamespace,
    environmentId: binding.environmentId,
    sessionId: binding.sessionId,
    sessionKey: binding.sessionKey,
    preparationKey,
    generation: binding.ownerEpoch,
    argv: ["node", "-e", "process.stdout.write(process.cwd() + '\\n' + process.env.HOME)"],
  };
  return {
    root,
    ownerRoot,
    workspaceDir,
    homeDir,
    env,
    options,
    runtime,
    registration,
    request,
    command,
    baseCommit,
  };
}

async function serveManifest(raw: string | Buffer, blobs = new Map<string, Buffer>()) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url?.endsWith("/manifest")) {
      res.writeHead(200).end(raw);
    } else {
      const blob = blobs.get(req.url?.split("/").at(-1) ?? "");
      res
        .writeHead(
          blob ? 200 : 404,
          blob
            ? {
                "content-length": String(blob.length),
                "x-openclaw-content-sha256": createHash("sha256").update(blob).digest("hex"),
              }
            : {},
        )
        .end(blob);
    }
  });
  return {
    url: await listen(server),
    requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function manifestPath(homeDir: string, manifestRef: string) {
  return path.join(homeDir, ".openclaw-worker", "manifests", `${manifestRef.slice(7)}.json`);
}

describe("prepared node workspace ownership", () => {
  it.each(["context", "capture", "staging", "cleanup"] as const)(
    "registers and binds without artifacts after preparation %s fails",
    async (phase) => {
      const f = await fixture(true);
      const logFile = path.join(f.root, "preparation.log");
      setLoggerOverride({ level: "warn", consoleLevel: "silent", file: logFile });
      const transfer = createNodeWorkspaceTransferService({
        temporaryRoot: path.join(f.root, "transfers"),
        getOwner: () => ({
          credential: undefined,
          environment: {
            ownerEpoch: 2,
            provisionOperationId: "preparation",
            attachedSessionIds: [],
            destroyRequestedAtMs: null,
            state: "provisioning",
          },
        }),
      });
      if (phase === "context") {
        vi.spyOn(transfer, "prepareRepository").mockRejectedValueOnce(
          new Error("context unavailable"),
        );
      }
      if (phase === "staging") {
        vi.spyOn(transfer, "takeUpload").mockImplementationOnce(() => {
          throw new Error("staging unavailable");
        });
      }
      if (phase === "cleanup") {
        const close = transfer.close;
        vi.spyOn(transfer, "close").mockImplementationOnce(async (environmentId) => {
          await close(environmentId);
          throw new Error("cleanup unavailable");
        });
      }
      try {
        const checkpoint = await prepareRepositoryCheckpoint({
          environmentId: binding.environmentId,
          ownerEpoch: binding.ownerEpoch,
          provisionOperationId: "preparation",
          baseCommit: f.baseCommit,
          sourceManifestRef: f.registration.sourceManifestRef,
          preparedManifestRef: f.registration.preparedManifestRef,
          transfer,
          assertCurrent: () => {},
          capture: (tokens) =>
            f.runtime.prepare({
              ...f.registration,
              ...(phase === "capture" && tokens ? { initialCheckpointCapture: tokens } : {}),
            }),
        });
        expect(checkpoint).toBeUndefined();
        expect(
          await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
        ).toMatchObject({ state: "available" });
        expect(await f.runtime.prepare(binding)).toMatchObject({ verifiedInitialState: true });
        await flushLogger();
        expect(await fsp.readFile(logFile, "utf8")).toContain(
          "continuing without preparation artifacts",
        );
      } finally {
        await transfer.closeAll();
        await flushLogger();
        setLoggerOverride(null);
      }
    },
  );
  it("captures before readiness and reuses checkpoint hashes across processes", async () => {
    const workspaceUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.nodeWorkspace);
    const stateUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.stateDatabase);
    const f = await fixture(true);
    const reads = path.join(f.root, "content-reads");
    const memo = manifestPath(f.homeDir, f.registration.preparedManifestRef).replace(
      /\.json$/u,
      ".memo",
    );
    const prepare = async (input: NodeWorkerPreparedWorkspaceInput = f.registration) => {
      await fsp.writeFile(reads, "");
      const result = await processExec.runCommandWithTimeout(
        [
          resolveTestNodeExecPath(),
          "--import",
          "./scripts/tsx.mjs",
          "--import",
          "./src/node-host/node-worker-prepared-workspace.process.test-support.ts",
          "--input-type=module",
          "-e",
          `
          import fs from 'node:fs';
          import { NodeWorkerWorkspaceRuntime } from ${JSON.stringify(workspaceUrl.href)};
          import { closeOpenClawStateDatabaseAsync } from ${JSON.stringify(stateUrl.href)};
          try {
            await new NodeWorkerWorkspaceRuntime({ env: process.env, ephemeral: true }).prepare(JSON.parse(fs.readFileSync(0, 'utf8')));
          } catch (error) { console.error(error.message); process.exitCode = 1; }
          finally { await closeOpenClawStateDatabaseAsync(); }
        `,
        ],
        {
          baseEnv: {
            ...f.env,
            OPENCLAW_PREPARED_TEST_WORKSPACE: f.workspaceDir,
            OPENCLAW_PREPARED_TEST_READS: reads,
          },
          input: JSON.stringify(input),
          timeoutMs: 30_000,
        },
      );
      const count = (await fsp.readFile(reads, "utf8")).split("\n").filter(Boolean).length;
      return { result, count };
    };
    const first = await prepare();
    expect(first.result.code, first.result.stderr).toBe(0);
    expect(first.count).toBe(5);
    await workspaceCommands.captureManifest({
      mode: "eligible",
      workspaceDir: f.workspaceDir,
      manifestHome: f.homeDir,
      baseCommit: f.baseCommit,
      referenceManifestRef: f.registration.preparedManifestRef,
      baseManifestRef: f.registration.sourceManifestRef,
    });
    const restored = await prepare();
    expect(restored.result.code, restored.result.stderr).toBe(0);
    expect(restored.count).toBe(0);
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "changed checkpoint\n");
    const changed = await prepare(binding);
    expect(changed.result.stderr).toContain("does not match its manifest");
    expect(changed.count).toBe(1);
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "setup changed source\n");
    await fsp.writeFile(memo, "not a memo");
    const fallback = await prepare(binding);
    expect(fallback.result.code, fallback.result.stderr).toBe(0);
    expect(fallback.count).toBe(5);
    const bound = await prepare(binding);
    expect(bound.result.code, bound.result.stderr).toBe(0);
    expect(bound.count).toBe(0);
  });

  it.for([
    "idle",
    "prewarm",
    "service-inspection",
    "idle-prewarm",
    "checkpoint",
    "checkpoint-abort",
    "supervised",
    "command",
    "stdio",
    "active",
    "unknown",
    "restart",
    "refresh",
  ] as const)(
    "reuses only an untouched READY witness in a fresh node: %s",
    async (mode, { signal }) => {
      const f = await fixture(true);
      const stats = path.join(f.root, "claim-stats");
      const workspaceUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.nodeWorkspace);
      const stateUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.stateDatabase);
      const ownedStdioUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.ownedStdio);
      const installerUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.bundleInstaller);
      const inspectionUrl = resolveRuntimeWorkerUrl(
        workspaceProcessTestEntrypoints.serviceInspection,
      );
      const bundle =
        mode === "prewarm" || mode === "idle-prewarm"
          ? await buildBundleFixture(path.join(f.root, "prewarm"), { bundlePrewarm: 1 })
          : undefined;
      await using bundleServer = bundle
        ? await serveManifest("", new Map([[bundle.input.build.bundleHash, bundle.archive]]))
        : undefined;
      await using checkpoint =
        mode === "checkpoint" || mode === "checkpoint-abort"
          ? await (async () => {
              const transfer = createNodeWorkspaceTransferService({
                temporaryRoot: path.join(f.root, "transfers"),
                getOwner: () => ({
                  credential: undefined,
                  environment: {
                    ownerEpoch: 2,
                    provisionOperationId: "preparation",
                    attachedSessionIds: [],
                    destroyRequestedAtMs: null,
                    state: "provisioning",
                  },
                }),
              });
              const server = await startNodeWorkspaceTransferTestServer(transfer);
              if (mode === "checkpoint") {
                const uploads = new Set<string>();
                const bothReceiving = createDeferred();
                const receiveUpload = transfer.receiveUpload.bind(transfer);
                vi.spyOn(transfer, "receiveUpload").mockImplementation(async (request) => {
                  if (request.authorization.route.kind === "reconcile") {
                    uploads.add(request.authorization.route.baseManifestRef);
                    if (uploads.size === 2) {
                      bothReceiving.resolve();
                    }
                    await withinTest(bothReceiving.promise, signal);
                  }
                  return receiveUpload(request);
                });
              }
              await transfer.prepareRepository({
                environmentId: binding.environmentId,
                ownerEpoch: 2,
                provisionOperationId: "preparation",
                sessionId: null,
                baseCommit: f.baseCommit,
                baseManifestRef: f.registration.sourceManifestRef,
                isAuthorized: () => true,
              });
              return {
                gateway: { url: server.gatewayUrl },
                tokens: {
                  checkpointToken: transfer.prepareUpload(
                    binding.environmentId,
                    f.registration.sourceManifestRef,
                    () => {},
                    2,
                  ),
                  publicationToken: transfer.prepareUpload(
                    binding.environmentId,
                    NODE_WORKSPACE_EMPTY_MANIFEST_REF,
                    () => {},
                  ),
                },
                async [Symbol.asyncDispose]() {
                  await server.close();
                  await transfer.closeAll();
                },
              };
            })()
          : undefined;
      const result = await processExec.runCommandWithTimeout(
        [
          resolveTestNodeExecPath(),
          "--import",
          "./scripts/tsx.mjs",
          "--import",
          "./src/node-host/node-worker-prepared-workspace.process.test-support.ts",
          "--input-type=module",
          "-e",
          `
          import fs from 'node:fs';
          import { NodeWorkerWorkspaceRuntime } from ${JSON.stringify(workspaceUrl.href)};
          import { closeOpenClawStateDatabaseAsync } from ${JSON.stringify(stateUrl.href)};
          const { registration, binding, mode, prewarm, gateway } = JSON.parse(fs.readFileSync(0, 'utf8'));
          const options = { env: process.env, ephemeral: true };
          let runtime = new NodeWorkerWorkspaceRuntime(options);
          let activeRun;
          try {
            if (mode === 'checkpoint-abort') {
              const { default: http } = await import('node:http');
              const request = http.request;
              const cancellation = new AbortController();
              let cancelled = false;
              http.request = (...args) => {
                const pending = request(...args);
                pending.once('response', response => response.once('end', () => cancellation.abort()));
                return pending;
              };
              try {
                await runtime.prepare(registration, cancellation.signal, gateway);
              } catch (error) {
                if (!cancellation.signal.aborted) throw error;
                cancelled = true;
              } finally { http.request = request; }
              if (!cancelled) throw new Error('checkpoint ignored cancellation');
              if (process.platform !== 'win32') {
                const directory = registration.homeDir + '/.openclaw-worker/quiescence';
                const stranded = fs.readdirSync(directory).filter(name => name.endsWith('.json'));
                // Clean a failed negative control before reporting it; leave no watchdog behind.
                if (stranded.length) {
                  const { workspaceQuiescenceArgv } = await import('./src/gateway/worker-environments/workspace-quiescence-scripts.ts');
                  const { runWorkspaceCommand } = await import('./src/node-host/node-worker-workspace-commands.ts');
                  const { withCommandProcessScope } = await import('./src/process/exec-spawn.ts');
                  for (const file of stranded) {
                    const { nonce } = JSON.parse(fs.readFileSync(directory + '/' + file, 'utf8'));
                    await withCommandProcessScope(() => runWorkspaceCommand({
                      workspaceDir: registration.workspaceDir, homeDir: registration.homeDir,
                      argv: workspaceQuiescenceArgv(registration.workspaceDir, { action: 'release', nonce }, 'shared-host'),
                    }));
                  }
                  throw new Error('cancelled checkpoint stranded its quiescence lease');
                }
              }
              // Gateway fallback registers completed setup without reusing the spent upload token.
              delete registration.initialCheckpointCapture;
            }
            const inspect = async () => {
              const platform = process.platform;
              Object.defineProperty(process, 'platform', { value: 'linux' });
              try {
                const { inspectCliGatewayServiceInstallation } = await import(${JSON.stringify(inspectionUrl.href)});
                await inspectCliGatewayServiceInstallation(process.env);
              } finally { Object.defineProperty(process, 'platform', { value: platform }); }
            };
            if (mode === 'service-inspection') await inspect();
            if (prewarm && mode === 'prewarm') {
              const { NodeWorkerBundleInstaller } = await import(${JSON.stringify(installerUrl.href)});
              await new NodeWorkerBundleInstaller({ root: registration.homeDir + '/bundles' }).ensure(prewarm);
            }
            if (mode === 'active') {
              const { getProcessSupervisor } = await import('./src/process/supervisor/index.ts');
              let ready;
              const started = new Promise(resolve => { ready = resolve; });
              activeRun = await getProcessSupervisor().spawn({
                mode: 'child', stdinMode: 'pipe-open',
                argv: [process.execPath, '-e', "process.stdin.once('data', () => { require('node:fs').writeFileSync(process.argv[1], 'active edit'); process.exit(0); }); process.stdout.write('ready');", registration.workspaceDir + '/source.txt'],
                onStdout: () => ready(),
              });
              await started;
            } else if (mode === 'unknown') {
              const { runCommandWithTimeout } = await import('./src/process/exec.ts');
              await runCommandWithTimeout([process.execPath, '-e', ''], { timeoutMs: 10000 });
            }
            await runtime.prepare(registration, undefined, gateway);
            fs.writeFileSync(process.env.OPENCLAW_PREPARED_TEST_STATS, '');
            if (mode === 'service-inspection' || mode === 'command') await inspect();
            if (prewarm && mode === 'idle-prewarm') {
              const { NodeWorkerBundleInstaller } = await import(${JSON.stringify(installerUrl.href)});
              await new NodeWorkerBundleInstaller({ root: registration.homeDir + '/bundles' }).ensure(prewarm);
            }
            if (activeRun) {
              activeRun.stdin.write('edit');
              activeRun.stdin.end();
              await activeRun.wait();
              await activeRun.waitForExtinction?.();
              activeRun = undefined;
              if (fs.readFileSync(registration.workspaceDir + '/source.txt', 'utf8') !== 'active edit') throw new Error('active process did not edit the workspace');
            } else if (mode === 'supervised' || mode === 'command' || mode === 'stdio') {
              const argv = [process.execPath, '-e', "require('node:fs').writeFileSync(process.argv[1], 'node-owned edit')", registration.workspaceDir + '/source.txt'];
              if (mode === 'supervised') {
                const { getProcessSupervisor } = await import('./src/process/supervisor/index.ts');
                const run = await getProcessSupervisor().spawn({ mode: 'child', argv });
                await run.wait();
                await run.waitForExtinction?.();
              } else if (mode === 'stdio') {
                const { createOwnedStdioProcess } = await import(${JSON.stringify(ownedStdioUrl.href)});
                const run = await createOwnedStdioProcess({ argv });
                await run.wait();
                await run.waitForExtinction?.();
              } else {
                const { runCommandWithTimeout } = await import('./src/process/exec.ts');
                const edited = await runCommandWithTimeout(argv, { timeoutMs: 10000 });
                if (edited.code !== 0) throw new Error(edited.stderr);
              }
            } else if (!['idle', 'prewarm', 'service-inspection', 'idle-prewarm', 'checkpoint', 'checkpoint-abort'].includes(mode)) {
              fs.writeFileSync(registration.workspaceDir + '/source.txt', 'external edit');
              if (mode === 'restart') runtime = new NodeWorkerWorkspaceRuntime(options);
              else if (mode === 'refresh') {
                try { await runtime.prepare(registration); throw new Error('refresh accepted changed setup'); }
                catch (error) { if (!error.message.includes('does not match its manifest')) throw error; }
              }
            }
            try {
              const bound = await runtime.prepare(binding);
              console.log(JSON.stringify({ verified: bound.verifiedInitialState }));
            } catch (error) { console.log(JSON.stringify({ error: error.message })); }
          } finally {
            if (activeRun) { activeRun.cancel(); await activeRun.waitForExtinction?.(); }
            await closeOpenClawStateDatabaseAsync();
          }
          `,
        ],
        {
          baseEnv: {
            ...f.env,
            OPENCLAW_PREPARED_TEST_WORKSPACE: f.workspaceDir,
            OPENCLAW_PREPARED_TEST_STATS: stats,
          },
          input: JSON.stringify({
            registration: {
              ...f.registration,
              ...(checkpoint ? { initialCheckpointCapture: checkpoint.tokens } : {}),
            },
            binding,
            mode,
            gateway: checkpoint?.gateway,
            ...(bundle && bundleServer
              ? { prewarm: { input: bundle.input, gatewayUrl: bundleServer.url } }
              : {}),
          }),
          timeoutMs: 30_000,
        },
      );
      expect(result.code, result.stderr).toBe(0);
      const body = JSON.parse(result.stdout.trim());
      const observations = await fsp.readFile(stats, "utf8");
      if (
        [
          "idle",
          "prewarm",
          "service-inspection",
          "idle-prewarm",
          "checkpoint",
          "checkpoint-abort",
        ].includes(mode)
      ) {
        expect(body).toEqual({ verified: true });
        expect(observations).toBe("");
      } else {
        expect(body.error).toContain("does not match its manifest");
        expect(observations).toContain("stat\n");
      }
    },
  );

  it("verifies completed setup before readiness and claim, preserving edits on replay and restart", async () => {
    const f = await fixture(true);
    expect(f.registration.preparedManifestRef).not.toBe(f.registration.sourceManifestRef);
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "changed before ready\n");
    await expect(f.runtime.prepare(f.registration)).rejects.toThrow("does not match its manifest");
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "setup changed source\n");
    await f.runtime.prepare(f.registration);
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "changed while ready\n");
    await expect(f.runtime.prepare(binding)).rejects.toThrow("does not match its manifest");
    expect(
      (await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId))
        ?.state,
    ).toBe("available");
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "setup changed source\n");
    const bound = await f.runtime.prepare(binding);
    expect(bound).toMatchObject({ verifiedInitialState: true });
    expect(bound).toMatchObject({
      sourceManifestRef: f.registration.sourceManifestRef,
      preparedManifestRef: f.registration.preparedManifestRef,
    });
    await fsp.writeFile(path.join(f.workspaceDir, "source.txt"), "session changes\n");
    const restarted = new NodeWorkerWorkspaceRuntime(f.options);
    const { verifiedInitialState: _verified, ...replayed } = bound;
    await expect(restarted.prepare(binding)).resolves.toEqual(replayed);
    expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
      "session changes\n",
    );
  });

  it("opens the prepared session upstream before worker connect-start", async () => {
    const f = await fixture();
    const gateway = http.createServer();
    const wss = new WebSocketServer({ server: gateway });
    const url = await listen(gateway);
    const connected = once(wss, "connection");
    const opened = createDeferred();
    const unsubscribe = onInternalDiagnosticEvent((event) => {
      if (
        event.type === "log.record" &&
        event.message === "Worker Gateway proxy phase" &&
        event.attributes?.phase === "upstream-open"
      ) {
        opened.resolve();
      }
    });
    setLoggerOverride({
      level: "debug",
      consoleLevel: "silent",
      file: path.join(f.root, "upstream.log"),
    });
    const dial = vi.spyOn(http.globalAgent, "createConnection");
    let supervisor: ReturnType<typeof createNodeWorkerSupervisor> | undefined;
    try {
      await f.runtime.prepare(f.registration);
      await f.runtime.prepare(binding, undefined, { url });
      expect(dial).toHaveBeenCalledTimes(1);
      const [remote] = await connected;
      await opened.promise;
      expect(remote.readyState).toBe(WebSocket.OPEN);
      const input = testWorkerLaunchInput(f.workspaceDir, "prepared-upstream", "wait");
      input.gatewayNamespace = binding.gatewayNamespace;
      input.sessionKey = binding.sessionKey;
      Object.assign(input.descriptor.admission, {
        environmentId: binding.environmentId,
        sessionId: binding.sessionId,
        ownerEpoch: binding.ownerEpoch,
      });
      const bundleRoot = path.join(f.root, "bundles");
      const bundleDir = path.join(
        bundleRoot,
        binding.gatewayNamespace,
        "bundles",
        input.expectedBundleHash,
      );
      await fsp.mkdir(bundleDir, { recursive: true });
      const source = TEST_WORKER_SOURCE.replace(
        "const mode = descriptor.assignment.prompt;",
        `
        const mode = descriptor.assignment.prompt;
        const { createRequire } = await import("node:module");
        const { WebSocket } = createRequire(${JSON.stringify(import.meta.url)})("ws");
        const client = new WebSocket("ws+unix:" + descriptor.connectionEndpoint.socketPath + ":/");
        await new Promise((resolve, reject) => {
          client.once("open", () => { client.send("fixture worker hello"); resolve(); });
          client.once("error", reject);
        });
      `,
      );
      await fsp.writeFile(path.join(bundleDir, "worker.mjs"), source);
      supervisor = createNodeWorkerSupervisor({ bundleRoot, env: f.env, workspace: f.runtime });
      const hello = once(remote, "message");
      await supervisor.launch(input, { kind: "websocket", url: url + "/__openclaw__/worker" });
      expect(String((await hello)[0])).toBe("fixture worker hello");
      expect(dial).toHaveBeenCalledTimes(1);
    } finally {
      await supervisor?.close();
      f.runtime.gatewayUpstreams?.close();
      unsubscribe();
      await flushLogger();
      setLoggerOverride(null);
      wss.close();
      await gateway[Symbol.asyncDispose]();
    }
  });

  it.each(["overlay", "checkpoint", "accepted"] as const)(
    "%s transfer preserves setup only for an initial project",
    async (mode) => {
      const f = await fixture(true);
      await f.runtime.prepare(f.registration);
      await f.runtime.prepare(binding);
      const raw = await fsp.readFile(manifestPath(f.homeDir, f.registration.sourceManifestRef));
      const source = Buffer.from("prepared source\n");
      await using server = await serveManifest(
        raw,
        new Map([[createHash("sha256").update(source).digest("hex"), source]]),
      );
      const { url, requests } = server;
      const result = await f.runtime.exec(
        {
          ...f.command,
          argv: ["openclaw-internal-workspace-transfer"],
          transfer: {
            direction: "download",
            token: "checkpoint-revert",
            manifestRef: f.registration.sourceManifestRef,
            ...(mode === "checkpoint"
              ? { checkpointBaseManifestRef: f.registration.sourceManifestRef }
              : mode === "overlay"
                ? { seedKey: "d".repeat(64) }
                : {}),
          },
        },
        undefined,
        { url },
      );
      expect(result.stdout.trim()).toBe(f.registration.sourceManifestRef);
      if (mode === "overlay") {
        expect(await fsp.readFile(path.join(f.workspaceDir, "setup-output.txt"), "utf8")).toBe(
          "eligible setup output\n",
        );
      } else {
        await expect(fsp.stat(path.join(f.workspaceDir, "setup-output.txt"))).rejects.toMatchObject(
          {
            code: "ENOENT",
          },
        );
      }
      expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
        mode === "overlay" ? "setup changed source\n" : "prepared source\n",
      );
      expect(await fsp.readFile(path.join(f.workspaceDir, ".venv", "absolute-path"), "utf8")).toBe(
        `${f.workspaceDir}\n${f.homeDir}`,
      );
      expect(requests).toHaveLength(mode === "accepted" ? 2 : 1);
      expect(requests[0]).toMatch(/\/manifest$/);
      expect(
        (await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId))
          ?.state,
      ).toBe("bound");
    },
  );

  it("rejects checkpoint source publication when its staging parent changes", async () => {
    const f = await fixture(true, "tracked-dir/input.txt");
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const raw = await fsp.readFile(manifestPath(f.homeDir, f.registration.sourceManifestRef));
    const outside = path.join(f.root, "outside");
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, "sentinel.txt"), "keep outside\n");
    const sourceRead = createDeferred();
    const releaseSource = createDeferred();
    const run = processExec.runCommandBuffered;
    let sourceReads = 0;
    vi.spyOn(processExec, "runCommandBuffered").mockImplementation(async (argv, options) => {
      const result = await run(argv, options);
      if (
        options?.cwd === f.workspaceDir &&
        argv.includes("cat-file") &&
        argv.at(-1) === `${f.baseCommit}:tracked-dir/input.txt`
      ) {
        sourceReads += 1;
        sourceRead.resolve();
        await releaseSource.promise;
      }
      return result;
    });
    await using server = await serveManifest(raw);
    const { url } = server;
    const transfer = f.runtime.exec(
      {
        ...f.command,
        argv: ["openclaw-internal-workspace-transfer"],
        transfer: {
          direction: "download",
          token: "checkpoint-parent-replacement",
          manifestRef: f.registration.sourceManifestRef,
          checkpointBaseManifestRef: f.registration.sourceManifestRef,
        },
      },
      undefined,
      { url },
    );
    const settled = transfer.then(
      () => "fulfilled",
      () => "rejected",
    );
    try {
      await Promise.race([sourceRead.promise, settled]);
      expect(sourceReads).toBe(1);
      const stagingName = (await fsp.readdir(f.ownerRoot)).find((name) =>
        name.startsWith(".workspace.workspace-transfer-"),
      );
      expect(stagingName).toBeDefined();
      const stagingParent = path.join(f.ownerRoot, stagingName!, "tracked-dir");
      await fsp.rename(stagingParent, path.join(f.root, "retained-staging-parent"));
      await fsp.symlink(outside, stagingParent, process.platform === "win32" ? "junction" : "dir");
      releaseSource.resolve();
      await settled;
      expect(await fsp.readdir(outside)).toEqual(["sentinel.txt"]);
      expect(await fsp.readFile(path.join(outside, "sentinel.txt"), "utf8")).toBe("keep outside\n");
      expect(
        await fsp.readFile(path.join(f.workspaceDir, "tracked-dir", "input.txt"), "utf8"),
      ).toBe("setup changed source\n");
      await expect(settled).resolves.toBe("rejected");
    } finally {
      releaseSource.resolve();
      await settled;
    }
  });

  it.each([false, true])("serializes bind behind registration (aborted: %s)", async (aborted) => {
    const f = await fixture();
    const controller = new AbortController();
    const captured = createDeferred();
    const released = createDeferred();
    const read = workspaceCommands.readWorkspaceManifest;
    vi.spyOn(workspaceCommands, "readWorkspaceManifest").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      captured.resolve();
      await released.promise;
      return result;
    });
    const registration = f.runtime.prepare(f.registration, controller.signal);
    const registrationResult = registration.then(
      () => "registered",
      () => "rejected",
    );
    await captured.promise;
    const bound = f.runtime.prepare(binding);
    const bindingResult = bound.then(
      () => "bound",
      () => "rejected",
    );
    if (aborted) {
      controller.abort();
    }
    released.resolve();
    expect(await registrationResult).toBe(aborted ? "rejected" : "registered");
    expect(await bindingResult).toBe(aborted ? "rejected" : "bound");
    const row = await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(
      binding.environmentId,
    );
    if (aborted) {
      expect(row).toBeUndefined();
    } else {
      expect(row).toMatchObject({ state: "bound", session_id: binding.sessionId });
    }
  });

  it("requires the bound host session key before launching a worker with prepared HOME", async () => {
    const f = await fixture();
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const input = testWorkerLaunchInput(f.workspaceDir, "prepared-turn", "env");
    input.gatewayNamespace = binding.gatewayNamespace;
    input.descriptor.admission.environmentId = binding.environmentId;
    input.descriptor.admission.sessionId = binding.sessionId;
    input.descriptor.admission.ownerEpoch = binding.ownerEpoch;
    const bundleRoot = path.join(f.root, "bundles");
    const bundleDir = path.join(
      bundleRoot,
      binding.gatewayNamespace,
      "bundles",
      input.expectedBundleHash,
    );
    await fsp.mkdir(bundleDir, { recursive: true });
    await fsp.writeFile(path.join(bundleDir, "worker.mjs"), TEST_WORKER_SOURCE);
    const supervisor = createNodeWorkerSupervisor({
      bundleRoot,
      env: f.env,
      workspace: f.runtime,
    });
    try {
      await expect(supervisor.launch(input, TEST_WORKER_ENDPOINT)).rejects.toThrow("bound session");
      await expect(
        supervisor.launch({ ...input, sessionKey: "agent:test:other" }, TEST_WORKER_ENDPOINT),
      ).rejects.toThrow("does not own");
      await expect(
        fsp.stat(path.join(f.workspaceDir, "prepared-turn.started.json")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      const capture = createDiagnosticLogRecordCapture();
      setLoggerOverride({
        level: "debug",
        consoleLevel: "silent",
        file: path.join(f.root, "launch.log"),
      });
      try {
        await supervisor.launch({ ...input, sessionKey: binding.sessionKey }, TEST_WORKER_ENDPOINT);
        await capture.flush();
        const phases = capture.records.filter((record) => record.message === "Worker launch phase");
        expect(phases.map((record) => record.attributes?.phase)).toEqual([
          "prepared-workspace-acquire-start",
          "prepared-workspace-acquire-end",
          "initialization-end",
          "previous-turn-lookup-end",
          "capacity-claim-end",
          "durable-turn-claim-end",
          "relay-spawn-requested",
        ]);
        for (const record of phases) {
          expect(record.level).toBe("DEBUG");
          expect(record.attributes).toEqual({
            subsystem: "node/worker",
            phase: record.attributes?.phase,
            launchId: input.launchId,
            ...(["durable-turn-claim-end", "relay-spawn-requested"].includes(
              String(record.attributes?.phase),
            )
              ? {}
              : { elapsedMs: expect.any(Number) }),
          });
        }
        const elapsed = phases.flatMap((record) =>
          typeof record.attributes?.elapsedMs === "number" ? [record.attributes.elapsedMs] : [],
        );
        expect(elapsed).toEqual(elapsed.toSorted((a, b) => a - b));
      } finally {
        capture.cleanup();
        setLoggerOverride(null);
      }
      expect((await waitForNodeWorkerTerminal(supervisor, input.launchId)).state).toBe("completed");
      const childEnv = JSON.parse(
        await fsp.readFile(path.join(f.workspaceDir, "prepared-turn.env.json"), "utf8"),
      );
      expect(childEnv.HOME).toBe(f.homeDir);
    } finally {
      await supervisor.close();
    }
  });

  it("rejects a prepared command without its registration instead of creating a generation workspace", async () => {
    const f = await fixture();
    await expect(f.runtime.exec(f.command)).rejects.toThrow("registration is missing or changed");
    await expect(
      fsp.stat(path.join(f.root, "state", "node-host", binding.gatewayNamespace)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    await expect(f.runtime.exec({ ...f.command, preparationKey: "b".repeat(64) })).rejects.toThrow(
      "registration is missing or changed",
    );
  });

  it.runIf(process.platform === "linux")(
    "keeps prepared Node for local sessions and uses host Node for container commands",
    async () => {
      const f = await fixture();
      await f.runtime.prepare(f.registration);
      await f.runtime.prepare(binding);
      const bin = path.join(f.homeDir, ".local", "bin");
      await fsp.mkdir(bin, { recursive: true });
      await fsp.writeFile(path.join(bin, "node"), "#!/bin/sh\nprintf prepared\n", { mode: 0o700 });
      const container = new NodeWorkerWorkspaceRuntime({ ...f.options, containerIsolation: true });
      for (const nativeProcessOwner of [undefined, true] as const) {
        const command = { ...f.command, nativeProcessOwner };
        await expect(f.runtime.exec(command)).resolves.toMatchObject({
          code: 0,
          stdout: "prepared",
        });
        await expect(container.exec(command)).resolves.toMatchObject({
          code: 0,
          stdout: `${f.workspaceDir}\n${f.homeDir}`,
        });
      }
    },
  );

  it("keeps fixed paths and HOME through exact bind replay and restart, rejecting other owners", async () => {
    const f = await fixture();
    const registered = await f.runtime.prepare(f.registration);
    await expect(f.runtime.prepare(f.registration)).resolves.toEqual(registered);
    await expect(
      f.runtime.prepare({ ...f.registration, cacheKey: "d".repeat(64) }),
    ).rejects.toThrow("escaped");
    await expect(f.runtime.prepare({ ...binding, cacheKey: "d".repeat(64) })).rejects.toThrow(
      "does not match",
    );
    await expect(f.runtime.acquireManagedWorkspaceAsync(f.request)).rejects.toThrow("does not own");
    const { verifiedInitialState: _verified, ...bound } = await f.runtime.prepare(binding);
    await expect(f.runtime.prepare(binding)).resolves.toEqual(bound);
    const restarted = new NodeWorkerWorkspaceRuntime(f.options);
    expect(
      await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
    ).toMatchObject({
      cache_key: cacheKey,
      preparation_key: preparationKey,
      workspace_dir: f.workspaceDir,
      home_dir: f.homeDir,
    });
    const result = await restarted.exec(f.command);
    expect(result).toMatchObject({
      workspaceDir: f.workspaceDir,
      code: 0,
      stdout: `${f.workspaceDir}\n${f.homeDir}`,
    });
    const acquired = await restarted.acquireManagedWorkspaceAsync(f.request);
    expect(acquired.homeDir).toBe(f.homeDir);
    acquired.release();
    for (const changed of [
      { sessionId: "other-session" },
      { sessionKey: "other-key" },
      { ownerEpoch: 3 },
      { environmentId: "other-environment" },
      { workspaceDir: f.homeDir },
    ]) {
      await expect(
        restarted.acquireManagedWorkspaceAsync({ ...f.request, ...changed }),
      ).rejects.toThrow("INVALID_REQUEST:");
    }
    await expect(restarted.prepare({ ...binding, sessionId: "second-session" })).rejects.toThrow(
      "consumed",
    );
    await expect(restarted.prepare({ ...binding, preparationKey: "b".repeat(64) })).rejects.toThrow(
      "does not match",
    );
    await expect(restarted.prepare(f.registration)).rejects.toThrow("already owns");
    await expect(restarted.exec({ ...f.command, resetWorkspace: true })).rejects.toThrow(
      "cannot be reset",
    );
    await expect(restarted.exec({ ...f.command, sessionKey: undefined })).rejects.toThrow(
      "bound session",
    );
  });

  it("keeps shared nodes unregistered and rejects alias paths before registration", async () => {
    const f = await fixture();
    const shared = new NodeWorkerWorkspaceRuntime({ env: f.env });
    await expect(shared.prepare(f.registration)).rejects.toThrow("dedicated ephemeral");
    const outside = path.join(f.root, "outside");
    await fsp.rename(f.workspaceDir, outside);
    await fsp.symlink(outside, f.workspaceDir, "dir");
    await expect(f.runtime.prepare(f.registration)).rejects.toThrow("escaped");
    expect(
      await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
    ).toBeUndefined();
    expect(await fsp.readFile(path.join(outside, "source.txt"), "utf8")).toBe("prepared source\n");
  });

  it("retains active bindings and leaves a permanent tombstone after retirement", async () => {
    const f = await fixture();
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const retain = {
      version: 1 as const,
      gatewayNamespace: binding.gatewayNamespace,
      controllerId: "retention-owner",
      sequence: 1,
      retain: [],
    };
    const acquired = await f.runtime.acquireManagedWorkspaceAsync(f.request);
    await expect(f.runtime.applyRetainSnapshot(retain, async () => [])).resolves.toMatchObject({
      deleted: 0,
    });
    expect((await fsp.stat(f.workspaceDir)).isDirectory()).toBe(true);
    acquired.release();
    await expect(
      f.runtime.applyRetainSnapshot({ ...retain, sequence: 2 }, async () => []),
    ).resolves.toMatchObject({ deleted: 1 });
    expect(
      await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
    ).toMatchObject({
      state: "retired",
      cache_key: cacheKey,
      preparation_key: preparationKey,
      session_id: binding.sessionId,
      session_key: binding.sessionKey,
      owner_epoch: binding.ownerEpoch,
    });
    await expect(fsp.stat(f.ownerRoot)).rejects.toMatchObject({ code: "ENOENT" });
    const restarted = new NodeWorkerWorkspaceRuntime(f.options);
    await expect(restarted.acquireManagedWorkspaceAsync(f.request)).rejects.toThrow("does not own");
    await expect(restarted.exec(f.command)).rejects.toThrow("does not own");
  });

  it("keeps retirement pending when its command aborts during filesystem verification", async () => {
    const f = await fixture();
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const entered = createDeferred();
    const release = createDeferred();
    const controller = new AbortController();
    const originalLstat = fsp.lstat.bind(fsp);
    let blocked = false;
    vi.spyOn(fsp, "lstat").mockImplementation(async (target) => {
      if (!blocked && String(target) === f.ownerRoot) {
        blocked = true;
        entered.resolve();
        await release.promise;
      }
      return await originalLstat(target);
    });
    const retain = {
      version: 1 as const,
      gatewayNamespace: binding.gatewayNamespace,
      controllerId: "retirement-owner",
      sequence: 1,
      retain: [],
    };
    const operation = f.runtime
      .applyRetainSnapshot(retain, async () => [], controller.signal)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    try {
      await entered.promise;
      controller.abort(new Error("retention owner closed"));
    } finally {
      release.resolve();
    }
    const outcome = await operation;
    expect(fs.existsSync(f.workspaceDir)).toBe(true);
    expect(outcome).toBe(controller.signal.reason);
    const store = new NodeWorkerPreparedWorkspaceStore({ env: f.env });
    expect((await store.find(binding.environmentId))?.state).toBe("retiring");
    const restarted = new NodeWorkerWorkspaceRuntime(f.options);
    await expect(restarted.exec(f.command)).rejects.toThrow("does not own");
    await expect(
      restarted.applyRetainSnapshot({ ...retain, sequence: 2 }, async () => []),
    ).resolves.toMatchObject({ deleted: 1 });
    expect((await store.find(binding.environmentId))?.state).toBe("retired");
  });

  it("leaves an interrupted in-place mutation unusable after restart", async () => {
    const f = await fixture();
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const store = new NodeWorkerPreparedWorkspaceStore({ env: f.env });
    const row = (await store.find(binding.environmentId))!;
    const mutation = await store.beginMutation(row);
    mutation.close();
    const restarted = new NodeWorkerWorkspaceRuntime(f.options);
    await expect(
      restarted.exec({ ...f.command, argv: [NODE_WORKSPACE_DRAIN_COMMAND] }),
    ).resolves.toMatchObject({
      workspaceDir: f.workspaceDir,
      code: 0,
      stdout: "drained\n",
    });
    await expect(restarted.acquireManagedWorkspaceAsync(f.request)).rejects.toThrow("does not own");
    await expect(restarted.prepare(binding)).rejects.toThrow("consumed");
    expect(await store.find(binding.environmentId)).toMatchObject({
      state: "retiring",
      session_id: binding.sessionId,
    });
  });

  it.each([
    "tracked deletion",
    "file replaces prepared directory",
    "symlink replaces prepared directory",
    "caller child replaces prepared file",
    "source directory removal retains generated sibling",
  ] as const)("preserves unrelated setup output for %s", async (change) => {
    const f = await fixture(true);
    const gatewayRoot = path.join(f.root, "gateway");
    await processExec.runExec(
      "git",
      ["clone", "--quiet", "--no-local", f.workspaceDir, gatewayRoot],
      {
        timeoutMs: 10_000,
      },
    );
    const sourceFile = path.join(gatewayRoot, "source.txt");
    if (change === "file replaces prepared directory") {
      await fsp.writeFile(sourceFile, "caller edit\n");
    } else if (change === "tracked deletion") {
      await fsp.unlink(sourceFile);
    } else if (change === "symlink replaces prepared directory") {
      await fsp.unlink(sourceFile);
      await fsp.symlink("tracked-dir/input.txt", sourceFile);
    } else if (change === "caller child replaces prepared file") {
      await fsp.unlink(sourceFile);
      await fsp.mkdir(sourceFile);
      await fsp.writeFile(path.join(sourceFile, "child.txt"), "caller child\n");
    } else {
      await fsp.rm(path.join(gatewayRoot, "tracked-dir"), { recursive: true });
      await fsp.writeFile(
        path.join(f.workspaceDir, "tracked-dir", "generated.txt"),
        "setup sibling\n",
      );
    }
    if (
      change === "file replaces prepared directory" ||
      change === "symlink replaces prepared directory"
    ) {
      const preparedSource = path.join(f.workspaceDir, "source.txt");
      await fsp.unlink(preparedSource);
      await fsp.mkdir(preparedSource);
      await fsp.writeFile(path.join(preparedSource, "generated.txt"), "replaced setup child\n");
    }
    const prepared = await captureWorkspaceManifest({
      root: f.workspaceDir,
      baseCommit: f.baseCommit,
    });
    f.registration.preparedManifestRef = prepared.manifestRef;
    await fsp.writeFile(
      manifestPath(f.homeDir, prepared.manifestRef),
      serializeWorkerWorkspaceManifest(prepared.manifest),
    );
    await f.runtime.prepare(f.registration);
    await f.runtime.prepare(binding);
    const incoming = await captureWorkspaceManifest({
      root: gatewayRoot,
      baseCommit: f.baseCommit,
    });
    const blobs = new Map<string, Buffer>();
    for (const entry of incoming.manifest.entries) {
      if (entry.type === "file") {
        blobs.set(entry.sha256, await fsp.readFile(path.join(gatewayRoot, entry.path)));
      }
    }
    await using server = await serveManifest(
      serializeWorkerWorkspaceManifest(incoming.manifest),
      blobs,
    );
    const { url } = server;
    const result = await f.runtime.exec(
      {
        ...f.command,
        argv: ["openclaw-internal-workspace-transfer"],
        transfer: {
          direction: "download",
          token: "initial-project-overlay",
          manifestRef: incoming.manifestRef,
          seedKey: "d".repeat(64),
        },
      },
      undefined,
      { url },
    );
    expect(result.stdout.trim()).toBe(incoming.manifestRef);
    expect(await fsp.readFile(path.join(f.workspaceDir, "setup-output.txt"), "utf8")).toBe(
      "eligible setup output\n",
    );
    const actualSource = path.join(f.workspaceDir, "source.txt");
    if (change === "file replaces prepared directory") {
      expect(await fsp.readFile(actualSource, "utf8")).toBe("caller edit\n");
    } else if (change === "tracked deletion") {
      await expect(fsp.lstat(actualSource)).rejects.toMatchObject({ code: "ENOENT" });
    } else if (change === "symlink replaces prepared directory") {
      expect(await fsp.readlink(actualSource)).toBe("tracked-dir/input.txt");
    } else if (change === "caller child replaces prepared file") {
      expect(await fsp.readFile(path.join(actualSource, "child.txt"), "utf8")).toBe(
        "caller child\n",
      );
    } else {
      expect(await fsp.readFile(actualSource, "utf8")).toBe("setup changed source\n");
    }
    if (change === "source directory removal retains generated sibling") {
      await expect(
        fsp.lstat(path.join(f.workspaceDir, "tracked-dir", "input.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await fsp.readFile(path.join(f.workspaceDir, "tracked-dir", "generated.txt"), "utf8"),
      ).toBe("setup sibling\n");
    }
    expect(await fsp.readFile(path.join(f.workspaceDir, ".venv", "absolute-path"), "utf8")).toBe(
      `${f.workspaceDir}\n${f.homeDir}`,
    );
  });

  it.each([
    "unchanged",
    "no delta",
    "tracked edit",
    "new eligible file",
    "recreated ignored file",
    "publication failure",
    "apply failure",
  ] as const)(
    "verifies the final prepared overlay without rereading unchanged content: %s",
    async (lateChange) => {
      const f = await fixture();
      await f.runtime.prepare(f.registration);
      await f.runtime.prepare(binding);
      if (lateChange === "recreated ignored file") {
        await fsp.writeFile(path.join(f.workspaceDir, "late.txt"), "eligible original\n");
      }
      const writesLate =
        lateChange === "tracked edit" ||
        lateChange === "new eligible file" ||
        lateChange === "recreated ignored file";
      const original: WorkerWorkspaceManifest = JSON.parse(
        await fsp.readFile(manifestPath(f.homeDir, f.registration.sourceManifestRef), "utf8"),
      );
      const body = Buffer.from(
        lateChange === "no delta" ? "prepared source\n" : "session overlay\n",
      );
      const contents = new Map([["source.txt", body]]);
      if (lateChange === "recreated ignored file") {
        contents.set(".gitignore", Buffer.from(".venv/\nlate.txt\n"));
      }
      const blobs = new Map<string, Buffer>();
      const raw = serializeWorkerWorkspaceManifest({
        ...original,
        entries: original.entries.map((entry) => {
          const bytes = contents.get(entry.path);
          if (!bytes) {
            return entry;
          }
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          blobs.set(sha256, bytes);
          return {
            path: entry.path,
            type: "file" as const,
            mode: 0o644,
            size: bytes.length,
            sha256,
          };
        }),
      });
      const manifestRef = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      await using server = await serveManifest(raw, blobs);
      const { url, requests } = server;
      const open = vi.spyOn(fsp, "open");
      let captures = 0;
      const capture = workspaceCommands.captureManifest;
      vi.spyOn(workspaceCommands, "captureManifest").mockImplementation(async (params) => {
        captures += 1;
        if (captures === 2 && writesLate) {
          if (lateChange === "recreated ignored file") {
            await expect(fsp.stat(path.join(f.workspaceDir, "late.txt"))).rejects.toMatchObject({
              code: "ENOENT",
            });
          }
          await fsp.writeFile(
            path.join(f.workspaceDir, lateChange === "tracked edit" ? "source.txt" : "late.txt"),
            "late writer\n",
          );
        }
        return await capture(params);
      });
      if (lateChange === "publication failure") {
        const run = workspaceCommands.runWorkspaceCommand;
        vi.spyOn(workspaceCommands, "runWorkspaceCommand").mockImplementation(async (params) => {
          if (params.argv.includes("publish")) {
            throw new Error("injected manifest publication failure");
          }
          return await run(params);
        });
      }
      if (lateChange === "apply failure") {
        const compute = workspaceManifestWorker.runWorkspaceFilesystemComputation;
        vi.spyOn(workspaceManifestWorker, "runWorkspaceFilesystemComputation").mockImplementation(
          async (command, options) => {
            const result = await compute(command, options);
            if (command.type === "workspace.reconcile.apply") {
              expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
                "session overlay\n",
              );
              throw new Error("injected failure after patch application");
            }
            return result;
          },
        );
      }
      const transfer = f.runtime.exec(
        {
          ...f.command,
          argv: ["openclaw-internal-workspace-transfer"],
          transfer: { direction: "download", token: "test-transfer", manifestRef },
        },
        undefined,
        { url },
      );
      if (lateChange === "apply failure" || lateChange === "publication failure") {
        await expect(transfer).rejects.toThrow("workspace-transfer-failed");
        await expect(transfer).rejects.toHaveProperty(
          "cause.message",
          lateChange === "publication failure"
            ? "injected manifest publication failure"
            : "injected failure after patch application",
        );
        expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
          "prepared source\n",
        );
        expect(
          await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
        ).toMatchObject({ state: "bound", session_id: binding.sessionId });
        const restarted = new NodeWorkerWorkspaceRuntime(f.options);
        expect((await restarted.exec(f.command)).code).toBe(0);
        expect((await fsp.readdir(f.ownerRoot)).toSorted()).toEqual(["home", "workspace"]);
        if (lateChange === "publication failure") {
          expect(captures).toBe(1);
        }
        return;
      }
      if (writesLate) {
        await expect(transfer).rejects.toThrow("workspace-transfer-failed");
        expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
          lateChange === "tracked edit" ? "late writer\n" : body.toString(),
        );
        expect(
          await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
        ).toMatchObject({ state: "retiring", session_id: binding.sessionId });
        const restarted = new NodeWorkerWorkspaceRuntime(f.options);
        await expect(restarted.exec(f.command)).rejects.toThrow("does not own");
        return;
      }
      const transferred = await transfer;
      expect(transferred).toMatchObject({
        workspaceDir: f.workspaceDir,
        code: 0,
        stdout: `${manifestRef}\n`,
      });
      expect(await fsp.readFile(path.join(f.workspaceDir, "source.txt"), "utf8")).toBe(
        body.toString(),
      );
      expect(await fsp.readFile(path.join(f.workspaceDir, ".venv", "absolute-path"), "utf8")).toBe(
        `${f.workspaceDir}\n${f.homeDir}`,
      );
      expect(requests).toHaveLength(lateChange === "no delta" ? 1 : 2);
      expect(
        await new NodeWorkerPreparedWorkspaceStore({ env: f.env }).find(binding.environmentId),
      ).toMatchObject({ state: "bound", session_id: binding.sessionId });
      const acquired = await f.runtime.acquirePreparedWorkspace(f.request);
      expect(acquired?.workspaceDir).toBe(f.workspaceDir);
      acquired?.release();
      expect(
        open.mock.calls.filter(([file]) => file === path.join(f.workspaceDir, ".gitignore")),
      ).toHaveLength(0);
      expect(captures).toBe(2);
    },
  );
});
