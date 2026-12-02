// Cold Gateway startup and first history RPC on 570 distinct stores. Build the CLI first:
// node --import ./scripts/tsx.mjs scripts/ensure-cli-startup-build.mts
// node --import ./scripts/tsx.mjs scripts/perf/fleet-startup-history.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import {
  publicKeyRawBase64UrlFromEd25519Pem,
  signEd25519Payload,
} from "../../src/infra/ed25519-signature.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { startStartupResumeProvider } from "../lib/gateway-startup-resume.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

const root = mkdtempSync(path.join(tmpdir(), "fleet-startup-history-"));
const provider = await startStartupResumeProvider();
const scopes = ["operator.read", "operator.write", "operator.admin"];
const origin = "https://fleet.example.invalid";
const user = "fleet-benchmark";
const agents = Array.from({ length: 570 }, (_, i) => {
  const id = "fleet-" + String(i).padStart(3, "0");
  return { id, workspace: path.join(root, "workspaces", id) };
});
const identity = {
  id: "openclaw-control-ui",
  mode: "ui",
  version: "benchmark",
  platform: process.platform,
};
const keys = generateKeyPairSync("ed25519");
const publicKey = publicKeyRawBase64UrlFromEd25519Pem(
  keys.publicKey.export({ type: "spki", format: "pem" }),
);
const deviceId = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
async function connect(port: number, deadline: number) {
  while (performance.now() < deadline) {
    const challenge = Promise.withResolvers<{ nonce: string; ts: number }>();
    const c = createGatewayWsClient({
      url: "ws://127.0.0.1:" + port,
      origin,
      openTimeoutMs: 30000,
      handshakeTimeoutMs: 30000,
      headers: {
        "x-forwarded-for": "192.0.2.1",
        "x-forwarded-proto": "https",
        "x-forwarded-user": user,
      },
      onEvent(e) {
        if (
          e.event === "connect.challenge" &&
          isRecord(e.payload) &&
          typeof e.payload.nonce === "string" &&
          typeof e.payload.ts === "number"
        )
          challenge.resolve({ nonce: e.payload.nonce, ts: e.payload.ts });
      },
    });
    try {
      await c.waitOpen();
      const timer = setTimeout(
        () => challenge.reject(new Error("device challenge timed out")),
        12000,
      );
      const { nonce, ts } = await challenge.promise.finally(() => clearTimeout(timer));
      const res = await c.request("connect", {
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        client: identity,
        role: "operator",
        scopes,
        caps: [],
        device: {
          id: deviceId,
          publicKey,
          signedAt: ts,
          nonce,
          signature: signEd25519Payload(
            privateKey,
            buildDeviceAuthPayloadV3({
              deviceId,
              clientId: identity.id,
              clientMode: identity.mode,
              platform: identity.platform,
              role: "operator",
              scopes,
              signedAtMs: ts,
              nonce,
            }),
          ),
        },
      });
      if (res.ok) return c;
      assert(
        isRecord(res.error) && res.error.code === "UNAVAILABLE" && res.error.retryable === true,
        JSON.stringify(res.error),
      );
    } catch (e) {
      if (
        !/ECONNREFUSED|closed before open|ws open timeout|handshake timed out|device challenge timed out|timeout waiting for connect/iu.test(
          String(e),
        )
      ) {
        c.close();
        throw e;
      }
    }
    c.close();
    await delay(250);
  }
  throw new Error("startup connection deadline exceeded");
}
try {
  const configPath = writeGatewayBenchConfig(
    root,
    {
      ...BASE_GATEWAY_BENCH_CONFIG,
      ...provider.config,
      agents: {
        ...provider.config.agents,
        ownership: "explicit",
        defaults: { ...provider.config.agents.defaults, systemAgent: { agentId: "fleet-569" } },
        entries: Object.fromEntries(agents.map(({ id, workspace }) => [id, { workspace }])),
      },
      gateway: {
        ...BASE_GATEWAY_BENCH_CONFIG.gateway,
        controlUi: { enabled: false, allowedOrigins: [origin] },
        trustedProxies: ["127.0.0.1"],
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            allowLoopback: true,
            userHeader: "x-forwarded-user",
            requiredHeaders: ["x-forwarded-proto"],
            allowUsers: [user],
            deviceAutoApprove: { enabled: true, scopes },
          },
          identityScopes: { [user]: scopes },
        },
        roles: {
          default: "administrator",
          definitions: { administrator: { agents: "*", sessions: { others: "view" }, scopes } },
        },
        reload: { mode: "hybrid" },
      },
    },
    {},
  );
  const env = createGatewayBenchEnv(root, configPath, {});
  process.env = { ...env };
  const db = await import("../../src/state/openclaw-agent-db.ts");
  const state = await import("../../src/state/openclaw-state-db.ts");
  const { writeSessionEntry } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-store.ts");
  try {
    for (const [i, { id, workspace }] of agents.entries()) {
      mkdirSync(workspace, { recursive: true });
      const options = { agentId: id, env };
      const database = db.openOpenClawAgentDatabase(options);
      db.runOpenClawAgentWriteTransaction(
        (w) =>
          writeSessionEntry(w, "agent:" + id + ":bench-0", {
            sessionId: "fleet-bench-" + i,
            updatedAt: Date.now(),
            visibility: "shared",
          }),
        options,
      );
      await db.closeOpenClawAgentDatabaseByPathAsync(database.path, id);
      if (i === 0 || i === 1 || i === 569) rmSync(database.path + ".seal", { force: true });
    }
  } finally {
    await db.closeOpenClawAgentDatabasesAsync();
    await state.closeOpenClawStateDatabaseAsync();
  }
  const port = await getFreePort();
  const fd = openSync(path.join(root, "gateway.log"), "wx");
  const startAt = performance.now();
  const deadlineAt = startAt + 1000000;
  const child = spawn(
    process.execPath,
    buildGatewayBenchChildArgs("dist/entry.js", port, [], "trusted-proxy"),
    { env, detached: true, stdio: ["ignore", fd, fd] },
  );
  closeSync(fd);
  let stopping = false;
  const ready = waitForInitialProbe({
    startAt,
    deadlineAt,
    port,
    path: "/readyz",
    isDone: () => stopping || child.exitCode !== null || child.signalCode !== null,
  });
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    client = await connect(port, deadlineAt);
    const key = "agent:fleet-283:latency-probe";
    const idempotencyKey = randomUUID();
    let sent: Awaited<ReturnType<typeof client.request>>;
    let registryRefusals = 0;
    do {
      sent = await client.request(
        "chat.send",
        { sessionKey: key, message: "Reply with the benchmark acknowledgment.", idempotencyKey },
        120000,
      );
      if (sent.ok) break;
      const e = sent.error;
      assert(isRecord(e) && e.code === "UNAVAILABLE", JSON.stringify(e));
      const registry =
        typeof e.message === "string" && e.message.includes("AgentDatabaseRegistryChangedError");
      assert(e.retryable === true || registry, JSON.stringify(e));
      if (registry) registryRefusals++;
      await delay(registry ? 2000 : 250);
    } while (performance.now() < deadlineAt);
    assert(
      sent.ok && isRecord(sent.payload) && typeof sent.payload.runId === "string",
      "chat was not admitted",
    );
    const settled = await client.request(
      "agent.wait",
      { runId: sent.payload.runId, timeoutMs: 180000 },
      182000,
    );
    assert(
      settled.ok && isRecord(settled.payload) && settled.payload.status === "ok",
      "turn did not complete",
    );
    const began = performance.now();
    const history = await client.request("chat.history", { sessionKey: key, limit: 6 }, 150000);
    const historyMs = performance.now() - began;
    const readiness = await ready;
    assert(readiness.status === 200);
    const answered =
      history.ok &&
      isRecord(history.payload) &&
      Array.isArray(history.payload.messages) &&
      history.payload.messages.some(
        (m) =>
          isRecord(m) &&
          m.role === "assistant" &&
          JSON.stringify(m.content).includes("Synthetic restart work complete."),
      );
    console.log(
      "FLEET_SAMPLE",
      JSON.stringify({
        readyMs: readiness.ms,
        historyMs,
        answered,
        registryRefusals,
        ...(!history.ok ? { error: history.error } : {}),
      }),
    );
    assert(answered, "first history did not contain the reply");
  } finally {
    stopping = true;
    client?.close();
    await stopChild(child, { teardownGraceMs: 10000 });
    await ready;
  }
} finally {
  await provider.close();
  try {
    const lines = readFileSync(path.join(root, "gateway.log"), "utf8").split("\n");
    const hits = lines.filter((l) => /REGISTRY_DIAG|registry changed|AgentDatabaseRegistryChanged|ownership is changing/iu.test(l));
    console.log("GATEWAY_LOG_HITS", hits.length);
    for (const l of hits.slice(0, 30)) console.log("GW", l.slice(0, 4000));
  } catch (e) {
    console.log("GATEWAY_LOG_UNREADABLE", String(e));
  }
  rmSync(root, { recursive: true, force: true });
}
