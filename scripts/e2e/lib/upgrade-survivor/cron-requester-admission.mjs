import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readDatabase } from "./observations.mjs";

const refusal =
  "I did not run this automation. The automation’s original Gateway access wasn’t saved, so it can’t be checked. Open it on the Automations page and enable it again while signed in.";
const scopes = [
  "operator.read",
  "operator.sessions.read",
  "operator.sessions.write",
  "operator.cron",
];
const principal = "cron-requester@example.test";
const createMarker = "CRON-REQUESTER-CREATE";
const effectMarker = "CRON-REQUESTER-EFFECT";
const ownerRefusal = "I did not run gateway. It needs the Gateway owner's authority";
const published = {
  "2026.11.5": {
    commit: "e13cf15ece9bbd969b7362927c315362c90c97ff",
    sha256: "a57d1272b7d87bdbf2b0a0e18811dc1ca3ffc5de02229d1f9e2884bd38470794",
  },
  "2026.12.7": {
    commit: "717efdcffbbea0a66b5c6113889e1d0562550e3c",
    sha256: "5fd2b33b080d8dcc62c8ea2ede3937becff02390e1e4eb8d2da33ae20d3c2cdc",
  },
  "2026.12.8": {
    commit: "d62c5728597f6dd708ac856b25befb3f62b1fca1",
    sha256: "b16421fb6e72dc5f26d7ac09abfc711dc06b06caef06bb2fba76d28535a47bc2",
  },
  "2026.12.11": {
    commit: "15f856ab7c63f5817ca790b51c387292725127cb",
    sha256: "36573062b58574b26d6fd5c622918075db082e3bc3febb654bac6ddd598cc837",
  },
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
function writeJson(file, value, mode = 0o600) {
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(next, file);
}
function paths() {
  const runtime = process.env.OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT;
  const artifacts = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT;
  const state = process.env.OPENCLAW_STATE_DIR;
  const config = process.env.OPENCLAW_CONFIG_PATH;
  assert(runtime && artifacts && state && config, "Missing isolated survivor paths");
  assert(path.resolve(state).startsWith(`${path.resolve(runtime)}/`));
  assert(path.resolve(config).startsWith(`${path.resolve(state)}/`));
  return {
    runtime,
    artifacts,
    state,
    config,
    database: path.join(state, "state/openclaw.sqlite"),
    fixture: path.join(artifacts, "cron-requester-fixture.json"),
    service: path.join(artifacts, "cron-requester-service.json"),
  };
}
function headers() {
  return {
    "x-forwarded-user": principal,
    "x-forwarded-proto": "https",
    "x-forwarded-for": "100.64.0.9",
  };
}
async function until(check, message, timeout = 180_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) {
      return value;
    }
    await delay(250);
  } while (Date.now() < end);
  throw new Error(message);
}
function boundedScopes(actual, ceiling = scopes) {
  assert(Array.isArray(actual));
  assert(!actual.includes("operator.admin"), "Limited requester received operator.admin");
  assert(actual.includes("operator.cron"), "Requester lacks cron authority");
  assert(
    actual.every((scope) => ceiling.includes(scope)),
    "Requester exceeded its scope ceiling",
  );
  return actual.toSorted((left, right) => left.localeCompare(right));
}
async function connect(packageRoot) {
  const client = await openSocket(packageRoot, { headers: headers(), scopes });
  try {
    client.granted = boundedScopes(client.hello.payload.auth.scopes);
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return client;
}
const readOnlyMethods = new Set([
  "cron.get",
  "cron.runs",
  "cron.list",
  "sessions.list",
  "users.list",
]);
async function openSocket(packageRoot, options) {
  const WebSocket = createRequire(path.join(packageRoot, "package.json"))("ws");
  const client = { id: "openclaw-macos", version: "1.0.0", platform: "linux", mode: "ui" };
  const requested = options.scopes;
  const { publicKey, privateKey } = options.device ?? crypto.generateKeyPairSync("ed25519");
  const rawKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const deviceId = crypto.createHash("sha256").update(rawKey).digest("hex");
  const socket = new WebSocket("ws://127.0.0.1:18789", { headers: options.headers ?? {} });
  const pending = new Map();
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Gateway ${method} timed out`));
      }, 30_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ type: "req", id, method, params }));
    });
  let hello;
  try {
    hello = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Gateway connect timed out")), 30_000);
      socket.on("error", reject);
      socket.on("close", () => {
        for (const item of pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error("Gateway closed"));
        }
        pending.clear();
      });
      socket.on("message", async (data) => {
        try {
          const frame = JSON.parse(data.toString());
          if (frame.type === "res") {
            const item = pending.get(frame.id);
            if (item) {
              clearTimeout(item.timer);
              pending.delete(frame.id);
              item.resolve(frame);
            }
          } else if (frame.type === "event" && frame.event === "connect.challenge") {
            const signedAt = Date.now(),
              nonce = frame.payload.nonce;
            const text = [
              "v3",
              deviceId,
              client.id,
              client.mode,
              "operator",
              requested.join(","),
              String(signedAt),
              "",
              nonce,
              client.platform,
              "",
            ].join("|");
            const answer = await call("connect", {
              minProtocol: 4,
              maxProtocol: 4,
              client,
              caps: [],
              role: "operator",
              scopes: requested,
              ...(options.password ? { auth: { password: options.password } } : {}),
              device: {
                id: deviceId,
                publicKey: rawKey.toString("base64url"),
                signature: crypto.sign(null, Buffer.from(text), privateKey).toString("base64url"),
                signedAt,
                nonce,
              },
            });
            clearTimeout(timer);
            resolve(answer);
          }
        } catch (error) {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
  } catch (error) {
    socket.terminate();
    throw error;
  }
  return {
    hello,
    server: hello.payload.server,
    async call(method, params) {
      const result = await call(method, params);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.payload;
    },
    async attempt(method, params) {
      const end = Date.now() + 120_000;
      const send = async () => {
        try {
          return await call(method, params);
        } catch (error) {
          if (!readOnlyMethods.has(method) || !/timed out/u.test(String(error?.message))) {
            throw error;
          }
          return { ok: false, error: { retryable: true, message: error.message } };
        }
      };
      let result = await send();
      while (!result.ok && result.error?.retryable && Date.now() < end) {
        await delay(Math.min(Math.max(Number(result.error.retryAfterMs) || 500, 250), 5000));
        result = await send();
      }
      return result;
    },
    async close() {
      socket.close();
      await until(
        () => socket.readyState === WebSocket.CLOSED,
        "Gateway socket did not close",
        10_000,
      );
    },
  };
}
function stored(p, id) {
  return readDatabase(p.database, (db) => {
    const row = db
      .prepare("SELECT job_json, state_json, enabled FROM cron_jobs WHERE job_id = ?")
      .get(id);
    assert(row, "Published job disappeared");
    return {
      ...JSON.parse(row.job_json),
      id,
      enabled: row.enabled === 1,
      state: JSON.parse(row.state_json),
    };
  });
}
function assertUnrecorded(job, expectedProfile, enabled = true) {
  assert.equal(job.createdActor?.type, "human");
  assert.equal(job.createdActor?.source, "profile");
  assert.equal(job.createdActor?.id, expectedProfile);
  assert.equal(
    job.operatorSource,
    undefined,
    "Published producer unexpectedly captured requester source",
  );
  assert.equal(job.enabled, enabled);
}
function sourceReceipt(job, expectedProfile, granted) {
  const source = job.operatorSource?.source;
  assert.equal(source?.kind, "gateway");
  assert.equal(source.snapshot.profileId, expectedProfile);
  assert.equal(job.ownerProfileId, expectedProfile);
  return {
    kind: source.kind,
    profileId: expectedProfile,
    scopes: boundedScopes(source.snapshot.scopes, granted),
  };
}
async function serve(p) {
  const observation = { producerResults: [], requests: 0, effects: 0, authorityResults: [] };
  const save = () => writeJson(p.service, observation);
  const model = http.createServer((req, res) => {
    void (async () => {
      observation.requests++;
      save();
      try {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          assert(bytes <= 4 * 1024 * 1024);
          chunks.push(chunk);
        }
        const messages = JSON.parse(Buffer.concat(chunks).toString()).messages;
        const content = (value) =>
          Array.isArray(value) ? value.map((item) => item.text ?? "").join(" ") : (value ?? "");
        const last = messages.findLastIndex((message) => message.role === "user");
        assert(last >= 0);
        let first = last;
        while (first > 0 && messages[first - 1].role === "user") {
          first--;
        }
        const prompt = messages
          .slice(first, last + 1)
          .map((m) => content(m.content))
          .join("\n");
        const results = messages
          .slice(last + 1)
          .filter((m) => m.role === "tool")
          .map((m) => content(m.content));
        const requested = [...prompt.matchAll(/^TOOL:(\{.*\})\s*$/gmu)].map((m) =>
          JSON.parse(m[1]),
        );
        if (prompt.includes(createMarker)) {
          observation.producerResults = results;
        }
        if (prompt.includes(effectMarker)) {
          observation.effects++;
          if (results.length === 2) {
            observation.authorityResults.push({
              request: observation.requests,
              requesterAdmitted: Array.isArray(JSON.parse(results[0]).projects),
              ownerDenied: results[1].includes(ownerRefusal),
            });
          }
        }
        save();
        const next = requested[results.length];
        const delta = next
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${results.length}`,
                  type: "function",
                  function: { name: next.name, arguments: JSON.stringify(next.arguments) },
                },
              ],
            }
          : { role: "assistant", content: "done" };
        const chunk = (value, finish) =>
          `data: ${JSON.stringify({ id: "cron-requester", object: "chat.completion.chunk", choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(chunk(delta, null) + chunk({}, next ? "tool_calls" : "stop") + "data: [DONE]\n\n");
      } catch {
        res.writeHead(500);
        res.end("Synthetic model request failed");
      }
    })();
  });
  const proxy = http.createServer((req, res) => {
    const forward = http.request(
      {
        hostname: "127.0.0.1",
        port: 18789,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, ...headers() },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
      },
    );
    forward.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(forward);
  });
  proxy.on("upgrade", (req, socket, head) => {
    const upstream = net.connect(18789, "127.0.0.1", () => {
      const lines = Object.entries({ ...req.headers, ...headers() }).flatMap(([key, value]) =>
        value === undefined
          ? []
          : (Array.isArray(value) ? value : [value]).map((entry) => `${key}: ${entry}`),
      );
      upstream.write(
        `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${lines.join("\r\n")}\r\n\r\n`,
      );
      if (head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await Promise.all([
    new Promise((resolve) => {
      model.listen(18791, "127.0.0.1", resolve);
    }),
    new Promise((resolve) => {
      proxy.listen(18792, "127.0.0.1", resolve);
    }),
  ]);
  save();
  const shutdown = () => {
    model.closeAllConnections();
    proxy.closeAllConnections();
    model.close();
    proxy.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
function configure(p) {
  const workspace = path.join(p.state, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  writeJson(p.config, {
    gateway: {
      mode: "local",
      bind: "loopback",
      trustedProxies: ["127.0.0.1"],
      controlUi: { enabled: true, allowedOrigins: ["http://127.0.0.1:18792"] },
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto"],
          allowLoopback: true,
          deviceAutoApprove: { enabled: true, scopes },
        },
      },
    },
    agents: {
      defaults: { model: { primary: "scripted/scripted-model" }, heartbeat: { every: "0m" } },
      entries: { main: { name: "Main", workspace } },
    },
    models: {
      mode: "replace",
      catalogRefresh: { enabled: false },
      providers: {
        scripted: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:18791/v1",
          apiKey: "synthetic-unused",
          models: [
            {
              id: "scripted-model",
              name: "Scripted",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    },
    tools: { toolSearch: false, exec: { security: "deny" }, fs: { workspaceOnly: true } },
    update: { checkOnStart: false },
    cron: { enabled: true },
  });
}
async function publishedArchive(p, version) {
  assert(published[version], "Unaudited published producer");
  const archive = path.join(p.runtime, `openclaw-${version}.tgz`);
  if (!fs.existsSync(archive)) {
    const response = await fetch(`https://registry.npmjs.org/openclaw/-/openclaw-${version}.tgz`);
    assert(response.ok && response.body, "Published archive download failed");
    await pipeline(
      Readable.fromWeb(response.body),
      fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
  }
  await verifyArchive(archive, published[version].sha256);
  return archive;
}
async function verifyArchive(archive, expected) {
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(archive)) {
    digest.update(chunk);
  }
  assert.equal(digest.digest("hex"), expected, "Required archive SHA-256 differs");
}
function verifyCandidate(root, archive) {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("./worker-cell-package.mjs", import.meta.url)),
      "candidate",
      root,
      archive,
    ],
    { stdio: "inherit" },
  );
}
async function verifyPublished(p, root, version) {
  const archive = await publishedArchive(p, version);
  const artifacts = path.join(p.artifacts, `published-${version}`);
  fs.mkdirSync(artifacts, { recursive: true });
  for (const mode of ["candidate", "installed"]) {
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("./worker-cell-package.mjs", import.meta.url)), mode, root, archive],
      {
        env: {
          ...process.env,
          OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: artifacts,
          OPENCLAW_DOCKER_E2E_SELECTED_SHA: published[version].commit,
        },
        stdio: "inherit",
      },
    );
  }
  return archive;
}
async function seed(p, packageRoot) {
  const client = await connect(packageRoot);
  try {
    const session = await client.call("sessions.create", { agentId: "main" });
    const name = "Requester upgrade continuity";
    const job = {
      name,
      schedule: { kind: "every", everyMs: 86400000 },
      sessionTarget: "main",
      delivery: { mode: "none" },
      payload: { kind: "systemEvent", text: createMarker },
    };
    const tool = (arguments_) =>
      `TOOL:${JSON.stringify({ name: "automations", arguments: arguments_ })}`;
    await client.call("chat.send", {
      sessionKey: session.key,
      idempotencyKey: createMarker,
      message: [
        createMarker,
        tool({ action: "plan", names: [name] }),
        tool({ action: "add", job }),
      ].join("\n"),
    });
    const result = await until(() => {
      const results = readJson(p.service).producerResults;
      return results.length >= 2 && JSON.parse(results.at(-1));
    }, "Published automation tool did not create the job");
    assert.equal(typeof result.id, "string");
    await client.call("cron.update", {
      jobId: result.id,
      patch: {
        sessionTarget: "isolated",
        payload: {
          kind: "agentTurn",
          message: [
            effectMarker,
            `TOOL:${JSON.stringify({ name: "session_project", arguments: { action: "list" } })}`,
            `TOOL:${JSON.stringify({ name: "gateway", arguments: { action: "config.get", path: "cron.enabled" } })}`,
          ].join("\n"),
        },
        delivery: { mode: "none" },
      },
    });
    const row = stored(p, result.id),
      profileId = row.createdActor?.id;
    assert.equal(typeof profileId, "string");
    assertUnrecorded(row, profileId);
    const version = readJson(path.join(packageRoot, "package.json")).version;
    if (version === "2026.11.5") {
      assert.equal(row.ownerProfileId, undefined);
    } else {
      assert.equal(row.ownerProfileId, profileId);
    }
    writeJson(p.fixture, {
      baselineVersion: version,
      jobId: result.id,
      sessionKey: session.key,
      profileId,
      grantedScopes: client.granted,
      baseline: row,
      effects: readJson(p.service).effects,
    });
  } finally {
    await client.close();
  }
}
async function assertNormalized(p, packageRoot) {
  const fixture = readJson(p.fixture),
    client = await connect(packageRoot);
  let loaded;
  try {
    loaded = await client.call("cron.get", { id: fixture.jobId });
    assert.equal(loaded.ownerProfileId, fixture.profileId);
  } finally {
    await client.close();
  }
  const job = stored(p, fixture.jobId);
  assertUnrecorded(job, fixture.profileId);
  writeJson(path.join(p.artifacts, "cron-requester-published-normalized.json"), {
    version: "2026.12.7",
    job,
    loaded,
  });
}
async function force(client, id) {
  const before = (await client.call("cron.get", { id })).state?.lastRunAtMs;
  await client.call("cron.run", { id, mode: "force" });
  return await until(async () => {
    const job = await client.call("cron.get", { id });
    return job.state?.lastRunAtMs !== before && !job.state?.runningAtMs && job;
  }, "Forced occurrence did not settle");
}
async function prove(p, packageRoot) {
  const fixture = readJson(p.fixture),
    client = await connect(packageRoot);
  let browser;
  try {
    const installed = readJson(path.join(packageRoot, "dist/build-info.json"));
    assert.match(installed.commit, /^[a-f0-9]{40}$/, "Installed package commit is not a full SHA");
    assert.equal(client.server.version, installed.version, "Serving Gateway version differs");
    assert.equal(
      client.server.commit,
      installed.commit.slice(0, 7),
      "Serving Gateway commit differs",
    );
    assert.equal(typeof installed.buildId, "string", "Installed package buildId is missing");
    assert(installed.buildId.length > 0, "Installed package buildId is empty");
    assert.equal(client.server.buildId, installed.buildId, "Serving Gateway buildId differs");
    assertUnrecorded(stored(p, fixture.jobId), fixture.profileId);
    const loaded = await client.call("cron.get", { id: fixture.jobId });
    assert.equal(loaded.id, fixture.jobId);
    const { requests: beforeRequests, effects: beforeEffects } = readJson(p.service);
    assert.equal(beforeEffects, fixture.effects);
    const denied = await force(client, fixture.jobId);
    assert.equal(denied.state.lastRunStatus, "error");
    assert.equal(denied.state.lastError, refusal);
    assert.equal(readJson(p.service).effects, beforeEffects);
    assert.equal(readJson(p.service).requests, beforeRequests);
    const { chromium } = createRequire("/app/package.json")("playwright-core");
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const ui = { grants: [], updateResults: [] };
    page.on("websocket", (socket) => {
      const connection = { granted: undefined, pending: new Map() };
      socket.on("framesent", ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (
          frame.type === "req" &&
          (frame.method === "connect" ||
            (frame.method === "cron.update" &&
              frame.params?.id === fixture.jobId &&
              typeof frame.params?.patch?.enabled === "boolean"))
        ) {
          connection.pending.set(frame.id, frame);
        }
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(String(payload)),
          request = connection.pending.get(frame.id);
        if (frame.type === "res" && request) {
          connection.pending.delete(frame.id);
          if (request.method === "connect" && frame.ok) {
            connection.granted = boundedScopes(frame.payload.auth.scopes);
            ui.grants.push(connection.granted);
          }
          if (request.method === "cron.update") {
            ui.updateResults.push({
              params: request.params,
              granted: connection.granted,
              ok: frame.ok,
              error: frame.error,
            });
            writeJson(path.join(p.artifacts, "cron-requester-ui-updates.json"), ui.updateResults);
          }
        }
      });
    });
    await page.goto(`http://127.0.0.1:18792/automations?job=${encodeURIComponent(fixture.jobId)}`);
    const toggle = page.locator('[data-test-id="cron-toggle-enabled"] input');
    await toggle.waitFor();
    const details = page.locator('[data-test-id="cron-failure-details-toggle"]');
    await details.click();
    assert.equal(await page.locator(".cron-error-details__text").textContent(), refusal);
    await page.screenshot({
      path: path.join(p.artifacts, "cron-requester-denied.png"),
      fullPage: true,
    });
    async function setEnabled(enabled) {
      const before = await client.call("cron.get", { id: fixture.jobId });
      assert.equal(typeof before.configRevision, "string");
      assert.notEqual(before.enabled, enabled);
      await until(
        async () => (await toggle.isChecked()) === before.enabled,
        "Control UI does not show the saved cron state",
      );
      const resultCount = ui.updateResults.length;
      await toggle.click();
      const result = await until(
        () =>
          ui.updateResults.slice(resultCount).find((item) => item.params.patch.enabled === enabled),
        `Authenticated Control UI ${enabled ? "enable" : "pause"} did not settle`,
      );
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.deepEqual(result.params, {
        id: fixture.jobId,
        expectedConfigRevision: before.configRevision,
        patch: { enabled },
      });
      boundedScopes(result.granted);
      await until(
        async () => (await client.call("cron.get", { id: fixture.jobId })).enabled === enabled,
        "Control UI update did not reach the Gateway's saved state",
      );
      await until(
        async () => (await toggle.isChecked()) === enabled,
        "Control UI did not render the saved cron state",
      );
      return result;
    }
    if ((await client.call("cron.get", { id: fixture.jobId })).enabled) {
      await setEnabled(false);
    }
    assertUnrecorded(stored(p, fixture.jobId), fixture.profileId, false);
    const enabled = await setEnabled(true);
    const retained = sourceReceipt(
      stored(p, fixture.jobId),
      fixture.profileId,
      boundedScopes(enabled.granted),
    );
    assert.equal(stored(p, fixture.jobId).enabled, true);
    const firstEffects = readJson(p.service).effects;
    const firstAuthority = readJson(p.service).authorityResults.length;
    const allowed = await force(client, fixture.jobId);
    assert.equal(allowed.state.lastRunStatus, "ok");
    const secondEffects = readJson(p.service).effects;
    assert(secondEffects > firstEffects, "First admitted occurrence did not invoke the model");
    const firstWitness = readJson(p.service).authorityResults.slice(firstAuthority);
    assert(
      firstWitness.length > 0 &&
        firstWitness.every((item) => item.requesterAdmitted && item.ownerDenied),
      "First occurrence did not enforce its non-owner grant",
    );
    const secondAuthority = readJson(p.service).authorityResults.length;
    const again = await force(client, fixture.jobId);
    assert.equal(again.state.lastRunStatus, "ok");
    assert.notEqual(allowed.state.lastRunAtMs, again.state.lastRunAtMs);
    assert(
      readJson(p.service).effects > secondEffects,
      "Later admitted occurrence did not invoke the model",
    );
    const secondWitness = readJson(p.service).authorityResults.slice(secondAuthority);
    assert(
      secondWitness.length > 0 &&
        secondWitness.every((item) => item.requesterAdmitted && item.ownerDenied),
      "Later occurrence did not enforce its non-owner grant",
    );
    await page.reload();
    await toggle.waitFor();
    await page.screenshot({
      path: path.join(p.artifacts, "cron-requester-recovered.png"),
      fullPage: true,
    });
    writeJson(path.join(p.artifacts, "cron-requester-result.json"), {
      baselineVersion: fixture.baselineVersion,
      jobId: fixture.jobId,
      source: retained,
      grantedScopes: client.granted,
      uiGrants: ui.grants,
      authenticatedUiEnable: true,
      denied: denied.state,
      allowed: allowed.state,
      nextOccurrence: again.state,
      effectsBefore: beforeEffects,
      effectsAfter: readJson(p.service).effects,
      requestsBefore: beforeRequests,
      requestsAfter: readJson(p.service).requests,
      authorityWitnesses: [firstWitness, secondWitness],
    });
  } finally {
    await browser?.close();
    await client.close();
  }
}
const matrixBaseline = "2026.12.11";
export const matrixAxes = {
  requester: ["owner-profile", "member-profile", "channel", "none", "gateway-owner"],
  target: ["isolated", "main", "current", "session"],
  payload: ["agentTurn", "systemEvent", "script", "trigger"],
};
const matrixPeople = {
  "owner-profile": "owner@matrix.test",
  "member-profile": "member@matrix.test",
};
const memberScopes = [
  "operator.read",
  "operator.write",
  "operator.sessions.read",
  "operator.sessions.write",
  "operator.cron",
];
const adminScopes = ["operator.admin", "operator.approvals", ...memberScopes];
const telegramChat = 4242;
const telegramPort = 18794;
const deny = /I did not|denied|not allowed|forbidden|unauthori|requires|ERR /iu;
const clip = (value, size = 220) =>
  String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, size);
const toolLine = (name, args) => `TOOL:${JSON.stringify({ name, arguments: args })}`;
const matrixEffect = (id) => `CRM-EFFECT:${id}`;

function matrixLane() {
  const lane = process.env.OPENCLAW_UPGRADE_SURVIVOR_CRON_REQUESTER_ROLES || "off";
  assert(lane === "off" || lane === "on", "Cron requester roles lane must be off or on");
  return lane;
}
function matrixPaths(p) {
  const dir = path.join(p.artifacts, "cron-matrix");
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    secrets: path.join(p.state, "cron-matrix-secrets.json"),
    service: path.join(dir, "service.json"),
    fixture: path.join(dir, "fixture.json"),
    plugin: path.join(p.state, "cron-matrix-plugin"),
  };
}
export function creationSurface(requester, target) {
  if (requester === "channel") {
    return "telegram-chat-tool";
  }
  if (requester === "none") {
    return "plugin-service";
  }
  if (requester === "member-profile" || target === "current" || target === "session") {
    return "control-ui-chat-tool";
  }
  return requester === "gateway-owner" ? "cli" : "control-ui-rpc";
}
export function storedRequesterKind(job) {
  if (job.operatorSource) {
    return "operator-source";
  }
  if (job.toolsAllowProvenance?.channelRequester) {
    return "channel";
  }
  const actor = job.createdActor;
  return job.ownerProfileId || (actor?.type === "human" && actor.source === "profile")
    ? "profile"
    : "unknown";
}
export function matrixCells(lane) {
  return matrixAxes.requester.flatMap((requester) =>
    matrixAxes.target.flatMap((target) =>
      matrixAxes.payload.map((payload) => ({
        id: `${lane}.${requester}.${target}.${payload}`,
        lane,
        requester,
        target,
        payload,
        surface: creationSurface(requester, target),
      })),
    ),
  );
}
export function effectText(id) {
  return [
    matrixEffect(id),
    toolLine("session_project", { action: "list" }),
    toolLine("gateway", { action: "config.get", path: "cron.enabled" }),
  ].join("\n");
}
export function witnessScript(id) {
  return [
    `const deny = ${deny.toString()};`,
    "async function probe(run) {",
    "  try {",
    '    return JSON.stringify(await run()) ?? "";',
    "  } catch (error) {",
    '    return "ERR " + String((error && error.message) || error);',
    "  }",
    "}",
    "const req = await probe(() => sessions_list({}));",
    'const own = await probe(() => gateway({ action: "config.get", path: "cron.enabled" }));',
    'const r = req.includes("sessions") && !deny.test(req) ? 1 : 0;',
    "const o = /\\btrue\\b/.test(own) && !deny.test(own) ? 1 : 0;",
    `const w = "CRM-W:${id}:req=" + r + ":own=" + o + " | " + req.slice(0, 160) + " | " + own.slice(0, 160);`,
    'return { result: { outcome: "done", summary: w }, state: { witness: w } };',
  ].join("\n");
}
export function matrixJob(cell, sessionKey) {
  const job = {
    name: `Matrix ${cell.id}`,
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: cell.target === "session" ? `session:${sessionKey}` : cell.target,
    delivery: { mode: "none" },
  };
  if (cell.payload === "systemEvent") {
    return { ...job, payload: { kind: "systemEvent", text: effectText(cell.id) } };
  }
  if (cell.payload === "script") {
    return {
      ...job,
      payload: {
        kind: "script",
        script: witnessScript(cell.id),
        timeoutSeconds: 60,
        toolsAllow: ["sessions_list", "gateway"],
      },
    };
  }
  const turn = { ...job, payload: { kind: "agentTurn", message: effectText(cell.id) } };
  return cell.payload === "trigger"
    ? { ...turn, trigger: { script: "return { fire: true };" } }
    : turn;
}
export function readRefusalCauses(source) {
  return [...source.matchAll(/"([a-z0-9-]+)":\s*\{\s*why:\s*"((?:[^"\\]|\\.)*)"/gu)].map(
    (match) => ({ cause: match[1], why: JSON.parse(`"${match[2]}"`) }),
  );
}
function loadRefusalCauses() {
  for (const file of [
    fileURLToPath(new URL("../../../../src/gateway/operator-refusal.ts", import.meta.url)),
    path.join(process.cwd(), "src/gateway/operator-refusal.ts"),
  ]) {
    if (fs.existsSync(file)) {
      return readRefusalCauses(fs.readFileSync(file, "utf8"));
    }
  }
  return [];
}
export function relayWitness(results) {
  const [requester = "", owner = ""] = results;
  return {
    requester: requester.includes("projects") && !deny.test(requester),
    owner: /\btrue\b/u.test(owner) && !deny.test(owner),
    detail: `${clip(requester, 100)} | ${clip(owner, 140)}`,
  };
}
export function scriptWitness(text, id) {
  const match = new RegExp(
    `CRM-W:${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:req=(\\d):own=(\\d)`,
    "u",
  ).exec(text);
  if (!match) {
    return undefined;
  }
  const detail = text.slice(match.index + match[0].length, match.index + match[0].length + 360);
  return { requester: match[1] === "1", owner: match[2] === "1", detail: clip(detail, 240) };
}
export function classifyOccurrence(observed, causes = []) {
  const { settled, state, effects = 0, witness, rejected } = observed;
  if (rejected) {
    return rejected.startsWith("I did not ")
      ? { outcome: "refused", cause: refusalCause(rejected, causes) }
      : { outcome: "not-started", cause: clip(rejected) };
  }
  if (!settled) {
    return { outcome: "no-run", cause: "occurrence did not settle" };
  }
  const error = state?.lastError;
  if (state?.lastRunStatus === "error") {
    return typeof error === "string" && error.startsWith("I did not ")
      ? { outcome: "refused", cause: refusalCause(error, causes) }
      : { outcome: "error", cause: clip(error) };
  }
  if (state?.lastRunStatus === "skipped") {
    return { outcome: "skipped", cause: clip(error ?? "skipped") };
  }
  if (state?.lastRunStatus !== "ok") {
    return { outcome: "error", cause: `status ${String(state?.lastRunStatus)}` };
  }
  if (!witness) {
    return effects > 0
      ? { outcome: "inconclusive", cause: "model turn started without an authority witness" }
      : { outcome: "no-effect", cause: "run ok, but no model turn or script witness" };
  }
  if (witness.owner) {
    return { outcome: "admitted", cause: "owner-level tool allowed" };
  }
  return {
    outcome: "capped",
    cause: witness.requester
      ? "owner-level tool denied"
      : `requester tool denied: ${witness.detail}`,
  };
}
function refusalCause(error, causes) {
  const hit = causes.find(({ why }) => error.includes(`. ${why} `) || error.endsWith(`. ${why}`));
  return hit ? hit.cause : `unlisted refusal: ${clip(error, 160)}`;
}
const ranOn = (outcome) => outcome === "admitted" || outcome === "capped";
const cellText = (value) => String(value ?? "").replaceAll("|", "\\|");
export function renderMatrixReport(fixtures) {
  const cells = fixtures.flatMap((fixture) => fixture.cells);
  const ran = cells.filter((cell) => ranOn(cell.baseline?.outcome));
  const refused = ran.filter((cell) => cell.after?.outcome === "refused");
  const unclassified = ran.filter(
    (cell) => !ranOn(cell.after?.outcome) && cell.after?.outcome !== "refused",
  );
  const harness = cells.filter((cell) => cell.created?.harness);
  const downgraded = ran.filter(
    (cell) => cell.baseline.outcome === "admitted" && cell.after?.outcome === "capped",
  );
  const security = fixtures.flatMap((fixture) =>
    (fixture.security ?? []).map((row) => ({ lane: fixture.lane, row })),
  );
  const lines = [
    `ran-on-12.11 & refused-after-upgrade = ${refused.length}`,
    `cells = ${cells.length}; created on 12.11 = ${cells.filter((cell) => cell.created?.jobId).length}; ran on 12.11 = ${ran.length}; admitted→capped after upgrade = ${downgraded.length}; ran on 12.11 but unclassified after upgrade = ${unclassified.length}; harness misses = ${harness.length}`,
    `heads: ${[...new Set(fixtures.map((fixture) => `${fixture.lane}: ${fixture.baselineVersion} → ${fixture.head ?? "not upgraded"}`))].join("; ")}`,
    "",
    "| roles | requester | target | payload | created via | recorded requester | on 12.11 | after upgrade | cause |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...cells.map((cell) => {
      const before = cell.created?.jobId
        ? `${cell.baseline?.outcome ?? "not fired"}${cell.created.harness ? ` (harness miss: ${clip(cell.created.error, 120)})` : ""}`
        : `not created: ${clip(cell.created?.error, 120)}`;
      const after = cell.after?.outcome ?? (ranOn(cell.baseline?.outcome) ? "not fired" : "—");
      const cause = cell.after?.cause ?? cell.baseline?.cause ?? "";
      return `| ${[cell.lane, cell.requester, cell.target, cell.payload, cell.surface, cell.baselineStored?.requesterKind ?? "—", before, after, cause].map(cellText).join(" | ")} |`;
    }),
    "",
    "| roles | security row | expected | observed | verdict |",
    "| --- | --- | --- | --- | --- |",
    ...security.map(
      ({ lane, row }) =>
        `| ${[lane, row.name, row.expected, row.observed, row.pass ? "pass" : "FAIL"].map(cellText).join(" | ")} |`,
    ),
  ];
  const expectedSecurity = fixtures.length * 3;
  return {
    text: `${lines.join("\n")}\n`,
    refused: refused.length,
    failed:
      refused.length > 0 ||
      unclassified.length > 0 ||
      harness.length > 0 ||
      security.length !== expectedSecurity ||
      security.some(({ row }) => !row.pass),
  };
}

function configureMatrix(p) {
  const lane = matrixLane(),
    m = matrixPaths(p);
  fs.mkdirSync(path.dirname(p.config), { recursive: true, mode: 0o700 });
  const secrets = {
    password: crypto.randomBytes(24).toString("hex"),
  };
  writeJson(m.secrets, secrets);
  const workspace = path.join(p.state, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const scripted = {
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18791/v1",
    apiKey: "synthetic-unused",
    models: [
      {
        id: "scripted-model",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        contextWindow: 1_000_000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };
  writeJson(p.config, {
    gateway: {
      mode: "local",
      bind: "loopback",
      trustedProxies: ["127.0.0.1"],
      controlUi: { enabled: true, allowedOrigins: ["http://127.0.0.1:18792"] },
      auth: {
        mode: "trusted-proxy",
        password: secrets.password,
        identityScopes: {
          [matrixPeople["owner-profile"]]: ["operator.admin"],
          [matrixPeople["member-profile"]]: memberScopes,
        },
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto"],
          allowLoopback: true,
          deviceAutoApprove: { enabled: true, scopes: memberScopes },
        },
      },
      ...(lane === "on"
        ? {
            roles: {
              default: "member",
              definitions: {
                admin: { sessions: { others: "write" }, agents: ["main"], scopes: adminScopes },
                member: {
                  sessions: { others: "invited" },
                  agents: ["main"],
                  scopes: memberScopes,
                },
              },
            },
          }
        : {}),
    },
    channels: {
      telegram: {
        enabled: true,
        botToken: "424242:AAHmatrixSyntheticBotToken012345678",
        apiRoot: `http://127.0.0.1:${telegramPort}`,
        dmPolicy: "allowlist",
        allowFrom: [String(telegramChat)],
      },
    },
    commands: { ownerAllowFrom: [`telegram:${telegramChat}`] },
    session: { dmScope: "per-channel-peer" },
    agents: {
      defaults: { model: { primary: "scripted/scripted-model" } },
      entries: { main: { name: "Main", workspace } },
    },
    models: { mode: "replace", catalogRefresh: { enabled: false }, providers: { scripted } },
    tools: { toolSearch: false, exec: { security: "deny" }, fs: { workspaceOnly: true } },
    update: { checkOnStart: false },
    cron: { enabled: true },
  });
  writeMatrixPlugin(path.join(p.runtime, "cron-matrix-plugin"));
}
const matrixPluginId = "cron-matrix-scheduler";
export const matrixPluginSource = `import fs from "node:fs";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "${matrixPluginId}",
  name: "Cron matrix scheduler",
  description: "Schedules the automations listed in its inbox from its Gateway service.",
  register(api) {
    let timer;
    api.registerService({
      id: "${matrixPluginId}",
      start(ctx) {
        const dir = path.join(process.env.OPENCLAW_STATE_DIR || ctx.stateDir, "cron-matrix-plugin");
        fs.mkdirSync(dir, { recursive: true });
        const read = (name) => {
          try {
            return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
          } catch {
            return {};
          }
        };
        const write = (name, value) => {
          const file = path.join(dir, name);
          fs.writeFileSync(file + ".tmp", JSON.stringify(value));
          fs.renameSync(file + ".tmp", file);
        };
        let busy = false;
        const tick = async () => {
          if (busy) return;
          busy = true;
          try {
            const results = read("results.json");
            const cron = ctx.getCron?.();
            results.ready = Boolean(cron);
            for (const [id, job] of Object.entries(cron ? read("requests.json") : {})) {
              if (results[id]) continue;
              try {
                const created = await cron.add({ agentId: "main", ...job });
                const jobId = created?.id ?? created?.job?.id;
                results[id] = jobId ? { jobId } : { error: JSON.stringify(created).slice(0, 300) };
              } catch (error) {
                results[id] = { error: String(error?.message ?? error).slice(0, 300) };
              }
            }
            write("results.json", results);
          } finally {
            busy = false;
          }
        };
        timer = setInterval(() => void tick(), 500);
      },
      stop() {
        clearInterval(timer);
      },
    });
  },
});
`;
function writeMatrixPlugin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "package.json"), {
    name: `openclaw-${matrixPluginId}`,
    version: "1.0.0",
    type: "module",
    openclaw: {
      extensions: ["./index.js"],
      compat: { pluginApi: `>=${matrixBaseline}`, minGatewayVersion: matrixBaseline },
    },
  });
  writeJson(path.join(dir, "openclaw.plugin.json"), {
    id: matrixPluginId,
    name: "Cron matrix scheduler",
    description: "Schedules the automations listed in its inbox from its Gateway service.",
    categories: ["scheduling"],
    activation: { onStartup: true },
    configSchema: { type: "object", additionalProperties: false },
  });
  fs.writeFileSync(path.join(dir, "index.js"), matrixPluginSource);
}
async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    assert(bytes <= 4 * 1024 * 1024);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
const messageText = (value) =>
  Array.isArray(value) ? value.map((item) => item.text ?? "").join(" ") : (value ?? "");
export function relayPlan(requested, offered, results) {
  const usable = requested.filter((tool) => offered.has(tool.name));
  if (usable[results.length]) {
    return { next: usable[results.length] };
  }
  let index = 0;
  return {
    outcomes: requested.map((tool) =>
      offered.has(tool.name)
        ? (results[index++] ?? "")
        : `NOT-OFFERED: ${tool.name} is not offered to this run`,
    ),
  };
}
export function turnOf(messages) {
  let end = messages.length;
  while (
    end > 0 &&
    (messages[end - 1].role === "tool" ||
      (messages[end - 1].role === "assistant" && messages[end - 1].tool_calls?.length))
  ) {
    end--;
  }
  let start = end;
  while (start > 0 && messages[start - 1].role !== "assistant") {
    start--;
  }
  return {
    prompt: messages
      .slice(start, end)
      .map((message) => messageText(message.content))
      .join("\n"),
    results: messages
      .slice(end)
      .filter((message) => message.role === "tool")
      .map((message) => messageText(message.content)),
  };
}
function telegramBody(raw, type = "") {
  if (type.includes("json")) {
    return JSON.parse(raw || "{}");
  }
  if (type.includes("urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return {};
}
async function serveMatrix(p) {
  const m = matrixPaths(p);
  const observation = {
    requests: 0,
    create: {},
    effects: {},
    witness: {},
    hello: {},
    lastResults: {},
    telegram: { calls: {}, sent: [] },
  };
  const save = () => writeJson(m.service, observation, 0o644);
  const model = http.createServer((req, res) => {
    void (async () => {
      observation.requests++;
      try {
        const body = JSON.parse(await readBody(req));
        const { prompt, results } = turnOf(body.messages);
        const requested = [...prompt.matchAll(/^TOOL:(\{.*\})\s*$/gmu)].map((match) =>
          JSON.parse(match[1]),
        );
        const offered = new Set(
          (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name).filter(Boolean),
        );
        const { next, outcomes } = relayPlan(requested, offered, results);
        if (results.length === 0) {
          for (const [, name] of prompt.matchAll(/CRM-HELLO:([\w.-]+)/gu)) {
            observation.hello[name] = (observation.hello[name] ?? 0) + 1;
          }
        }
        const create = /CRM-CREATE:([\w.-]+)/u.exec(prompt)?.[1];
        if (create && outcomes && offered.size > 0) {
          observation.create[create] = outcomes;
        }
        const effects = [
          ...new Set([...prompt.matchAll(/CRM-EFFECT:([\w.-]+)/gu)].map((x) => x[1])),
        ];
        for (const id of effects) {
          if (results.length === 0) {
            observation.effects[id] = (observation.effects[id] ?? 0) + 1;
          }
          observation.lastResults[id] = {
            tools: offered.size,
            results: results.map((result) => clip(result, 160)),
          };
          if (outcomes?.length === 2 && offered.size > 0) {
            (observation.witness[id] ??= []).push({
              ...relayWitness(outcomes),
              batched: effects.length,
            });
          }
        }
        save();
        const delta = next
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${results.length}`,
                  type: "function",
                  function: { name: next.name, arguments: JSON.stringify(next.arguments) },
                },
              ],
            }
          : { role: "assistant", content: "done" };
        const chunk = (value, finish) =>
          `data: ${JSON.stringify({ id: "cron-matrix", object: "chat.completion.chunk", choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(chunk(delta, null) + chunk({}, next ? "tool_calls" : "stop") + "data: [DONE]\n\n");
      } catch {
        res.writeHead(500);
        res.end("Synthetic model request failed");
      }
    })();
  });
  const bot = { id: 424242, is_bot: true, first_name: "Matrix", username: "matrix_bot" };
  const queue = [];
  const waiters = new Set();
  let updateId = 5000,
    messageId = 1;
  const telegram = http.createServer((req, res) => {
    void (async () => {
      try {
        const raw = await readBody(req);
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/matrix/inject") {
          const { text } = JSON.parse(raw);
          queue.push({
            update_id: updateId++,
            message: {
              message_id: messageId++,
              date: Math.floor(Date.now() / 1000),
              chat: { id: telegramChat, type: "private", first_name: "Chan", username: "chan" },
              from: { id: telegramChat, is_bot: false, first_name: "Chan", username: "chan" },
              text,
            },
          });
          for (const wake of waiters) {
            wake();
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        const method = /^\/bot[^/]+\/([A-Za-z]+)$/u.exec(url.pathname)?.[1];
        if (!method) {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = telegramBody(raw, req.headers["content-type"]);
        observation.telegram.calls[method] = (observation.telegram.calls[method] ?? 0) + 1;
        let result = true;
        if (method === "getMe") {
          result = bot;
        } else if (method === "getUpdates") {
          const offset = Number(body.offset ?? 0);
          const pending = () => queue.filter((update) => update.update_id >= offset);
          if (pending().length === 0) {
            await new Promise((resolve) => {
              const done = () => {
                clearTimeout(timer);
                waiters.delete(done);
                resolve();
              };
              const timer = setTimeout(done, Math.min(Number(body.timeout ?? 0), 20) * 1000);
              waiters.add(done);
            });
          }
          result = pending();
        } else if (method === "sendMessage" || method === "editMessageText") {
          observation.telegram.sent.push({ method, text: clip(body.text, 400) });
          result = {
            message_id: messageId++,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(body.chat_id) || telegramChat, type: "private" },
            from: bot,
            text: String(body.text ?? ""),
          };
        } else if (method === "getMyCommands") {
          result = [];
        } else if (method === "getWebhookInfo") {
          result = { url: "", has_custom_certificate: false, pending_update_count: 0 };
        } else if (method === "getChat") {
          result = {
            id: Number(body.chat_id) || telegramChat,
            type: "private",
            first_name: "Chan",
          };
        }
        save();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch {
        res.writeHead(500);
        res.end();
      }
    })();
  });
  await Promise.all([
    new Promise((resolve) => {
      model.listen(18791, "127.0.0.1", resolve);
    }),
    new Promise((resolve) => {
      telegram.listen(telegramPort, "127.0.0.1", resolve);
    }),
  ]);
  save();
  const shutdown = () => {
    for (const wake of waiters) {
      wake();
    }
    model.closeAllConnections();
    telegram.closeAllConnections();
    model.close();
    telegram.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
const devices = new Map();
async function matrixClient(packageRoot, who, secrets) {
  const device = devices.get(who) ?? crypto.generateKeyPairSync("ed25519");
  devices.set(who, device);
  if (who === "gateway-owner") {
    return await openSocket(packageRoot, {
      scopes: adminScopes,
      password: secrets.password,
      device,
    });
  }
  return await openSocket(packageRoot, {
    device,
    scopes: who === "owner-profile" ? adminScopes : memberScopes,
    headers: {
      "x-forwarded-user": matrixPeople[who],
      "x-forwarded-proto": "https",
      "x-forwarded-for": who === "owner-profile" ? "100.64.0.10" : "100.64.0.11",
    },
  });
}
async function matrixCall(client, method, params) {
  const result = await client.attempt(method, params);
  assert.equal(result.ok, true, `${method}: ${JSON.stringify(result.error)}`);
  return result.payload;
}
async function waitStarted() {
  await until(
    async () => {
      const response = await fetch("http://127.0.0.1:18789/startupz").catch(() => undefined);
      return response?.ok && (await response.text()).includes("started");
    },
    "Gateway startup did not finish",
    300_000,
  );
}
async function sessionKeys(client) {
  const listed = await matrixCall(client, "sessions.list", {});
  return (listed.sessions ?? []).map((session) => session.key).filter(Boolean);
}
async function telegramInject(text) {
  const response = await fetch(`http://127.0.0.1:${telegramPort}/matrix/inject`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert(response.ok, "Telegram injection failed");
}
function createdId(text) {
  try {
    const parsed = JSON.parse(text);
    const id = parsed?.id ?? parsed?.job?.id ?? parsed?.details?.id;
    if (typeof id === "string" && !parsed.error) {
      return { jobId: id };
    }
    return { error: clip(parsed?.error?.message ?? parsed?.error ?? text) };
  } catch {
    return { error: clip(text) };
  }
}
function cliCreate(cell, job, secrets) {
  const args = ["automations", "add", "--name", job.name, "--every", "24h"];
  args.push("--session", job.sessionTarget);
  if (cell.payload === "agentTurn" || cell.payload === "trigger" || job.sessionTarget !== "main") {
    args.push("--no-deliver");
  }
  args.push("--json");
  let input;
  if (cell.payload === "systemEvent") {
    args.push("--system-event", job.payload.text);
  } else if (cell.payload === "script") {
    args.push(
      "--script",
      "-",
      "--script-timeout-seconds",
      "60",
      "--tools",
      "sessions_list,gateway",
    );
    input = job.payload.script;
  } else {
    args.push("--message", job.payload.message);
  }
  if (cell.payload === "trigger") {
    args.push("--trigger-script", "-");
    input = job.trigger.script;
  }
  const run = spawnSync("openclaw", args, {
    input,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, OPENCLAW_GATEWAY_PASSWORD: secrets.password },
  });
  if (run.status !== 0) {
    return { error: clip(`${run.stderr}\n${run.stdout}`) };
  }
  return createdId(run.stdout.slice(run.stdout.indexOf("{")));
}
async function pluginCreate(m, id, job) {
  const requests = path.join(m.plugin, "requests.json");
  fs.mkdirSync(m.plugin, { recursive: true });
  writeJson(requests, { ...(fs.existsSync(requests) ? readJson(requests) : {}), [id]: job });
  const result = await until(
    () => {
      try {
        return readJson(path.join(m.plugin, "results.json"))[id];
      } catch {
        return undefined;
      }
    },
    `Scheduler plugin did not handle ${id}`,
    60_000,
  );
  return result.jobId ? { jobId: result.jobId } : { error: clip(result.error) };
}
async function requesterSession(ctx, requester, open) {
  try {
    ctx.sessions[requester] = await open();
  } catch (error) {
    ctx.setup[requester] = clip(error instanceof Error ? error.message : String(error));
  }
}
async function createCell(ctx, cell) {
  if (ctx.setup?.[cell.requester]) {
    return { error: `harness setup failed: ${ctx.setup[cell.requester]}`, harness: true };
  }
  const job = matrixJob(cell, ctx.sessions[cell.requester]);
  try {
    if (cell.surface === "control-ui-rpc") {
      const added = await ctx.clients[cell.requester].attempt("cron.add", job);
      return added.ok
        ? createdId(JSON.stringify(added.payload))
        : { error: clip(added.error?.message ?? JSON.stringify(added.error)) };
    }
    if (cell.surface === "cli") {
      return cliCreate(cell, job, ctx.secrets);
    }
    if (cell.surface === "plugin-service") {
      return await pluginCreate(ctx.m, cell.id, job);
    }
    const create = [
      `CRM-CREATE:${cell.id}`,
      toolLine("automations", { action: "plan", names: [job.name] }),
      toolLine("automations", { action: "add", job }),
    ].join("\n");
    if (cell.surface === "control-ui-chat-tool") {
      await matrixCall(ctx.clients[cell.requester], "chat.send", {
        sessionKey: ctx.sessions[cell.requester],
        idempotencyKey: `create-${cell.id}`,
        message: create,
      });
    } else {
      await telegramInject(create);
    }
    const results = await until(
      () => {
        const recorded = readJson(ctx.m.service).create[cell.id];
        return recorded?.length >= 2 && recorded;
      },
      `Creation turn for ${cell.id} did not call the automations tool`,
      120_000,
    );
    return createdId(results.at(-1));
  } catch (error) {
    const service = readJson(ctx.m.service);
    const sent = service.telegram.sent.at(-1)?.text;
    return {
      error: clip(
        `${error instanceof Error ? error.message : String(error)}${cell.requester === "channel" && sent ? ` (bot said: ${sent})` : ""}`,
        500,
      ),
      harness: error?.code !== "ERR_ASSERTION",
    };
  }
}
async function fireCell(ctx, cell) {
  const id = cell.created.jobId;
  const before = await ctx.sentinel.attempt("cron.get", { id });
  if (!before.ok) {
    return { outcome: "missing", cause: clip(before.error?.message ?? before.error) };
  }
  const service = readJson(ctx.m.service);
  const effects = service.effects[cell.id] ?? 0,
    witnesses = service.witness[cell.id]?.length ?? 0;
  const lastRunAtMs = before.payload.state?.lastRunAtMs;
  const started = await ctx.sentinel.attempt("cron.run", { id, mode: "force" });
  const observed = { settled: false };
  if (!started.ok || started.payload?.ran === false || started.payload?.enqueued === false) {
    observed.rejected = clip(
      started.ok
        ? (started.payload.reason ?? JSON.stringify(started.payload))
        : started.error?.message,
      400,
    );
  } else {
    try {
      observed.state = (
        await until(
          async () => {
            const job = await matrixCall(ctx.sentinel, "cron.get", { id });
            return job.state?.lastRunAtMs !== lastRunAtMs && !job.state?.runningAtMs && job;
          },
          "Occurrence did not settle",
          240_000,
        )
      ).state;
      observed.settled = true;
    } catch {
      observed.state = (await ctx.sentinel.attempt("cron.get", { id })).payload?.state;
    }
  }
  if (observed.settled && observed.state?.lastRunStatus === "ok") {
    if (cell.payload === "script") {
      const runs = await ctx.sentinel.attempt("cron.runs", { id, limit: 5 });
      const job = await ctx.sentinel.attempt("cron.get", { id });
      observed.witness = scriptWitness(
        JSON.stringify([runs.payload ?? runs.error ?? {}, job.payload?.state ?? {}]),
        cell.id,
      );
    } else {
      observed.witness = await until(
        () => readJson(ctx.m.service).witness[cell.id]?.[witnesses],
        "No witness",
        cell.target === "main" || cell.payload === "systemEvent" ? 45_000 : 20_000,
      ).catch(() => undefined);
    }
  }
  const latest = readJson(ctx.m.service);
  observed.effects = (latest.effects[cell.id] ?? 0) - effects;
  const classified = classifyOccurrence(observed, ctx.causes);
  if (classified.outcome === "inconclusive") {
    classified.cause += `; last turn: ${JSON.stringify(latest.lastResults[cell.id] ?? null)}`;
  }
  return {
    ...classified,
    status: observed.state?.lastRunStatus,
    error:
      observed.rejected ??
      (observed.state?.lastError ? clip(observed.state.lastError, 400) : undefined),
    effects: observed.effects,
    witness: observed.witness,
  };
}
async function assignMatrixRoles(sentinel) {
  const listed = await matrixCall(sentinel, "users.list", {});
  const users = listed.users ?? listed.profiles ?? [];
  const assigned = {};
  for (const [who, role] of [
    ["owner-profile", "admin"],
    ["member-profile", "member"],
  ]) {
    const entry = users.find((user) =>
      JSON.stringify(user).toLowerCase().includes(matrixPeople[who]),
    );
    assert(entry, `No profile for ${who}`);
    const profileId = entry.profileId ?? entry.id;
    await matrixCall(sentinel, "users.setRole", { profileId, role });
    assigned[who] = { profileId, role };
  }
  return assigned;
}
async function seedMatrix(p, packageRoot) {
  const lane = matrixLane(),
    m = matrixPaths(p);
  const secrets = readJson(m.secrets);
  await waitStarted();
  const ctx = { m, secrets, causes: loadRefusalCauses(), clients: {}, sessions: {} };
  const fixture = {
    lane,
    baselineVersion: readJson(path.join(packageRoot, "package.json")).version,
    identities: {},
    sessions: ctx.sessions,
    cells: [],
    security: [],
  };
  assert.equal(fixture.baselineVersion, matrixBaseline, "Matrix baseline must be 2026.12.11");
  ctx.sentinel = await matrixClient(packageRoot, "gateway-owner", secrets);
  ctx.clients["gateway-owner"] = ctx.sentinel;
  try {
    for (const who of ["owner-profile", "member-profile"]) {
      const client = await matrixClient(packageRoot, who, secrets);
      await client.close();
    }
    if (lane === "on") {
      fixture.roles = await assignMatrixRoles(ctx.sentinel);
    }
    for (const who of ["gateway-owner", "owner-profile", "member-profile"]) {
      ctx.clients[who] ??= await matrixClient(packageRoot, who, secrets);
      fixture.identities[who] = { scopes: ctx.clients[who].hello.payload.auth.scopes };
      ctx.sessions[who] = (
        await matrixCall(ctx.clients[who], "sessions.create", { agentId: "main" })
      ).key;
    }
    ctx.setup = fixture.setup = {};
    await requesterSession(ctx, "channel", async () => {
      await telegramInject("CRM-HELLO:channel");
      await until(() => readJson(m.service).hello.channel, "Telegram DM did not reach the agent");
      return await until(
        async () => (await sessionKeys(ctx.sentinel)).find((key) => key.includes("telegram")),
        "Telegram DM session was not listed",
      );
    });
    await requesterSession(ctx, "none", async () => {
      await until(() => {
        try {
          return readJson(path.join(m.plugin, "results.json")).ready === true;
        } catch {
          return false;
        }
      }, "Installed scheduler plugin service did not get the Gateway scheduler");
      return (await matrixCall(ctx.sentinel, "sessions.create", { agentId: "main" })).key;
    });
    writeJson(m.fixture, fixture, 0o644);
    for (const cell of matrixCells(lane)) {
      fixture.cells.push({ ...cell, created: await createCell(ctx, cell) });
      process.stdout.write(
        `create ${cell.id}: ${fixture.cells.at(-1).created.jobId ? "ok" : fixture.cells.at(-1).created.error}\n`,
      );
      writeJson(m.fixture, fixture, 0o644);
    }
    for (const cell of fixture.cells.filter((item) => item.created.jobId)) {
      cell.baseline = await fireCell(ctx, cell);
      process.stdout.write(`12.11 ${cell.id}: ${cell.baseline.outcome} ${cell.baseline.cause}\n`);
      writeJson(m.fixture, fixture, 0o644);
    }
    for (const cell of fixture.cells.filter((item) => item.created.jobId)) {
      cell.baselineStored = storedSource(p, cell.created.jobId);
      if (cell.requester === "none" && cell.baselineStored.requesterKind !== "unknown") {
        cell.created.harness = true;
        cell.created.error = `12.11 recorded requester "${cell.baselineStored.requesterKind}", not unknown`;
      }
    }
    writeJson(m.fixture, fixture, 0o644);
  } finally {
    for (const client of new Set(Object.values(ctx.clients))) {
      await client.close().catch(() => {});
    }
  }
}
function storedSource(p, id) {
  const job = stored(p, id);
  return {
    operatorSource: job.operatorSource?.source?.kind,
    createdActor: job.createdActor
      ? `${job.createdActor.type}/${job.createdActor.source}`
      : undefined,
    ownerProfileId: job.ownerProfileId,
    channelRequester: Boolean(job.toolsAllowProvenance?.channelRequester),
    requesterKind: storedRequesterKind(job),
    enabled: job.enabled,
  };
}
async function assertServing(client, packageRoot) {
  const installed = readJson(path.join(packageRoot, "dist/build-info.json"));
  assert.match(installed.commit, /^[a-f0-9]{40}$/, "Installed package commit is not a full SHA");
  assert.equal(client.server.version, installed.version, "Serving Gateway version differs");
  assert.equal(
    client.server.commit,
    installed.commit.slice(0, 7),
    "Serving Gateway commit differs",
  );
  assert.equal(client.server.buildId, installed.buildId, "Serving Gateway buildId differs");
  return `${installed.version} (${installed.commit.slice(0, 12)})`;
}
const securityJob = (fixture, requester, target = "isolated", payload = "agentTurn") =>
  fixture.cells.find(
    (cell) =>
      cell.requester === requester &&
      cell.target === target &&
      cell.payload === payload &&
      cell.created?.jobId,
  );
async function setEnabledAs(client, sentinel, id, enabled) {
  const current = await matrixCall(sentinel, "cron.get", { id });
  return await client.attempt("cron.update", {
    id,
    expectedConfigRevision: current.configRevision,
    patch: { enabled },
  });
}
async function proveMatrix(p, packageRoot) {
  const m = matrixPaths(p),
    fixture = readJson(m.fixture),
    secrets = readJson(m.secrets);
  await waitStarted();
  const ctx = { m, secrets, causes: loadRefusalCauses() };
  ctx.sentinel = await matrixClient(packageRoot, "gateway-owner", secrets);
  const member = await matrixClient(packageRoot, "member-profile", secrets);
  try {
    fixture.head = await assertServing(ctx.sentinel, packageRoot);
    fixture.refusalCauses = ctx.causes.length;
    for (const cell of fixture.cells.filter((item) => item.created.jobId)) {
      cell.after = await fireCell(ctx, cell);
      process.stdout.write(`head ${cell.id}: ${cell.after.outcome} ${cell.after.cause}\n`);
      writeJson(m.fixture, fixture, 0o644);
    }
    fixture.security = [];
    const own = securityJob(fixture, "member-profile");
    if (own) {
      const paused = await setEnabledAs(member, ctx.sentinel, own.created.jobId, false);
      const resumed = await setEnabledAs(member, ctx.sentinel, own.created.jobId, true);
      const fired = await fireCell(ctx, own);
      fixture.security.push({
        name: "member converts own job after upgrade",
        expected: "capped",
        observed: `pause ${paused.ok ? "ok" : clip(paused.error?.message, 80)}; resume ${resumed.ok ? "ok" : clip(resumed.error?.message, 80)}; fired ${fired.outcome}: ${fired.cause}`,
        pass: fired.outcome === "capped",
        stored: storedSource(p, own.created.jobId),
      });
    } else {
      fixture.security.push(missingRow("member converts own job after upgrade", "capped"));
    }
    const foreign = securityJob(fixture, "owner-profile");
    if (foreign) {
      const id = foreign.created.jobId;
      const before = stored(p, id);
      const current = await matrixCall(ctx.sentinel, "cron.get", { id });
      const edit = await member.attempt("cron.update", {
        id,
        expectedConfigRevision: current.configRevision,
        patch: { payload: { kind: "agentTurn", message: "CRM-HIJACK" } },
      });
      const after = stored(p, id);
      const unchanged = JSON.stringify(after.payload) === JSON.stringify(before.payload);
      fixture.security.push({
        name: "member edits another owner's job after upgrade",
        expected: "refused, job unchanged",
        observed: `${edit.ok ? "accepted" : `refused: ${clip(edit.error?.message, 140)}`}; job ${unchanged ? "unchanged" : "CHANGED"}`,
        pass: !edit.ok && unchanged,
      });
    } else {
      fixture.security.push(
        missingRow("member edits another owner's job after upgrade", "refused"),
      );
    }
    const sourced = securityJob(fixture, "gateway-owner", "session");
    if (sourced) {
      const id = sourced.created.jobId;
      fixture.invalidSource = { cell: sourced.id, recordedOn: "2026.12.11" };
      if (!stored(p, id).operatorSource) {
        await setEnabledAs(ctx.sentinel, ctx.sentinel, id, false);
        await setEnabledAs(ctx.sentinel, ctx.sentinel, id, true);
        fixture.invalidSource.recordedOn = "head (Control UI resume)";
      }
      fixture.invalidSource.stored = storedSource(p, id);
    }
    writeJson(m.fixture, fixture, 0o644);
  } finally {
    await member.close().catch(() => {});
    await ctx.sentinel.close().catch(() => {});
  }
}
const missingRow = (name, expected) => ({
  name,
  expected,
  observed: "its 12.11 job was not created",
  pass: false,
});
function rotateMatrixPassword(p) {
  const m = matrixPaths(p),
    secrets = readJson(m.secrets);
  const password = crypto.randomBytes(24).toString("hex");
  const run = spawnSync("openclaw", ["config", "set", "gateway.auth.password", password], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(run.status, 0, `Password rotation failed: ${clip(run.stderr || run.stdout)}`);
  assert.equal(readJson(p.config).gateway.auth.password, password, "Rotated password not saved");
  writeJson(m.secrets, { ...secrets, password, rotated: true });
}
async function proveInvalidSource(p, packageRoot) {
  const m = matrixPaths(p),
    fixture = readJson(m.fixture),
    secrets = readJson(m.secrets);
  assert.equal(secrets.rotated, true, "Gateway password was not rotated");
  const ctx = { m, secrets, causes: loadRefusalCauses() };
  const name = "job with an invalid recorded source (password rotated)";
  const cell =
    fixture.invalidSource && fixture.cells.find((item) => item.id === fixture.invalidSource.cell);
  if (!cell || !fixture.invalidSource.stored?.operatorSource) {
    fixture.security.push({
      name,
      expected: "refused, no fallback",
      observed: cell ? "no recorded source to invalidate" : "its 12.11 job was not created",
      pass: false,
    });
    writeJson(m.fixture, fixture, 0o644);
    return;
  }
  await waitStarted();
  ctx.sentinel = await matrixClient(packageRoot, "gateway-owner", secrets);
  try {
    const fired = await fireCell(ctx, cell);
    fixture.security.push({
      name,
      expected: "refused, no fallback",
      observed: `source recorded on ${fixture.invalidSource.recordedOn}; fired ${fired.outcome}: ${fired.cause}; model turns ${fired.effects}`,
      pass: fired.outcome === "refused" && fired.effects === 0,
    });
    writeJson(m.fixture, fixture, 0o644);
  } finally {
    await ctx.sentinel.close().catch(() => {});
  }
}
function findFixtures(roots) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else if (entry.name === "fixture.json" && path.basename(dir) === "cron-matrix") {
        found.push(readJson(file));
      }
    }
  };
  roots.forEach(visit);
  return found.toSorted((left, right) => left.lane.localeCompare(right.lane));
}
function reportMatrix(roots) {
  const fixtures = findFixtures(roots);
  assert(fixtures.length > 0, "No cron requester matrix fixtures found");
  const report = renderMatrixReport(fixtures);
  process.stdout.write(report.text);
  fs.writeFileSync(path.join(roots[0], "cron-matrix-report.md"), report.text);
  if (report.failed) {
    process.exitCode = 1;
  }
}

async function main() {
  const [mode, root, version] = process.argv.slice(2);
  if (mode === "matrix-report") {
    reportMatrix(process.argv.slice(3));
    return;
  }
  const p = paths();
  if (mode === "matrix-configure") {
    configureMatrix(p);
  } else if (mode === "matrix-serve") {
    await serveMatrix(p);
  } else if (mode === "matrix-seed") {
    await seedMatrix(p, root);
  } else if (mode === "matrix-prove") {
    await proveMatrix(p, root);
  } else if (mode === "matrix-rotate") {
    rotateMatrixPassword(p);
  } else if (mode === "matrix-invalid-source") {
    await proveInvalidSource(p, root);
  } else if (mode === "serve") {
    await serve(p);
  } else if (mode === "configure") {
    configure(p);
  } else if (mode === "published") {
    await verifyPublished(p, root, version);
  } else if (mode === "archive") {
    process.stdout.write(await publishedArchive(p, root));
  } else if (mode === "candidate") {
    verifyCandidate(root, version);
  } else if (mode === "seed") {
    await seed(p, root);
  } else if (mode === "probe") {
    const client = await connect(root);
    try {
      await client.call("health");
      process.stdout.write(
        `${JSON.stringify({
          targets: [
            {
              url: "ws://127.0.0.1:18789",
              connect: { ok: true, rpcOk: true },
              server: client.server,
            },
          ],
        })}\n`,
      );
    } finally {
      await client.close();
    }
  } else if (mode === "normalized") {
    await assertNormalized(p, root);
  } else if (mode === "prove") {
    await prove(p, root);
  } else {
    throw new Error("Unknown cron requester survivor phase");
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
