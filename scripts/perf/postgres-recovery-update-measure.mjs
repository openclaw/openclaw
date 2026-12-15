import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

assert(
  fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv"),
  "requires an isolated container",
);
const [installPrefix, targetTarball, root, socket, cache, seed = "64", recovery = "state-copy"] =
  process.argv.slice(2);
for (const value of [installPrefix, targetTarball, root, socket, cache]) {
  assert(
    value && path.isAbsolute(value),
    "Usage: postgres-recovery-update-measure.mjs <installed-prefix> <target.tgz> <fresh-work-dir> <pg-socket-dir> <npm-cache> [MiB] [state-copy|no-state-copy]",
  );
}
const seedMiB = Number(seed);
assert(
  /^\d+$/u.test(seed) && Number.isInteger(seedMiB) && seedMiB >= 0 && seedMiB <= 1024,
  "MiB must be an integer from 0 (unseeded control) to 1024",
);
assert(["state-copy", "no-state-copy"].includes(recovery), "Invalid state recovery expectation");
const home = path.join(root, "home");
const state = path.join(home, ".openclaw");
const artifacts = path.join(root, "artifacts");
assert(!fs.existsSync(state), "Diagnostic requires fresh task state");
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(artifacts, { recursive: true });
const cli = path.join(installPrefix, "bin/openclaw");
const baselineRoot = path.join(installPrefix, "lib/node_modules/openclaw");
const baseline = JSON.parse(
  fs.readFileSync(path.join(baselineRoot, "dist/build-info.json"), "utf8"),
);
const expected = JSON.parse(
  execFileSync("tar", ["-xOf", targetTarball, "package/dist/build-info.json"], {
    encoding: "utf8",
  }),
);
const stateFile = path.join(state, "state/openclaw.sqlite");
const statePreimage = stateFile + ".pre-" + expected.buildId;
const port = 18789;
const dsn = "postgresql://postgres@localhost/postgres?host=" + encodeURIComponent(socket);
const pg = createRequire(path.join(baselineRoot, "package.json"))("pg");
const rowsPerMiB = 64;
const marker = "issue196154-" + randomUUID();
const gatewayToken = randomUUID() + randomUUID();
const prefix = "issue196154_" + randomUUID().replaceAll("-", "").slice(0, 8);
const configFile = path.join(state, "openclaw.json");
fs.writeFileSync(
  configFile,
  JSON.stringify({
    database: {
      engine: "postgres",
      postgres: {
        connection: { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
        schemaPrefix: prefix,
      },
    },
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      auth: {
        mode: "token",
        token: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" },
      },
    },
    plugins: { enabled: false },
    update: { channel: "stable", checkOnStart: false },
    agents: {
      ownership: "explicit",
      entries: { main: { workspace: path.join(root, "workspace") } },
    },
  }),
);
const env = {
  PATH: installPrefix + "/bin:/usr/local/bin:/usr/bin:/bin",
  HOME: home,
  XDG_RUNTIME_DIR: path.join(root, "run"),
  DBUS_SESSION_BUS_ADDRESS: "unix:path=" + path.join(root, "run/bus"),
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configFile,
  OPENCLAW_DATABASE_DSN: dsn,
  OPENCLAW_GATEWAY_TOKEN: gatewayToken,
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_PROVIDERS: "1",
  OPENCLAW_NO_ONBOARD: "1",
  OPENCLAW_NO_PROMPT: "1",
  OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
  npm_config_prefix: installPrefix,
  npm_config_cache: cache,
  npm_config_offline: "true",
  CI: "true",
};
fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
const children = new Set();
const save = (name, value) =>
  fs.writeFileSync(path.join(artifacts, name), JSON.stringify(value, null, 2) + "\n");
function start(name, args) {
  const stdout = fs.openSync(path.join(artifacts, name + ".stdout"), "w");
  const stderr = fs.openSync(path.join(artifacts, name + ".stderr"), "w");
  const child = spawn(process.execPath, [cli, ...args], {
    env,
    cwd: home,
    stdio: ["ignore", stdout, stderr],
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function command(name, args) {
  const child = start(name, args);
  const timer = setTimeout(() => child.kill("SIGTERM"), 300000);
  try {
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, name + " failed: " + (signal ?? code));
    return fs.readFileSync(path.join(artifacts, name + ".stdout"), "utf8");
  } finally {
    clearTimeout(timer);
  }
}
function json(text) {
  const i = text.indexOf("{");
  assert(i >= 0, "No JSON response");
  return JSON.parse(text.slice(i));
}
async function call(name, method, params) {
  return json(
    await command(name, ["gateway", "call", method, "--json", "--params", JSON.stringify(params)]),
  );
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
  try {
    const [, signal] = await exited;
    assert.notEqual(signal, "SIGKILL", "Gateway needed forced termination");
  } finally {
    clearTimeout(timer);
  }
}
async function ready(child) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    assert(child.exitCode === null && child.signalCode === null, "Gateway exited before ready");
    try {
      if (
        (await fetch("http://127.0.0.1:" + port + "/readyz", { signal: AbortSignal.timeout(1000) }))
          .ok
      ) {
        return;
      }
    } catch {}
    await delay(200);
  }
  throw new Error("Gateway readiness deadline exceeded");
}
async function serving(name) {
  const probe = json(await command(name, ["gateway", "probe", "--json"]));
  const target = probe.targets.find(
    (t) => t.connect?.ok && typeof t.server?.buildId === "string" && t.url.includes(":" + port),
  );
  assert(target, "No connected Gateway target");
  return target.server;
}
function readPostgresAnchor(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT engine,schema,store_id FROM openclaw_engine_anchor").all();
    assert.equal(rows.length, 1, "Expected one engine anchor: " + file);
    const [row] = rows;
    assert.equal(row.engine, "postgres");
    assert(typeof row.store_id === "string" && row.store_id);
    assert(typeof row.schema === "string" && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(row.schema));
    return { namespace: row.schema, storeId: row.store_id };
  } finally {
    db.close();
  }
}
async function readStore(client, file, role) {
  const anchor = readPostgresAnchor(file);
  const { rows } = await client.query(
    "SELECT to_jsonb(m) AS metadata FROM " +
      pg.escapeIdentifier(anchor.namespace) +
      ".openclaw_schema_meta m",
  );
  assert.equal(rows.length, 1);
  const { metadata } = rows[0];
  assert.equal(metadata.store, role);
  assert.equal(metadata.store_id, anchor.storeId);
  return { ...anchor, metadata };
}
async function stores() {
  const client = new pg.Client({ connectionString: dsn });
  await client.connect();
  try {
    const result = {};
    result.state = await readStore(client, stateFile, "state");
    result.agent = await readStore(
      client,
      path.join(state, "agents/main/agent/openclaw-agent.sqlite"),
      "agent",
    );
    result.restoreNamespaces = (
      await client.query(
        "SELECT nspname FROM pg_namespace WHERE starts_with(nspname, 'restore_') ORDER BY nspname",
      )
    ).rows.map((r) => r.nspname);
    return result;
  } finally {
    await client.end();
  }
}
function checkHistoryMessage(messages, id, text) {
  const matches = messages.filter((message) => message["__openclaw"]?.id === id);
  assert.equal(matches.length, 1, "Expected one acknowledged message: " + id);
  assert.deepEqual(
    matches[0].content,
    [{ type: "text", text }],
    "Acknowledged message content changed: " + id,
  );
}
async function checkRecovery(summary) {
  const { runId } = summary.update;
  assert(typeof runId === "string" && runId, "Missing prepared update run ID");
  const releaseRoot = path.join(state, "git-install");
  const trial = JSON.parse(fs.readFileSync(path.join(releaseRoot, "releases/.trial"), "utf8"));
  assert.equal(trial.runId, runId);
  const manifestFile = path.join(path.dirname(path.resolve(releaseRoot, trial.target)), ".restore");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.runId, runId);
  const entries = manifest.files.filter((entry) => entry.live === stateFile);
  if (recovery === "no-state-copy") {
    assert.equal(entries.length, 0, "Unexpected state recovery manifest entry");
    assert(!fs.existsSync(statePreimage), "Unexpected state recovery preimage");
    return { runId, manifestFile, stateCopy: false };
  }
  assert.equal(entries.length, 1, "Expected a recovery manifest entry for the seeded state store");
  assert.equal(entries[0].preimage, statePreimage);
  assert(fs.lstatSync(statePreimage).isFile(), "Expected a regular state preimage");
  const client = new pg.Client({ connectionString: dsn });
  await client.connect();
  try {
    const clone = await readStore(client, statePreimage, "state");
    assert.equal(
      clone.storeId,
      summary.before.state.storeId,
      "Wrong state store in recovery preimage",
    );
    assert.notEqual(clone.namespace, summary.before.state.namespace);
    assert.notEqual(clone.namespace, summary.after.state.namespace);
    assert(
      !summary.prepared.restoreNamespaces.includes(clone.namespace),
      "Recovery namespace existed before stop",
    );
    assert(
      summary.after.restoreNamespaces.includes(clone.namespace),
      "Missing new PostgreSQL recovery namespace",
    );
    const payload = await payloadFingerprint(clone.namespace);
    assert.deepEqual(
      payload,
      summary.payloadBefore,
      "Seeded payload missing from recovery preimage",
    );
    return { runId, manifestFile, stateCopy: true, preimage: statePreimage, ...clone, payload };
  } finally {
    await client.end();
  }
}
async function payloadFingerprint(namespace) {
  const c = new pg.Client({ connectionString: dsn });
  await c.connect();
  try {
    return (
      await c.query(
        "SELECT count(*)::int AS rows,coalesce(sum(octet_length(value_json)),0)::text AS bytes,encode(sha256(convert_to(string_agg(state_key||':'||encode(sha256(convert_to(value_json,'UTF8')),'hex'),E'\\n' ORDER BY state_key),'UTF8')),'hex') AS sha256 FROM " +
          pg.escapeIdentifier(namespace) +
          ".config_machine_state WHERE state_key LIKE 'issue196154.payload.%'",
      )
    ).rows[0];
  } finally {
    await c.end();
  }
}
async function seedPayload(namespace, mib) {
  const c = new pg.Client({ connectionString: dsn });
  await c.connect();
  try {
    const rows = mib * rowsPerMiB;
    for (let first = 0; first < rows; first += 32) {
      const values = [];
      const placeholders = [];
      for (let i = first; i < Math.min(first + 32, rows); i++) {
        const n = values.length;
        values.push(
          "issue196154.payload." + String(i).padStart(8, "0"),
          JSON.stringify(
            Buffer.concat(
              Array.from({ length: 384 }, (_, block) =>
                createHash("sha256").update(`${i}:${block}`).digest(),
              ),
            ).toString("base64"),
          ),
          1700000000000 + i,
        );
        placeholders.push("($" + (n + 1) + ",$" + (n + 2) + ",$" + (n + 3) + ")");
      }
      await c.query(
        "INSERT INTO " +
          pg.escapeIdentifier(namespace) +
          ".config_machine_state (state_key,value_json,updated_at_ms) VALUES " +
          placeholders.join(","),
        values,
      );
    }
  } finally {
    await c.end();
  }
}
const archiveHash = createHash("sha256");
for await (const chunk of fs.createReadStream(targetTarball)) {
  archiveHash.update(chunk);
}
const summary = {
  baseline,
  expected,
  targetSha256: archiveHash.digest("hex"),
  status: "running",
  seedMiB,
  workload: seedMiB === 0 ? "unseeded-control" : "seeded",
  expectedRecovery: recovery,
};
save("summary.json", summary);
let current;
let stopToReadyMs;
try {
  current = start("gateway-before", ["gateway", "run"]);
  await ready(current);
  await call("rpc-bootstrap", "health", {});
  await call("rpc-read", "status", {});
  summary.beforeServing = await serving("probe-before");
  assert.equal(summary.beforeServing.buildId, baseline.buildId);
  const session = await call("session-create", "sessions.create", {
    agentId: "main",
    key: "agent:main:issue196154-" + randomUUID(),
  });
  assert(session.ok && session.key && session.sessionId && !session.runStarted);
  const acknowledged = await call("acknowledged-write", "chat.inject", {
    agentId: "main",
    sessionKey: session.key,
    message: marker,
  });
  assert(acknowledged.ok && acknowledged.messageId);
  summary.session = {
    key: session.key,
    sessionId: session.sessionId,
    messageId: acknowledged.messageId,
  };
  summary.before = await stores();
  if (seedMiB > 0) {
    await seedPayload(summary.before.state.namespace, seedMiB);
  }
  summary.payloadBefore = await payloadFingerprint(summary.before.state.namespace);
  assert.equal(summary.payloadBefore.rows, seedMiB * rowsPerMiB, "Unexpected seeded row count");
  save("before.json", summary.before);
  summary.update = json(
    await command("prepare-update", [
      "update",
      "--yes",
      "--json",
      "--no-restart",
      "--tag",
      targetTarball,
    ]),
  );
  summary.servingAfterPreparation = await serving("probe-after-preparation");
  assert.equal(summary.servingAfterPreparation.buildId, baseline.buildId);
  summary.prepared = await stores();
  save("prepared.json", summary.prepared);
  const late = await call("late-acknowledged-write", "chat.inject", {
    agentId: "main",
    sessionKey: session.key,
    message: marker + "-after-preparation",
  });
  assert(late.ok && late.messageId);
  summary.lateMessageId = late.messageId;
  assert(!fs.existsSync(statePreimage), "State preimage already existed before stop");
  const stoppedAt = performance.now();
  await stop(current);
  current = start("gateway-after", ["gateway", "run"]);
  await ready(current);
  stopToReadyMs = performance.now() - stoppedAt;
  summary.afterServing = await serving("probe-after");
  assert.equal(summary.afterServing.buildId, expected.buildId);
  const history = await call("history-after", "chat.history", {
    agentId: "main",
    sessionKey: session.key,
    limit: 20,
  });
  assert.equal(history.sessionId, session.sessionId);
  checkHistoryMessage(history.messages, acknowledged.messageId, marker);
  checkHistoryMessage(history.messages, late.messageId, marker + "-after-preparation");
  summary.after = await stores();
  save("after.json", summary.after);
  summary.payloadAfter = await payloadFingerprint(summary.after.state.namespace);
  assert.deepEqual(summary.payloadAfter, summary.payloadBefore, "Seeded payload changed");
  for (const role of ["state", "agent"]) {
    assert.equal(summary.after[role].storeId, summary.before[role].storeId);
  }
  summary.recovery = await checkRecovery(summary);
  summary.status = "passed";
} catch (error) {
  summary.status = "failed";
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    try {
      await stop(child);
    } catch (error) {
      summary.status = "failed";
      summary.cleanupError = String(error);
      process.exitCode = 1;
    }
  }
  if (summary.status === "passed") {
    if (summary.recovery.stateCopy) {
      summary.stopToReadyMs = stopToReadyMs;
    } else {
      summary.noStateCopyControlStopToReadyMs = stopToReadyMs;
    }
  }
  save("summary.json", summary);
  console.log(
    JSON.stringify({
      status: summary.status,
      error: summary.error,
      expectedRecovery: recovery,
      stopToReadyMs: summary.stopToReadyMs,
      noStateCopyControlStopToReadyMs: summary.noStateCopyControlStopToReadyMs,
      cleanupError: summary.cleanupError,
    }),
  );
}
