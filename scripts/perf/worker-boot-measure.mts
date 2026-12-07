// Built-worker startup through real WebSocket hello and turn admission, without provider work.
// node --import ./scripts/tsx.mjs scripts/perf/worker-boot-measure.mts <output-root> <bundle> [bundle...]
// Five interleaved fresh processes per bundle after priming. Add --profile for a separate CPU pass.
// Accept lower median/p95 entry-to-admission and CPU, preserving the admission request bytes.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { WebSocketServer } from "ws";
import {
  WORKER_PROTOCOL_FEATURES,
  WORKER_PUBLIC_INGRESS_PATH,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";

const args = process.argv.slice(2);
const profile = args.includes("--profile");
const [output, ...entries] = args
  .filter((arg) => arg !== "--profile")
  .map((arg) => path.resolve(arg));
assert(output && entries.length, "Pass an output directory and built worker entrypoints");
await mkdir(output, { recursive: true });
const rows: Record<string, number | string | number[]>[] = [];
let admissionBytes: string | undefined;
for (let sample = -1; sample < (profile ? 1 : 5); sample++) {
  for (const entry of sample % 2 === 0 ? entries.toReversed() : entries) {
    const label = String(entries.indexOf(entry));
    const root = path.join(output, `${label}-${sample}`);
    await mkdir(root, { recursive: true });
    const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(gateway, "listening");
    const address = gateway.address();
    assert(address && typeof address === "object");
    const descriptor = {
      version: 4,
      connectionEndpoint: {
        kind: "websocket",
        url: `ws://127.0.0.1:${address.port}${WORKER_PUBLIC_INGRESS_PATH}`,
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
        prompt: "Synthetic startup turn",
        workspaceDir: root,
        suppressPromptTranscript: false,
        initialMessages: [],
        modelRef: { provider: "fake", model: "boot-model" },
        inferenceOptions: {},
        transcript: { baseLeafId: null, nextSeq: 1 },
        liveEvents: { ackedSeq: 0, nextSeq: 1 },
        toolAuthority: { allowedToolNames: [] },
      },
    };
    let helloAt = 0;
    let admitAt = 0;
    gateway.on("connection", (socket) =>
      socket.on("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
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
              tools: [],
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
              policy: {
                workspaceOnly: true,
                readOnly: false,
                applyPatchEnabled: true,
                applyPatchWorkspaceOnly: true,
                imageSanitization: {},
              },
            },
          };
        } else if (frame.method === "worker.turn.admit") {
          admitAt = performance.timeOrigin + performance.now();
          const normalized = JSON.stringify(frame.params).replaceAll(root, "<workspace>");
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
        entry,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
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
      const usage = JSON.parse(await readFile(metrics, "utf8"));
      const row = {
        label,
        sample,
        load: loadavg(),
        entryToHelloMs: helloAt - usage.entry,
        helloToAdmitMs: admitAt - helloAt,
        entryToAdmitMs: admitAt - usage.entry,
        cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000,
        maxRssKiB: usage.maxRSS,
      };
      console.log(JSON.stringify(row));
      if (sample >= 0) {
        rows.push(row);
      }
    } finally {
      child.kill();
      for (const client of gateway.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        gateway.close(() => resolve());
      });
    }
  }
}
await writeFile(path.join(output, "results.json"), JSON.stringify({ entries, rows }, null, 2));
