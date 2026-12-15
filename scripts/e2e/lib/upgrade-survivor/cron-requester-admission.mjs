import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  "I did not run this automation. The automation’s original Gateway access wasn’t saved, so it can’t be checked. While signed in, pause it on the Automations page, then resume it.";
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
};
const recordingBaselines = new Set(["2026.12.7", "2026.12.8"]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) =>
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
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
  const WebSocket = createRequire(path.join(packageRoot, "package.json"))("ws");
  const client = { id: "openclaw-macos", version: "1.0.0", platform: "linux", mode: "ui" };
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const rawKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const deviceId = crypto.createHash("sha256").update(rawKey).digest("hex");
  const socket = new WebSocket("ws://127.0.0.1:18789", { headers: headers() });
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
  let hello, granted;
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
              scopes.join(","),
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
              scopes,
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
    granted = boundedScopes(hello.payload.auth.scopes);
  } catch (error) {
    socket.terminate();
    throw error;
  }
  return {
    granted,
    server: hello.payload.server,
    async call(method, params) {
      const result = await call(method, params);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.payload;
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
    const sourceRecorded = recordingBaselines.has(fixture.baselineVersion);
    const firstAuthorityBefore = readJson(p.service).authorityResults.length;
    const first = await force(client, fixture.jobId);
    if (sourceRecorded) {
      assert.equal(first.state.lastRunStatus, "ok", first.state.lastError);
      assert(readJson(p.service).effects > beforeEffects, "Upgraded occurrence did not run");
      const capped = readJson(p.service).authorityResults.slice(firstAuthorityBefore);
      assert(
        capped.length > 0 && capped.every((item) => item.requesterAdmitted && item.ownerDenied),
        "Upgraded occurrence did not keep its member's access",
      );
      assertUnrecorded(stored(p, fixture.jobId), fixture.profileId);
    } else {
      assert.equal(first.state.lastRunStatus, "error");
      assert.equal(first.state.lastError, refusal);
      assert.equal(readJson(p.service).effects, beforeEffects);
      assert.equal(readJson(p.service).requests, beforeRequests);
    }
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
    if (!sourceRecorded) {
      await details.click();
      assert.equal(await page.locator(".cron-error-details__text").textContent(), refusal);
    }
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
      firstOccurrence: first.state,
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
async function main() {
  const [mode, root, version] = process.argv.slice(2),
    p = paths();
  if (mode === "serve") {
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
