import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    candidate: { type: "string" },
    source: { type: "string" },
    "base-head": { type: "string" },
    "candidate-head": { type: "string" },
    "source-head": { type: "string" },
    "state-dir": { type: "string" },
    expect: { type: "string" },
    samples: { type: "string", default: "5" },
  },
});
const script = fileURLToPath(import.meta.url);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (root, ref) =>
  execFileSync("git", ["rev-parse", ref], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const load = (root, relative) => import(pathToFileURL(path.join(root, relative)).href);
async function settle(work) {
  try {
    return { result: await work };
  } catch (error) {
    return { error: String(error) };
  }
}
assert(values["state-dir"], "--state-dir must name a new task-owned directory");
const directory = path.resolve(values["state-dir"]);
mkdirSync(directory);

if (values.base || values.candidate) {
  assert(values.base && values.candidate && !values.source);
  const base = path.resolve(values.base),
    candidate = path.resolve(values.candidate);
  const samples = Number(values.samples);
  assert(Number.isSafeInteger(samples) && samples >= 5);
  const pinnedMain = values["base-head"],
    pinnedCandidate = values["candidate-head"];
  assert.match(pinnedMain ?? "", /^[a-f0-9]{40}$/);
  assert.match(pinnedCandidate ?? "", /^[a-f0-9]{40}$/);
  assert.equal(git(base, "HEAD"), pinnedMain);
  assert.equal(git(candidate, "HEAD"), pinnedCandidate);
  const { summarizeNumbers } = await load(candidate, "scripts/lib/gateway-bench-runtime.ts");
  const reports = [];
  for (let sample = 0; sample < samples; sample++) {
    for (const [name, source, expected, head] of [
      ["base", base, "fails", pinnedMain],
      ["candidate", candidate, "passes", pinnedCandidate],
    ]) {
      const output = path.join(directory, `${sample}-${name}`);
      const child = spawn(
        process.execPath,
        [
          "--import",
          path.join(source, "scripts/tsx.mjs"),
          script,
          "--source",
          source,
          "--source-head",
          head,
          "--state-dir",
          output,
          "--expect",
          expected,
        ],
        {
          cwd: source,
          stdio: "inherit",
          env: { ...process.env, TSX_TSCONFIG_PATH: path.join(source, "tsconfig.json") },
        },
      );
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      assert.equal(code, 0, `${name} sample ${sample} failed`);
      reports.push({
        name,
        sample,
        ...JSON.parse(readFileSync(path.join(output, "report.json"), "utf8")),
      });
    }
  }
  const summary = {};
  for (const name of ["base", "candidate"]) {
    for (const phase of ["setup", "normal", "warm"]) {
      const rows = reports
        .filter((r) => r.name === name)
        .map((r) => r.measurements.find((m) => m.phase === phase));
      summary[`${name}-${phase}`] = Object.fromEntries(
        ["attachCalls", "authorityChecks", "elapsedMs", "cpuMs", "rssMiB"].map((metric) => [
          metric,
          summarizeNumbers(rows.map((r) => r[metric])),
        ]),
      );
    }
  }
  writeFileSync(
    path.join(directory, "comparison.json"),
    JSON.stringify({ pinnedMain, pinnedCandidate, reports, summary }, null, 2),
  );
  console.log(JSON.stringify(summary, null, 2));
} else {
  assert(
    values.source && ["fails", "passes"].includes(values.expect),
    "use --source <checkout> --expect fails|passes",
  );
  await run(path.resolve(values.source));
}

async function run(source) {
  assert.match(values["source-head"] ?? "", /^[a-f0-9]{40}$/);
  assert.equal(git(source, "HEAD"), values["source-head"]);
  assert.equal(
    execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=no"], {
      cwd: source,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim(),
    "",
    "Selected source must be clean",
  );
  const setupStarted = performance.now(),
    setupCpu = process.cpuUsage();
  const { getFreePort } = await load(source, "scripts/lib/gateway-bench-probes.ts");
  const { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } = await load(
    source,
    "scripts/lib/gateway-bench-runtime.ts",
  );
  const port = await getFreePort();
  const token = "synthetic-knowledge-import-proof";
  const workspace = path.join(directory, "workspace");
  const home = path.join(directory, "home");
  for (const folder of [workspace, home]) {
    mkdirSync(folder);
  }
  const configPath = path.join(directory, "openclaw.json");
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  const config = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    ...(proxyUrl ? { proxy: { proxyUrl } } : {}),
    logging: { file: path.join(directory, "gateway.log") },
    gateway: { ...BASE_GATEWAY_BENCH_CONFIG.gateway, auth: { mode: "token", token } },
    agents: {
      defaults: { model: { primary: "synthetic/no-inference" }, skipBootstrap: true },
      entries: { main: { workspace } },
    },
    tools: {
      allow: ["knowledge_status", "knowledge_records", "knowledge_attach_file"],
      fs: { workspaceOnly: true },
    },
    plugins: {
      allow: ["knowledge"],
      slots: { memory: "knowledge" },
      entries: {
        knowledge: {
          enabled: true,
          config: { maintenance: { enabled: false }, recallGate: { mode: "off" } },
        },
      },
    },
    cron: { enabled: false },
  };
  writeFileSync(configPath, JSON.stringify(config));
  const inherited = Object.fromEntries(
    ["TMPDIR", "TMP", "TEMP", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"].flatMap(
      (key) => (process.env[key] ? [[key, process.env[key]]] : []),
    ),
  );
  process.env = createGatewayBenchEnv(home, configPath, {
    startupTrace: false,
    caseEnv: {
      ...inherited,
      OPENCLAW_STATE_DIR: directory,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(source, "extensions"),
    },
  });
  const bytes = Buffer.concat([
    Buffer.from("Synthetic Knowledge import proof 🌱\n".repeat(4096)),
    Buffer.from([0, 255, 128]),
  ]);
  const sha256 = hash(bytes);
  writeFileSync(path.join(workspace, "source.bin"), bytes);
  const probe = workerProbe();
  const { startGatewayServer } = await load(source, "src/gateway/server.ts");
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  const { GatewayClient } = await load(source, "src/gateway/client.ts");
  const ready = Promise.withResolvers();
  const peer = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    clientName: "gateway-client",
    mode: "backend",
    scopes: ["operator.admin"],
    requestTimeoutMs: 120_000,
    onHelloOk: ready.resolve,
    onConnectError: ready.reject,
  });
  const { ensureMcpLoopbackServer, closeMcpLoopbackServer } = await load(
    source,
    "src/gateway/mcp-http.ts",
  );
  const { getActiveMcpLoopbackRuntime } = await load(
    source,
    "src/gateway/mcp-http.loopback-runtime.ts",
  );
  const { activateMcpLoopbackClientGrantCapture } = await load(
    source,
    "src/gateway/mcp-grant-store.ts",
  );
  const { mintCliMcpClientGrant } = await load(source, "src/agents/cli-runner/mcp-client-grant.ts");
  const { prepareSystemAgentRunAdmission } = await load(
    source,
    "src/agents/admitted-run-context.ts",
  );
  const { loadSessionEntry } = await load(source, "src/config/sessions/session-accessor.ts");
  const { resolveSessionStorePathForScope } = await load(
    source,
    "src/config/sessions/session-store-path.ts",
  );
  const report = {
    revision: values["source-head"],
    transportHead: git(source, "HEAD"),
    tree: git(source, "HEAD^{tree}"),
    workloadSha256: hash(readFileSync(script)),
    accessSha256: hash(readFileSync(path.join(source, "extensions/knowledge/src/access.ts"))),
    bytes: bytes.length,
    sha256,
    load: loadavg(),
    measurements: [],
    controls: [],
  };
  const measure = (phase, started, cpu, counts = {}) => {
    const used = process.cpuUsage(cpu);
    return {
      phase,
      attachCalls: 0,
      authorityChecks: 0,
      ...counts,
      elapsedMs: performance.now() - started,
      cpuMs: (used.user + used.system) / 1000,
      rssMiB: process.memoryUsage().rss / 1024 ** 2,
    };
  };
  const active = new Set();
  const action = async (actionId, payload = {}) => {
    const response = await peer.request("plugins.sessionAction", {
      pluginId: "knowledge",
      actionId,
      payload,
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  const grant = async (sessionKey, access, release) => {
    const snapshot = await action("stores_snapshot", { includeRecordCounts: false });
    const committed = release ? probe.grantCommitted(sessionKey, access) : undefined;
    const pending = settle(
      action("stores_grant", {
        sessionKey,
        access,
        expectedRevision: snapshot.grants.revision,
      }),
    );
    if (committed) {
      await Promise.race([
        committed,
        pending.then((early) => {
          throw new Error(`Grant ended before its registry commit: ${JSON.stringify(early)}`);
        }),
      ]);
      release();
    }
    const outcome = await pending;
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result.outcome, "applied", JSON.stringify(outcome.result));
  };
  async function caller(sessionKey) {
    const entry = loadSessionEntry({ agentId: "main", sessionKey });
    assert(entry?.sessionId && entry.chatType === "direct");
    const runId = randomUUID();
    const admission = prepareSystemAgentRunAdmission(
      config,
      runId,
      "main",
      "knowledge-import-benchmark",
    );
    const admittedRunContext = await admission.admit("gateway", `gateway-${runId}`);
    const runtime = getActiveMcpLoopbackRuntime();
    assert(runtime);
    const minted = await mintCliMcpClientGrant(
      {
        config,
        sessionId: entry.sessionId,
        sessionEntry: entry,
        storePath: resolveSessionStorePathForScope({ agentId: "main" }, config),
        senderIsOwner: false,
        admittedRunContext,
        assertCurrent: admission.assertCurrent,
      },
      "main",
      {
        context: {
          sessionKey,
          sessionId: entry.sessionId,
          agentId: "main",
          runId,
          senderIsOwner: false,
          workspaceDir: workspace,
          toolsAllow: ["knowledge_status", "knowledge_records", "knowledge_attach_file"],
        },
        runtimeOwnerToken: runtime.ownerToken,
        toolPolicyConfig: config,
        admittedRunContext,
        assertCurrent: admission.assertCurrent,
      },
    );
    const captureKey = randomUUID();
    assert(
      activateMcpLoopbackClientGrantCapture({
        token: minted.grant.token,
        runtimeOwnerToken: runtime.ownerToken,
        captureKey,
        assertCurrent: admission.assertCurrent,
      }),
    );
    const close = async () => {
      await minted.cleanup();
      admission.close();
      active.delete(close);
    };
    active.add(close);
    return {
      sessionId: entry.sessionId,
      close,
      invoke: async (name, args) => {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${minted.grant.token}`,
            "content-type": "application/json",
            "x-openclaw-cli-capture-key": captureKey,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: randomUUID(),
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        const payload = await response.json();
        assert.equal(response.status, 200, JSON.stringify(payload));
        if (payload.error || payload.result?.isError) {
          throw new Error(JSON.stringify(payload.error ?? payload.result));
        }
        const text = payload.result?.content?.find((item) => item.type === "text")?.text;
        assert.equal(typeof text, "string", JSON.stringify(payload));
        return JSON.parse(text);
      },
    };
  }
  function store(vaultId) {
    using db = new DatabaseSync(path.join(directory, "knowledge", "registry.sqlite"), {
      readOnly: true,
    });
    const row = db.prepare("SELECT root,state_path FROM stores WHERE vault_id=?").get(vaultId);
    assert(row);
    return row;
  }
  function upload(vaultId, requestId) {
    using db = new DatabaseSync(store(vaultId).state_path, { readOnly: true });
    return db
      .prepare(
        "SELECT scope,received,receipt FROM attachment_uploads WHERE request=? ORDER BY scope",
      )
      .all(requestId);
  }
  function verify(vaultId, requestId, partition, result) {
    assert.equal(result.state, "complete");
    assert.equal(result.receivedBytes, bytes.length);
    assert.equal(result.evidence.sha256, sha256);
    assert.deepEqual(
      upload(vaultId, requestId).map((row) => row.scope),
      [partition],
    );
    assert.deepEqual(
      readFileSync(path.join(store(vaultId).root, partition, result.evidence.path)),
      bytes,
    );
  }
  async function imports(widening = false) {
    const sessionKey = `agent:main:knowledge-proof-${randomUUID()}`;
    await peer.request("sessions.create", { key: sessionKey, agentId: "main" });
    const current = await caller(sessionKey);
    await current.invoke("knowledge_records", { limit: 1 });
    const status = await current.invoke("knowledge_status", {});
    assert.match(status.vault, /^[a-f0-9-]{36}$/);
    const input = {
      expectedVaultId: status.vault,
      filePath: "source.bin",
      filename: "original.bin",
      attribution: "Synthetic Gateway import proof",
      sha256,
    };
    const partition = `conversations/${current.sessionId}`;
    if (!widening) {
      report.measurements.push(measure("setup", setupStarted, setupCpu));
      for (const phase of ["normal", "warm"]) {
        const requestId = randomUUID();
        const gate = probe.arm(requestId, false);
        const cpu = process.cpuUsage(),
          started = performance.now();
        const result = await current.invoke("knowledge_attach_file", { ...input, requestId });
        const measurement = measure(phase, started, cpu, gate.counts);
        verify(status.vault, requestId, partition, result);
        assert.equal(gate.counts.attachCalls, Math.ceil(bytes.length / (48 * 1024)) + 1);
        report.measurements.push(measurement);
      }
      await current.close();
      return;
    }
    const requestId = randomUUID();
    const gate = probe.arm(requestId, true);
    const pending = settle(current.invoke("knowledge_attach_file", { ...input, requestId }));
    try {
      const first = await Promise.race([
        gate.hit,
        pending.then((early) => {
          throw new Error(`Import ended before the durable chunk: ${JSON.stringify(early)}`);
        }),
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Durable chunk deadline exceeded")),
            120_000,
          );
          timer.unref();
        }),
      ]);
      assert.equal(first.receivedBytes, 48 * 1024);
      assert.deepEqual(
        upload(status.vault, requestId).map((row) => [row.scope, row.received, row.receipt]),
        [[partition, 48 * 1024, null]],
      );
      await grant(sessionKey, "read-write", gate.release);
    } finally {
      gate.release();
    }
    const outcome = await pending;
    if (values.expect === "passes") {
      verify(status.vault, requestId, partition, outcome.result);
    } else {
      assert.match(outcome.error, /access unavailable|authority|grant|cancel|abort|released/i);
      assert.deepEqual(
        upload(status.vault, requestId).map((row) => [row.scope, row.received, row.receipt]),
        [[partition, 48 * 1024, null]],
      );
    }
    report.controls.push({
      phase: "widening",
      outcome: outcome.error ? "refused" : "complete",
      ...gate.counts,
    });
    await current.close();
    const fresh = await caller(sessionKey),
      freshId = randomUUID();
    verify(
      status.vault,
      freshId,
      "private",
      await fresh.invoke("knowledge_attach_file", { ...input, requestId: freshId }),
    );
    await fresh.close();
    if (values.expect === "fails") {
      await grant(sessionKey, "none");
      const retry = await caller(sessionKey);
      verify(
        status.vault,
        requestId,
        partition,
        await retry.invoke("knowledge_attach_file", { ...input, requestId }),
      );
      await retry.close();
    }
  }
  try {
    peer.start();
    await ready.promise;
    await server.startupSettled;
    const { getActivePluginRegistry } = await load(source, "src/plugins/runtime.ts");
    report.pluginSource = getActivePluginRegistry()?.plugins.find(
      (plugin) => plugin.id === "knowledge",
    )?.source;
    assert.equal(report.pluginSource, path.join(source, "extensions/knowledge/index.ts"));
    await ensureMcpLoopbackServer();
    await imports();
    await imports(true);
    report.loadAfter = loadavg();
    writeFileSync(path.join(directory, "report.json"), JSON.stringify(report, null, 2));
  } finally {
    probe.release();
    for (const close of active) {
      await close();
    }
    peer.stop();
    await closeMcpLoopbackServer();
    await server.close({ reason: "Knowledge import proof complete" });
    probe.restore();
  }
}

function workerProbe() {
  const post = Reflect.get(Worker.prototype, "postMessage"),
    emit = Reflect.get(Worker.prototype, "emit");
  const pending = new WeakMap(),
    grants = new WeakMap();
  let armed, grant;
  Worker.prototype.postMessage = function (message, ...rest) {
    if (
      grant &&
      message?.op === "grant" &&
      message.args?.[0] === grant.sessionKey &&
      message.args?.[1] === grant.access
    ) {
      let calls = grants.get(this);
      if (!calls) {
        grants.set(this, (calls = new Map()));
      }
      calls.set(message.id, grant);
    }
    if (
      armed &&
      message?.type === "call" &&
      message.op === "attach" &&
      message.input?.requestId === armed.requestId
    ) {
      let calls = pending.get(this);
      if (!calls) {
        pending.set(this, (calls = new Map()));
      }
      calls.set(message.id, { gate: armed, offset: message.input.offset });
      armed.counts.attachCalls++;
    }
    return post.call(this, message, ...rest);
  };
  Worker.prototype.emit = function (event, message, ...rest) {
    const committed = event === "message" && grants.get(this)?.get(message?.id);
    if (committed && typeof message.ok === "boolean") {
      grants.get(this).delete(message.id);
      const emitted = emit.call(this, event, message, ...rest);
      if (message.ok) {
        committed.resolve();
      } else {
        committed.reject(new Error(message.message));
      }
      return emitted;
    }
    const call = event === "message" && pending.get(this)?.get(message?.id);
    if (call && message.type === "assert") {
      call.gate.counts.authorityChecks++;
    }
    if (call && typeof message.ok === "boolean") {
      pending.get(this).delete(message.id);
      if (message.ok && call.offset === 0 && !call.gate.released && !call.gate.deliver) {
        call.gate.deliver = () => emit.call(this, event, message, ...rest);
        call.gate.resolve(message.value);
        return true;
      }
    }
    return emit.call(this, event, message, ...rest);
  };
  const release = () => {
    if (!armed) {
      return;
    }
    armed.released = true;
    armed.deliver?.();
  };
  return {
    grantCommitted(sessionKey, access) {
      const { promise, resolve, reject } = Promise.withResolvers();
      grant = { sessionKey, access, resolve, reject };
      return promise;
    },
    arm(requestId, pause) {
      release();
      const { promise, resolve } = Promise.withResolvers();
      armed = {
        requestId,
        resolve,
        counts: { attachCalls: 0, authorityChecks: 0 },
        released: !pause,
      };
      return { hit: promise, counts: armed.counts, release };
    },
    release,
    restore() {
      release();
      Worker.prototype.postMessage = post;
      Worker.prototype.emit = emit;
    },
  };
}
