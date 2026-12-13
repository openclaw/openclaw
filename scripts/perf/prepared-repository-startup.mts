// node --import ./scripts/tsx.mjs scripts/perf/prepared-repository-startup.mts <new-root> [files] [samples] [prepared|snapshot|full|refreshed|refresh-full|bind-witness|bind-idle]
// Synthetic-only, no provider. Measures real registration/bind and Gateway startup
// through the node runtime and authenticated loopback workspace-transfer route.
// Set the node's existing trusted-ancestor policy before launch if the scratch root needs it.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPreparedStartupTrace } from "./prepared-startup-trace.mjs";

assert.ok(process.argv[2], "Supply a new fixture directory");
const root = path.resolve(process.argv[2]);
const fileCount = Number(process.argv[3] ?? 64_000);
const sampleCount = Number(process.argv[4] ?? 5);
const mode = process.argv[5] ?? "prepared";
const trustedAncestors = process.env.OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS;
assert.ok(
  [
    "prepared",
    "snapshot",
    "full",
    "refreshed",
    "refresh-full",
    "bind-witness",
    "bind-idle",
  ].includes(mode),
);
const refresh = mode === "refreshed" || mode === "refresh-full";
const prepareArtifacts = mode === "prepared" || mode === "snapshot" || mode === "refreshed";
assert.ok(Number.isSafeInteger(fileCount) && fileCount > 0);
assert.ok(Number.isSafeInteger(sampleCount) && sampleCount > 0);
await fs.mkdir(root, { mode: 0o700 });
process.env.OPENCLAW_STATE_DIR = path.join(root, "gateway-state");
process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.OPENCLAW_PREPARED_STARTUP_TRACE = path.join(root, "steps.jsonl");
const observer = new URL("./prepared-startup-observer.mjs", import.meta.url);
process.env.NODE_OPTIONS =
  `${process.env.NODE_OPTIONS ?? ""} --import=${fileURLToPath(observer)}`.trim();
await import(observer.href);
const trace = createPreparedStartupTrace();
const { createProjectSetupScript } =
  await import("../../src/gateway/worker-environments/project-setup-script.js");
const { NodeWorkerWorkspaceRuntime } = await import("../../src/node-host/node-worker-workspace.js");
const { createNodeWorkerWorkspaceActions } =
  await import("../../src/gateway/worker-environments/node-worker-workspace-actions.js");
const { createNodeWorkspaceTransferService } =
  await import("../../src/gateway/worker-environments/node-workspace-transfer-service.js");
const { createNodeWorkspaceTransferHttpCallback, handleNodeWorkspaceTransferHttpRequest } =
  await import("../../src/gateway/worker-environments/node-workspace-transfer-http.js");
const prepareRepositoryCheckpoint = prepareArtifacts
  ? (await import("../../src/gateway/worker-environments/prepared-repository-checkpoint.js"))
      .prepareRepositoryCheckpoint
  : undefined;
const { syncSessionRepositoryWorkspace } =
  await import("../../src/gateway/worker-environments/repository-workspace-startup.js");
const { withSessionRepositoryPublicationCheckpoint } =
  await import("../../src/gateway/worker-environments/session-repository-checkpoints.js");
const { getSessionRepositoryWorkspaceStore } =
  await import("../../src/state/session-repository-workspaces.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { captureWorkspaceManifest } =
  await import("../../src/gateway/worker-environments/workspace-manifest-worker.js");
const { serializeWorkerWorkspaceManifest } =
  await import("../../src/gateway/worker-environments/workspace-manifest.js");
const { prepareRepositoryWorkerProjectSource } =
  await import("../../src/gateway/worker-environments/repository-project-admission.js");
const rows: Array<Record<string, unknown>> = [];
const { NodeWorkerPreparedWorkspaceStore } =
  await import("../../src/node-host/node-worker-prepared-workspace-store.js");
for (const method of ["find", "register", "bind"] as const) {
  trace.wrap(NodeWorkerPreparedWorkspaceStore.prototype, method, `node DB ${method}`);
}
const gitAuthor = { name: "Synthetic Benchmark", email: "synthetic@example.invalid" };
const url = "https://github.com/example/synthetic.git";
const assertCurrent = () => {};
function createFreshNode(env: NodeJS.ProcessEnv) {
  type Runtime = InstanceType<typeof NodeWorkerWorkspaceRuntime>;
  const child = fork(fileURLToPath(new URL("./prepared-repository-node.mts", import.meta.url)), {
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  child.on("message", (reply: { id: number; value?: unknown; error?: string }) => {
    const operation = pending.get(reply.id)!;
    pending.delete(reply.id);
    if (reply.error) {
      operation.reject(new Error(reply.error));
    } else {
      operation.resolve(reply.value);
    }
  });
  child.on("exit", (code) => {
    for (const operation of pending.values()) {
      operation.reject(new Error(`Node exited: ${code}`));
    }
    pending.clear();
  });
  const call = <T,>(method: string, args: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      child.send({ id, method, args });
    }) as Promise<T>; // The task-owned IPC endpoint dispatches only these typed runtime methods.
  return {
    prepare: (...args: Parameters<Runtime["prepare"]>) =>
      call<Awaited<ReturnType<Runtime["prepare"]>>>("prepare", args),
    exec: (...args: Parameters<Runtime["exec"]>) =>
      call<Awaited<ReturnType<Runtime["exec"]>>>("exec", args),
    launch: () => call<void>("launch", []),
    inspect: () => call<void>("inspect", []),
    quiescence: {
      close: async () => {
        const exited = new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
        });
        await call("close", []);
        await exited;
      },
    },
    processes: { close: async () => {} },
  };
}
try {
  for (let sample = 0; sample < sampleCount; sample++) {
    trace.reset();
    const sampleStartedAt = performance.timeOrigin + performance.now();
    const sampleRoot = path.join(root, String(sample));
    const nodeHome = path.join(sampleRoot, "node");
    const snapshot =
      mode === "snapshot"
        ? { providerId: "synthetic", snapshotId: `snapshot-${sample}` }
        : undefined;
    const identity = {
      gatewayNamespace: "benchmark",
      environmentId: `synthetic-${sample}`,
      preparationKey: "a".repeat(64),
      cacheKey: "c".repeat(64),
    };
    const ownerRoot = path.join(
      nodeHome,
      ".openclaw-worker",
      "prepared",
      identity.gatewayNamespace,
      identity.cacheKey,
    );
    const workspaceDir = path.join(ownerRoot, "workspace");
    const homeDir = path.join(ownerRoot, "home");
    const manifests = path.join(homeDir, ".openclaw-worker", "manifests");
    await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(manifests, { recursive: true, mode: 0o700 });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", workspaceDir, ...args], { encoding: "utf8" }).trim();
    for (let directory = 0; directory < Math.ceil(fileCount / 100); directory++) {
      const dir = path.join(workspaceDir, `d${directory}`);
      await fs.mkdir(dir);
      await Promise.all(
        Array.from({ length: Math.min(100, fileCount - directory * 100) }, (_, entry) =>
          fs.writeFile(path.join(dir, `f${entry}.txt`), `synthetic ${directory}/${entry}\n`),
        ),
      );
    }
    git("init", "--quiet");
    git("add", ".");
    git(
      "-c",
      `user.name=${gitAuthor.name}`,
      "-c",
      `user.email=${gitAuthor.email}`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "synthetic",
    );
    git("remote", "add", "origin", url);
    let baseCommit = git("rev-parse", "HEAD");
    git("checkout", "--quiet", "--detach", baseCommit);
    let base = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
    await fs.writeFile(
      path.join(workspaceDir, "setup.txt"),
      "prepared output must survive recovery\n",
    );
    let prepared = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
    for (const manifest of [base, prepared]) {
      await fs.writeFile(
        path.join(manifests, `${manifest.manifestRef.slice(7)}.json`),
        serializeWorkerWorkspaceManifest(manifest.manifest),
      );
    }
    const env = {
      ...process.env,
      ...(trustedAncestors ? { OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS: trustedAncestors } : {}),
      HOME: nodeHome,
      OPENCLAW_STATE_DIR: path.join(nodeHome, "state"),
    };
    const runtimeOptions = {
      env,
      ephemeral: true,
      filesystemIsolation: process.platform === "linux",
    };
    if (mode === "bind-witness" || mode === "bind-idle") {
      // One unchanged checkout, fresh serving nodes, independent journals. A real
      // launch between READY and claim selects the existing full-walk baseline.
      for (let pairSample = 0; pairSample < sampleCount; pairSample++) {
        const node = createFreshNode({
          ...env,
          OPENCLAW_STATE_DIR: path.join(nodeHome, `witness-state-${pairSample}`),
        });
        const registration = {
          action: "register" as const,
          ...identity,
          workspaceDir,
          homeDir,
          sourceManifestRef: base.manifestRef,
          preparedManifestRef: prepared.manifestRef,
        };
        try {
          if (mode === "bind-idle") {
            await node.inspect();
          }
          const registerStart = performance.now();
          await node.prepare(registration);
          const registrationMs = performance.now() - registerStart;
          if (mode === "bind-idle") {
            await node.inspect();
          }
          const launched = pairSample % 2 === 0;
          if (launched) {
            await node.launch();
          }
          const start = performance.now();
          const result = await node.prepare({
            action: "bind",
            ...identity,
            sessionId: `session-${pairSample}`,
            sessionKey: `agent:main:synthetic-${pairSample}`,
            ownerEpoch: 1,
          });
          assert.equal(result.verifiedInitialState, true);
          assert.equal(result.preparedManifestRef, prepared.manifestRef);
          const row = {
            sample: pairSample,
            launched,
            registrationMs,
            bindMs: performance.now() - start,
          };
          rows.push(row);
          console.log(JSON.stringify(row));
        } finally {
          await node.quiescence.close();
        }
      }
      break;
    }
    let runtime = snapshot ? createFreshNode(env) : new NodeWorkerWorkspaceRuntime(runtimeOptions);
    const phases: Record<string, number> = {};
    const timed = async <T,>(name: string, operation: () => Promise<T>) => {
      const start = performance.now();
      try {
        return await trace.measure(name, operation);
      } finally {
        phases[name] = performance.now() - start;
      }
    };
    const completion = path.join(manifests, "prepared", base.manifestRef.slice(7));
    await fs.mkdir(completion, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(completion, `${prepared.manifestRef.slice(7)}.json`),
      serializeWorkerWorkspaceManifest(prepared.manifest),
    );
    await timed("projectInspection", async () => {
      const output = execFileSync(
        "/bin/sh",
        [
          "-c",
          createProjectSetupScript(
            {
              namespace: identity.gatewayNamespace,
              seedKey: "d".repeat(64),
              preparationKey: identity.preparationKey,
              cacheKey: identity.cacheKey,
              baseCommit,
            },
            true,
          ),
        ],
        { env: { HOME: nodeHome, PATH: process.env.PATH }, encoding: "utf8" },
      );
      assert.equal(JSON.parse(output).preparedManifestRef, prepared.manifestRef);
    });
    let registration = {
      action: "register" as const,
      ...identity,
      workspaceDir,
      homeDir,
      sourceManifestRef: base.manifestRef,
      preparedManifestRef: prepared.manifestRef,
    };
    const session = {
      sessionId: `session-${sample}`,
      sessionKey: `agent:main:synthetic-${sample}`,
      agentId: "main",
      generation: 1,
    };
    let attached = false;
    let refreshing = false;
    const workspaceTransfer = createNodeWorkspaceTransferService({
      temporaryRoot: path.join(sampleRoot, "transfers"),
      getOwner: () => ({
        credential: attached ? { ownerEpoch: 1, sessionId: session.sessionId } : undefined,
        environment: {
          ownerEpoch: 1,
          provisionOperationId: identity.environmentId,
          preparation: { consumedAtMs: null },
          attachedSessionIds: attached ? [session.sessionId] : [],
          destroyRequestedAtMs: null,
          state: attached ? "attached" : refreshing ? "idle" : "provisioning",
        },
      }),
    });
    const callback = createNodeWorkspaceTransferHttpCallback(workspaceTransfer);
    const server = createServer((req, res) => {
      void handleNodeWorkspaceTransferHttpRequest({ req, res, clientIp: "127.0.0.1", callback })
        .then((handled) => {
          if (!handled) {
            res.writeHead(404).end();
          }
        })
        .catch((error: unknown) => {
          res.destroy(error instanceof Error ? error : new Error(String(error)));
        });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      if (refresh) {
        // A was already registered. Simulate the provider completing B in the
        // same unbound checkout, then measure adoption of its replacement baseline.
        await runtime.prepare(registration);
        refreshing = true;
        await fs.writeFile(path.join(workspaceDir, "d0/f0.txt"), "advanced head\n");
        git("add", "d0/f0.txt");
        git(
          "-c",
          `user.name=${gitAuthor.name}`,
          "-c",
          `user.email=${gitAuthor.email}`,
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "-m",
          "advance",
        );
        baseCommit = git("rev-parse", "HEAD");
        await fs.rm(path.join(workspaceDir, "setup.txt"));
        base = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
        await fs.writeFile(
          path.join(workspaceDir, "setup.txt"),
          "prepared output must survive recovery\n",
        );
        prepared = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
        for (const manifest of [base, prepared]) {
          await fs.writeFile(
            path.join(manifests, `${manifest.manifestRef.slice(7)}.json`),
            serializeWorkerWorkspaceManifest(manifest.manifest),
          );
        }
        registration = {
          ...registration,
          sourceManifestRef: base.manifestRef,
          preparedManifestRef: prepared.manifestRef,
        };
      }
      const initialCheckpointRef = await timed("preparation", () =>
        !prepareArtifacts
          ? runtime.prepare(registration).then(() => undefined)
          : prepareRepositoryCheckpoint!({
              ...identity,
              snapshot,
              ownerEpoch: 1,
              provisionOperationId: identity.environmentId,
              baseCommit,
              sourceManifestRef: base.manifestRef,
              preparedManifestRef: prepared.manifestRef,
              transfer: workspaceTransfer,
              assertCurrent,
              capture: (initialCheckpointCapture) =>
                runtime.prepare({ ...registration, initialCheckpointCapture }, undefined, {
                  url: `ws://127.0.0.1:${address.port}`,
                }),
            }),
      );
      if (snapshot) {
        await runtime.quiescence.close();
        identity.environmentId = `fork-${sample}`;
        registration.environmentId = identity.environmentId;
        // Preparation has exited. The restored reserve registers on its serving
        // node with a fresh process-global computation pool, then reports READY.
        runtime = createFreshNode({
          ...env,
          OPENCLAW_STATE_DIR: path.join(nodeHome, "fork-state"),
        });
        await timed("forkRegistration", () => runtime.prepare(registration));
      }
      const store = getSessionRepositoryWorkspaceStore();
      const repository = await store.create({
        ...session,
        url,
        runSetupScript: true,
        assertCurrent,
      });
      // Only source HTTP is substituted. The source/agent admission owners run
      // normally, without reading this host's native GitHub credentials.
      const originalFetch = globalThis.fetch;
      const sourceRequests: string[] = [];
      const tree = git("rev-parse", "HEAD^{tree}");
      globalThis.fetch = async (input) => {
        const pathname = new URL(new Request(input).url).pathname;
        sourceRequests.push(pathname);
        return trace.measure(`source HTTP ${pathname}`, async () => {
          let value: unknown;
          if (pathname === "/repos/example/synthetic") {
            value = {
              node_id: "R_synthetic",
              clone_url: url,
              private: false,
              default_branch: "main",
            };
          } else if (pathname.startsWith("/repos/example/synthetic/commits/")) {
            value = { sha: baseCommit, commit: { tree: { sha: tree } } };
          } else if (pathname === `/repos/example/synthetic/git/trees/${tree}`) {
            value = { sha: tree, truncated: false, tree: [] };
          } else {
            throw new Error(`Unexpected synthetic source request: ${pathname}`);
          }
          return new Response(JSON.stringify(value));
        });
      };
      try {
        const sourceInput = {
          namespace: identity.gatewayNamespace,
          repository: { agentId: session.agentId, url },
          getConfig: () => ({ agents: { entries: { main: { workspace: sampleRoot } } } }),
          assertCurrent,
          readNativeCredential: async () => undefined,
        };
        const admitted = await prepareRepositoryWorkerProjectSource(sourceInput);
        sourceRequests.length = 0;
        await timed("workspacePreparation", async () => {
          await trace.measure("Gateway repository owner", async () => {
            await store.prepare(repository.workspaceId);
          });
          await trace.measure("Gateway source admission", () =>
            prepareRepositoryWorkerProjectSource({
              ...sourceInput,
              knownRecipe: () => ({ setupRecipe: admitted.setupRecipe, recipe: admitted.recipe }),
            }),
          );
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
      attached = true;
      const bound = await timed("bind", () =>
        runtime.prepare({
          action: "bind",
          ...identity,
          sessionId: session.sessionId,
          sessionKey: session.sessionKey,
          ownerEpoch: 1,
        }),
      );
      if (initialCheckpointRef) {
        assert.equal(bound.verifiedInitialState, true);
      }
      const actions = createNodeWorkerWorkspaceActions({
        environmentId: identity.environmentId,
        ownerEpoch: 1,
        sessionId: session.sessionId,
        ownerSignal: new AbortController().signal,
        isOwnerCurrent: () => true,
        workspaceTransfer,
        supportsNativeQuiescence: async () => true,
        supportsGitResults: async () => true,
        runWorkspaceCommand: (command) =>
          trace.measure("node RPC workspace.exec", () =>
            runtime.exec(
              {
                ...identity,
                sessionId: session.sessionId,
                sessionKey: command.sessionKey,
                generation: 1,
                nativeProcessOwner: true,
                argv: [...command.argv],
                input: command.input,
                timeoutMs: command.timeoutMs,
                resetWorkspace: command.resetWorkspace,
                seed: command.seed,
                transfer: command.transfer,
                quiescence: command.quiescence,
              },
              command.signal,
              { url: `ws://127.0.0.1:${address.port}` },
            ),
          ),
      });
      let phase: string | undefined;
      let phaseStart = performance.now();
      const markPhase = (next: string) => {
        const now = performance.now();
        if (phase) {
          phases[phase] = (phases[phase] ?? 0) + now - phaseStart;
        }
        phase = next;
        phaseStart = now;
      };
      await timed("repositoryTotal", () =>
        syncSessionRepositoryWorkspace({
          ...session,
          repository,
          gitAuthor,
          assertCurrent,
          markPhase,
          tunnel: {
            ...actions,
            environmentId: identity.environmentId,
            ownerEpoch: 1,
            stop: async () => {},
          },
          preparedRepository: {
            baseCommit,
            workspaceDir,
            sourceManifestRef: base.manifestRef,
            preparedManifestRef: prepared.manifestRef,
            ...(initialCheckpointRef
              ? {
                  initialCheckpoint: {
                    environmentId: identity.environmentId,
                    ...(snapshot ? { snapshot } : {}),
                  },
                }
              : {}),
          },
        }),
      );
      markPhase("done");
      if (initialCheckpointRef) {
        for (const retired of [
          "repositoryQuiesce",
          "repositoryCheckpointUpload",
          "repositoryPublicationUpload",
          "repositoryCheckpointStage",
          "repositoryVerification",
          "repositoryLocalVerification",
        ]) {
          assert.equal(phases[retired], undefined, `Initial adoption must not repeat ${retired}`);
        }
      }
      const accepted = await store.get(repository.workspaceId);
      assert.equal(accepted?.manifestHash, prepared.manifestRef);
      assert.ok(accepted.checkpointRef);
      await withSessionRepositoryPublicationCheckpoint(
        { workspaceId: repository.workspaceId },
        async (checkpoint) => {
          assert.ok(
            checkpoint.publicationDigest,
            "The benchmark must include successful publication capture",
          );
          assert.ok(checkpoint.gitHistory, "The benchmark must include Git history");
          assert.equal(checkpoint.gitHistory.unavailableReason, undefined);
        },
      );
      const receiptRaw = await fs.readFile(process.env.OPENCLAW_PREPARED_STARTUP_TRACE, "utf8");
      const receipts: Array<{ name: string; startMs: number; elapsedMs: number }> = receiptRaw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      trace.includeReceipts(receipts.filter((receipt) => receipt.startMs >= sampleStartedAt));
      rows.push({ sample, phasesMs: phases, sourceRequests, timingTree: trace.snapshot() });
      trace.print();
      console.log(JSON.stringify(rows.at(-1)));
    } finally {
      await runtime.quiescence.close();
      await runtime.processes.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await workspaceTransfer.closeAll();
    }
  }
} finally {
  await closeOpenClawStateDatabaseAsync();
  trace.close();
}
console.log(
  JSON.stringify(
    {
      fileCount,
      sampleCount,
      mode,
      scope:
        mode === "bind-witness" || mode === "bind-idle"
          ? "Node registration and bind bodies; fresh serving nodes alternate a launch after READY with no launch"
          : "Gateway source preparation, Node bind and repository startup bodies, with authenticated loopback artifact transfer",
      omitted: [
        "Dispatch admission, placement attachment and credential writes",
        mode === "bind-witness" || mode === "bind-idle"
          ? "Gateway source admission, repository startup and artifact transfer"
          : "Source HTTP latency and credential probing: fixed anonymous source responses",
        "Runtime artifact qualification: existing deployment artifact producers are outside this fixture",
        "Node RPC transport latency",
        ...(process.platform === "linux" ? [] : ["Linux filesystem isolation"]),
        "AWS lazy storage reads and production repository content sizes",
        "Cold page cache: fixture creation warms pages; snapshot mode isolates Node/pool memory only",
      ],
      platform: process.platform,
      node: process.version,
      loadAverage: os.loadavg(),
      rows,
    },
    null,
    2,
  ),
);
