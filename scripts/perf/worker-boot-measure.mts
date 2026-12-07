// Built-worker startup through real WebSocket hello and turn admission, without provider work.
// node --import ./scripts/tsx.mjs scripts/perf/worker-boot-measure.mts <output-root> <bundle> [bundle...]
// --rtt-ms 170 adds a TCP proxy with one RTT of dial latency and RTT/2 in each direction.
// --tls adds a pinned self-signed TLS hop (requires openssl); neither mode models DNS or loss.
// --workspace <fixed checkout> uses the same read-only workspace for all samples; default is empty.
// --fs-counts records JS filesystem calls in a separate instrumented pass (not kernel syscalls).
// Five interleaved fresh processes per bundle after priming. Add --profile for a separate CPU pass.
// Accept lower median/p95 entry-to-admission and CPU, preserving the admission request bytes.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import { loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { WebSocketServer } from "ws";
import {
  WORKER_PROTOCOL_FEATURES,
  WORKER_PUBLIC_INGRESS_PATH,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { projectAgentToolDefinition } from "../../src/agents/prepared-tool-definition.js";
import { createWorkerPlacementTools } from "../../src/worker/worker-placement-tools.js";

const args = process.argv.slice(2);
const tls = args.includes("--tls");
const rttIndex = args.indexOf("--rtt-ms");
const rttMs = rttIndex < 0 ? 0 : Number(args[rttIndex + 1]);
assert(Number.isFinite(rttMs) && rttMs >= 0, "Pass --rtt-ms <nonnegative milliseconds>");
if (rttIndex >= 0) {
  args.splice(rttIndex, 2);
}
const profile = args.includes("--profile");
const countFs = args.includes("--fs-counts");
assert(!(profile && countFs), "Run CPU profiles and filesystem counts separately");
const workspaceIndex = args.indexOf("--workspace");
const workspace = workspaceIndex < 0 ? undefined : path.resolve(args[workspaceIndex + 1]!);
if (workspaceIndex >= 0) {
  assert(args[workspaceIndex + 1], "Pass --workspace <checkout>");
  args.splice(workspaceIndex, 2);
}
const [output, ...entries] = args
  .filter((arg) => arg !== "--profile" && arg !== "--fs-counts" && arg !== "--tls")
  .map((arg) => path.resolve(arg));
assert(output && entries.length, "Pass an output directory and built worker entrypoints");
await mkdir(output, { recursive: true });
const tlsOptions = tls
  ? await (async () => {
      const keyPath = path.join(output, "tls-key.pem");
      const certPath = path.join(output, "tls-cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-subj",
          "/CN=localhost",
          "-days",
          "1",
        ],
        { stdio: "ignore" },
      );
      return { key: await readFile(keyPath), cert: await readFile(certPath) };
    })()
  : undefined;
const rows: Record<string, number | string | boolean | number[]>[] = [];
let admissionBytes: string | undefined;
for (let sample = -1; sample < (profile ? 1 : 5); sample++) {
  for (const entry of sample % 2 === 0 ? entries.toReversed() : entries) {
    const label = String(entries.indexOf(entry));
    const root = path.join(output, `${label}-${sample}`);
    const workspaceDir = workspace ?? root;
    await mkdir(root, { recursive: true });
    const httpsServer = tlsOptions ? https.createServer(tlsOptions) : undefined;
    const gateway = httpsServer
      ? new WebSocketServer({ server: httpsServer })
      : new WebSocketServer({ host: "127.0.0.1", port: 0 });
    if (httpsServer) {
      httpsServer.listen(0, "127.0.0.1");
    }
    await once(httpsServer ?? gateway, "listening");
    const address = (httpsServer ?? gateway).address();
    assert(address && typeof address === "object");
    const peers = new Set<net.Socket>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const delay = (ms: number, action: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        action();
      }, ms);
      timers.add(timer);
    };
    const proxy = net.createServer((client) => {
      peers.add(client);
      // Model the remote TCP handshake as well as application/TLS flight latency.
      client.pause();
      delay(rttMs, () => {
        if (client.destroyed) {
          return;
        }
        const upstream = net.connect(address.port, "127.0.0.1");
        peers.add(upstream);
        for (const [from, to] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          from.on("data", (chunk: Buffer) =>
            delay(rttMs / 2, () => {
              if (!to.destroyed) {
                to.write(chunk);
              }
            }),
          );
          from.on("end", () => delay(rttMs / 2, () => to.end()));
          from.on("error", () => to.destroy());
          from.on("close", () => {
            peers.delete(from);
            to.destroy();
          });
        }
        upstream.once("connect", () => client.resume());
      });
    });
    if (rttMs > 0) {
      await once(proxy.listen(0, "127.0.0.1"), "listening");
    }
    const proxyAddress = proxy.address();
    const port =
      proxyAddress && typeof proxyAddress === "object" ? proxyAddress.port : address.port;
    const policy = {
      workspaceOnly: true,
      readOnly: false,
      applyPatchEnabled: true,
      applyPatchWorkspaceOnly: true,
      imageSanitization: {},
    };
    const execAuthority = { host: "gateway", security: "full", ask: "off" } as const;
    const tools = createWorkerPlacementTools({
      policy,
      cwd: workspaceDir,
      containmentRoot: workspaceDir,
      execAuthority,
      agentId: "boot-agent",
      sessionKey: "boot-session",
      sessionId: "boot-session",
      runId: "boot-run",
    }).map((tool) => ({
      id: tool.name,
      execution: "placement",
      definition: projectAgentToolDefinition(tool),
    }));
    const descriptor = {
      version: 4,
      connectionEndpoint: {
        kind: "websocket",
        url: `${tls ? "wss" : "ws"}://127.0.0.1:${port}${WORKER_PUBLIC_INGRESS_PATH}`,
        ...(tlsOptions
          ? { tlsFingerprint: new X509Certificate(tlsOptions.cert).fingerprint256 }
          : {}),
      },
      admission: {
        environmentId: "boot-environment",
        credential: "synthetic-boot-credential",
        sessionId: "boot-session",
        ownerEpoch: 1,
        rpcSetVersion: WORKER_RPC_SET_VERSION,
        handshake: {
          bundleHash: "a".repeat(64),
          openclawVersion: "boot-bench",
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
      },
      assignment: {
        agentId: "boot-agent",
        runId: "boot-run",
        turnId: "boot-turn",
        operationalRunInstance: { instanceId: "boot-instance", runId: "boot-run" },
        agentRuntimeIdentityToken: "synthetic-runtime-token",
        prompt:
          "Inspect src/worker/worker.runtime.ts and explain the first-turn startup path. Use read and exec as needed; do not edit files.",
        systemPrompt:
          "You are a coding assistant working in an OpenClaw repository. Inspect source before answering. Preserve unrelated work.",
        workspaceDir,
        suppressPromptTranscript: false,
        initialMessages: [],
        modelRef: { provider: "fake", model: "boot-model" },
        inferenceOptions: {},
        transcript: { baseLeafId: null, nextSeq: 1 },
        liveEvents: { ackedSeq: 0, nextSeq: 1 },
        toolAuthority: {
          allowedToolNames: tools.map((tool) => tool.definition.name),
          exec: execAuthority,
        },
      },
    };
    const preAdmissionRequests: string[] = [];
    let helloAt = 0;
    let admitAt = 0;
    gateway.on("connection", (socket) =>
      socket.on("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        if (!admitAt) {
          preAdmissionRequests.push(frame.method);
        }
        let payload;
        if (frame.method === "connect") {
          helloAt = performance.timeOrigin + performance.now();
          payload = {
            type: "worker-hello-ok",
            ...descriptor.admission,
            credential: undefined,
            handshake: undefined,
            protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
            credentialExpiresAtMs: Date.now() + 60000,
            policy: { heartbeatIntervalMs: 60000, maxPayload: 25 * 1024 * 1024 },
            toolSurface: {
              generation: "boot-surface",
              tools,
              presentation: {
                codeMode: {
                  enabled: false,
                  executor: "node",
                  mode: "only",
                  timeoutMs: 10000,
                  memoryLimitBytes: 67108864,
                  maxOutputBytes: 65536,
                  maxSnapshotBytes: 10485760,
                  maxPendingToolCalls: 16,
                  snapshotTtlSeconds: 900,
                  searchDefaultLimit: 8,
                  maxSearchLimit: 50,
                },
                toolSearch: {
                  enabled: false,
                  mode: "tools",
                  searchDefaultLimit: 8,
                  maxSearchLimit: 50,
                },
                forceDirectMessageTool: false,
              },
              policy,
            },
          };
        } else if (frame.method === "worker.turn.admit") {
          admitAt = performance.timeOrigin + performance.now();
          const normalized = JSON.stringify(frame.params).replaceAll(workspaceDir, "<workspace>");
          admissionBytes ??= normalized;
          assert.equal(
            normalized,
            admissionBytes,
            "Startup must preserve the prepared prompt and history",
          );
          payload = { outcome: "block" };
        } else {
          assert.equal(frame.method, "worker.live-event");
          payload = { ackedSeq: frame.params.seq };
        }
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload }));
      }),
    );
    const metrics = path.join(root, "metrics.json");
    const probe = `import {writeFileSync} from 'node:fs';
const entry=performance.timeOrigin+performance.now();
process.once('exit',()=>writeFileSync(${JSON.stringify(metrics)},JSON.stringify({entry,...process.resourceUsage()})));`;
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [
        ...(profile && sample >= 0
          ? ["--cpu-prof", `--cpu-prof-dir=${output}`, `--cpu-prof-name=${label}-turn.cpuprofile`]
          : []),
        "--import",
        `data:text/javascript,${encodeURIComponent(probe)}`,
        ...(countFs
          ? ["--import", fileURLToPath(new URL("./worker-boot-probe.mjs", import.meta.url))]
          : []),
        entry,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
          OPENCLAW_BOOT_FS_COUNTS: countFs ? path.join(root, "fs-counts.json") : undefined,
          OPENCLAW_BOOT_WORKSPACE: workspaceDir,
          NODE_COMPILE_CACHE: path.join(output, "compile-cache"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    try {
      child.stdin.end(JSON.stringify(descriptor));
      const [code] = await once(child, "close");
      assert.equal(code, 0, stderr);
      assert.match(stdout, /"status":"completed"/);
      assert(admitAt > helloAt);
      assert.deepEqual(preAdmissionRequests, ["connect", "worker.turn.admit"]);
      await writeFile(path.join(root, "stderr.log"), stderr);
      const usage = JSON.parse(await readFile(metrics, "utf8"));
      const row = {
        label,
        sample,
        rttMs,
        tls,
        preAdmissionRequests: preAdmissionRequests.length,
        load: loadavg(),
        entryToHelloMs: helloAt - usage.entry,
        helloToAdmitMs: admitAt - helloAt,
        entryToAdmitMs: admitAt - usage.entry,
        cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000,
        maxRssKiB: usage.maxRSS,
        ...(countFs
          ? { fsCounts: JSON.parse(await readFile(path.join(root, "fs-counts.json"), "utf8")) }
          : {}),
      };
      console.log(JSON.stringify(row));
      if (sample >= 0) {
        rows.push(row);
      }
    } finally {
      child.kill();
      for (const timer of timers) {
        clearTimeout(timer);
      }
      for (const peer of peers) {
        peer.destroy();
      }
      if (proxy.listening) {
        await new Promise<void>((resolve) => {
          proxy.close(() => resolve());
        });
      }
      for (const client of gateway.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        gateway.close(() => resolve());
      });
      if (httpsServer) {
        await new Promise<void>((resolve) => {
          httpsServer.close(() => resolve());
        });
      }
    }
  }
}
await writeFile(
  path.join(output, "results.json"),
  JSON.stringify({ entries, workspace, rttMs, tls, rows }, null, 2),
);
