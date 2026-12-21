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
const [
  installPrefix,
  targetTarball,
  root,
  socket,
  cache,
  seed = "64",
  recovery = "state-copy",
  profileDir,
  ...extra
] = process.argv.slice(2);
assert.equal(extra.length, 0, "Unexpected workload argument");
for (const value of [installPrefix, targetTarball, root, socket, cache]) {
  assert(
    value && path.isAbsolute(value),
    "Usage: postgres-recovery-update-measure.mjs <installed-prefix> <target.tgz> <fresh-work-dir> <pg-socket-dir> <npm-cache> [MiB] [state-copy|no-state-copy|cutover-copy|cutover-reuse] [fresh-absolute-cpu-profile-dir]",
  );
}
const seedMiB = Number(seed);
assert(
  /^\d+$/u.test(seed) && Number.isInteger(seedMiB) && seedMiB >= 0 && seedMiB <= 1024,
  "MiB must be an integer from 0 (unseeded control) to 1024",
);
assert(
  ["state-copy", "no-state-copy", "cutover-copy", "cutover-reuse"].includes(recovery),
  "Invalid state recovery expectation",
);
const paired = recovery === "cutover-copy" || recovery === "cutover-reuse";
const witness = paired ? await import("./postgres-recovery-update-witness.mjs") : undefined;
if (paired) {
  assert.equal(seedMiB, 64, "Paired cutover cells require the same 64 MiB seed");
}
const home = path.join(root, "home");
const state = path.join(home, ".openclaw");
const artifacts = path.join(root, "artifacts");
assert(!fs.existsSync(state), "Diagnostic requires fresh task state");
if (profileDir !== undefined) {
  assert(
    path.isAbsolute(profileDir) && !/\p{Cc}/u.test(profileDir),
    "Expected an absolute CPU profile directory without control characters",
  );
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  assert(
    fs.lstatSync(profileDir).isDirectory() && fs.readdirSync(profileDir).length === 0,
    "CPU profile directory must be fresh and empty",
  );
}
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
const pairedInputs = paired
  ? await (
      await import("../e2e/lib/upgrade-survivor/postgres-cutover/qualify.mjs")
    ).inputs(path.dirname(targetTarball), baseline.version)
  : undefined;
if (pairedInputs) {
  assert.equal(path.basename(targetTarball), "next.tgz");
  assert.equal(baseline.buildId, pairedInputs.previous.buildId);
  assert.equal(baseline.commit, pairedInputs.previous.commit);
  assert(!fs.existsSync(path.join(state, "cutover-arm.json")));
}
const stateFile = path.join(state, "state/openclaw.sqlite");
const statePreimage = stateFile + ".pre-" + expected.buildId;
const port = 18789;
const connectionRole =
  paired && process.env.CUTOVER_MEASURE_LIMITED_ROLE === "1" ? "measure" : "postgres";
const dsn =
  `postgresql://${connectionRole}@localhost/${connectionRole}?host=` + encodeURIComponent(socket);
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
function processStat(pid, stat = `/proc/${pid}/stat`) {
  let text;
  try {
    text = fs.readFileSync(stat, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") {
      return undefined;
    }
    throw error;
  }
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return {
    pid,
    state: fields[0],
    parent: Number(fields[1]),
    group: Number(fields[2]),
    session: Number(fields[3]),
    birth: fields[19],
  };
}
function live(stat) {
  return stat && stat.state !== "Z" && stat.state !== "X";
}
function ownGroup(task, leader) {
  assert(
    leader &&
      Number.isSafeInteger(leader.pid) &&
      leader.pid > 1 &&
      leader.pid <= 0x7fffffff &&
      leader.group === leader.pid &&
      leader.session === leader.pid,
    "Expected an isolated workload process group",
  );
  task.groups.set(leader.pid, leader.birth);
}
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}
function groupLive(pid, birth) {
  if (!signalGroup(pid, 0)) {
    return false;
  }
  const leader = processStat(pid);
  if (leader && leader.birth !== birth) {
    return false;
  }
  if (live(leader)) {
    return true;
  }
  let found = false;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) {
      continue;
    }
    const member = processStat(Number(entry));
    if (member?.group !== pid) {
      continue;
    }
    found = true;
    if (live(member)) {
      return true;
    }
    let tids;
    try {
      tids = fs.readdirSync(`/proc/${entry}/task`);
    } catch (error) {
      if (error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (tids.some((tid) => live(processStat(Number(tid), `/proc/${entry}/task/${tid}/stat`)))) {
      return true;
    }
  }
  return !found && signalGroup(pid, 0);
}
function liveGroups(task, signal) {
  for (const [pid, birth] of task.groups) {
    if (!groupLive(pid, birth)) {
      task.groups.delete(pid);
    } else if (signal) {
      signalGroup(pid, signal);
    }
  }
  return task.groups.size;
}
function launcherGroups(task, runtime) {
  let ancestor = runtime;
  const groups = [];
  while (ancestor && ancestor.pid !== task.child.pid && ancestor.pid > 1) {
    if (ancestor.group === ancestor.pid && ancestor.session === ancestor.pid) {
      groups.push(ancestor);
    }
    ancestor = processStat(ancestor.parent);
  }
  return live(runtime) &&
    live(ancestor) &&
    ancestor.pid === task.child.pid &&
    ancestor.birth === task.groups.get(task.child.pid)
    ? groups
    : undefined;
}
function hasLaunchTag(pid, tag) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(tag);
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) {
      return false;
    }
    throw error;
  }
}
function discoverGatewayGroups(task) {
  if (!task.launchId) {
    return;
  }
  const tag = "OPENCLAW_PERF_GATEWAY_LAUNCH=" + task.launchId;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) {
      continue;
    }
    const member = processStat(Number(entry));
    if (!live(member) || member.group <= 1 || task.groups.has(member.group)) {
      continue;
    }
    if (launcherGroups(task, member) || hasLaunchTag(member.pid, tag)) {
      const leader = processStat(member.group);
      const current = processStat(member.pid);
      if (live(current) && current.birth === member.birth && current.group === member.group) {
        task.groups.set(member.group, leader?.birth);
      }
    }
  }
}
function start(name, args, launchId, nodeArgs = []) {
  const stdout = fs.openSync(path.join(artifacts, name + ".stdout"), "w");
  const stderr = fs.openSync(path.join(artifacts, name + ".stderr"), "w");
  const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
    env: {
      ...env,
      ...(launchId && { OPENCLAW_PERF_GATEWAY_LAUNCH: launchId }),
      ...(nodeArgs.length && {
        NODE_OPTIONS: nodeArgs.map((arg) => JSON.stringify(arg)).join(" "),
      }),
    },
    cwd: home,
    detached: true,
    stdio: ["ignore", stdout, stderr],
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  const task = {
    child,
    launchId,
    groups: new Map(),
    exited: once(child, "exit").catch((/** @type {unknown} */ error) => [
      null,
      error instanceof Error ? error.message : String(error),
    ]),
  };
  children.add(task);
  if (child.pid !== undefined) {
    ownGroup(task, processStat(child.pid));
  }
  return task;
}
const captures = [];
function startGateway(name) {
  const args = ["gateway", "run"];
  if (profileDir === undefined) {
    return start(name, args, randomUUID());
  }
  const directory = path.join(profileDir, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  const task = start(name, args, randomUUID(), ["--cpu-prof", "--cpu-prof-dir=" + directory]);
  captures.push({ name, directory, launcherPid: task.child.pid, launchArgs: task.child.spawnargs });
  return task;
}
function servingPid(name) {
  const stdout = fs.readFileSync(path.join(artifacts, name + ".stdout"), "utf8");
  const runtime = [...stdout.matchAll(/\[gateway\] native runtime: (\{[^\n]+\})/gu)];
  assert.equal(runtime.length, 1, "Expected one serving Gateway runtime: " + name);
  const { pid } = JSON.parse(runtime[0][1]);
  assert(Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff, "Invalid serving Gateway PID");
  return pid;
}
function bindServingGateway(task, name) {
  const runtime = processStat(servingPid(name));
  const groups = launcherGroups(task, runtime);
  assert(groups, "Serving Gateway is not a live child of the workload launcher");
  for (const group of groups) {
    ownGroup(task, group);
  }
  task.serving = runtime;
}
function collectGatewayProfile(capture) {
  const { name, directory } = capture;
  const pid = servingPid(name);
  const files = fs
    .readdirSync(directory)
    .filter((file) => file.endsWith(".cpuprofile"))
    .toSorted();
  const owned = files.filter(
    (file) =>
      /^CPU\.\d{8}\.\d{6}\.\d+\.\d+\.\d+\.cpuprofile$/u.test(file) &&
      file.split(".")[3] === String(pid),
  );
  const main = owned.filter((file) => file.split(".")[4] === "0");
  assert.equal(main.length, 1, "Expected one serving Gateway main-thread CPU profile: " + name);
  const profile = JSON.parse(fs.readFileSync(path.join(directory, main[0]), "utf8"));
  assert(
    profile.nodes?.length &&
      profile.samples?.length &&
      profile.samples.length === profile.timeDeltas?.length &&
      profile.endTime > profile.startTime,
    "Empty or invalid serving Gateway CPU profile: " + name,
  );
  return {
    ...capture,
    gatewayPid: pid,
    mainProfile: main[0],
    gatewayProfiles: owned,
    samples: profile.samples.length,
  };
}
async function command(name, args) {
  const task = start(name, args);
  const exit = await join(task, 300000);
  if (!exit) {
    await terminate(task);
    throw new Error(name + " timed out");
  }
  const [code, signal] = exit;
  assert.equal(code, 0, name + " failed: " + (signal ?? code));
  return fs.readFileSync(path.join(artifacts, name + ".stdout"), "utf8");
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
async function join(task, ms, stopRemaining = false) {
  let timer;
  let expired = false;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(null);
    }, ms);
  });
  try {
    const exit = await Promise.race([task.exited, deadline]);
    if (!exit) {
      return null;
    }
    for (;;) {
      discoverGatewayGroups(task);
      if (!liveGroups(task, stopRemaining ? "SIGTERM" : undefined)) {
        break;
      }
      do {
        if (expired) {
          return null;
        }
        await delay(20);
      } while (liveGroups(task));
    }
    children.delete(task);
    return exit;
  } finally {
    clearTimeout(timer);
  }
}
async function terminate(task, strict = false) {
  if (strict) {
    const current = processStat(task.serving.pid);
    assert(
      live(current) &&
        current.birth === task.serving.birth &&
        task.child.exitCode === null &&
        task.child.signalCode === null &&
        live(processStat(task.child.pid)),
      "Gateway exited before requested shutdown",
    );
    const sent = task.child.kill("SIGTERM");
    const exit = await join(task, 30000);
    assert(exit, "Gateway shutdown required supplemental cleanup");
    const [code, signal] = exit;
    assert(sent && code === 0, "Gateway shutdown failed: " + (signal ?? code));
    return;
  }
  discoverGatewayGroups(task);
  liveGroups(task, "SIGTERM");
  let exit = await join(task, 30000, true);
  if (!exit) {
    discoverGatewayGroups(task);
    liveGroups(task, "SIGKILL");
    exit = await join(task, 5000);
    assert(exit, "Workload process group did not exit after SIGKILL");
  }
}
async function ready({ child }) {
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
function schemaCompatibility(metadata) {
  const floor = metadata.min_reader ?? metadata.version;
  const version = Number(metadata.version);
  const minReader = Number(floor);
  assert(
    /^\d+$/u.test(metadata.version) && Number.isSafeInteger(version),
    "Invalid schema version",
  );
  assert(
    /^\d+$/u.test(floor) &&
      Number.isSafeInteger(minReader) &&
      minReader >= (version === 0 ? 0 : 1) &&
      minReader <= version,
    "Invalid minimum reader",
  );
  return { version, minReader };
}
function diagnosticClient(statementMs = 30_000) {
  return new pg.Client({
    connectionString: dsn,
    connectionTimeoutMillis: 10_000,
    statement_timeout: statementMs,
    query_timeout: statementMs + 5_000,
  });
}
async function withPg(read) {
  const client = diagnosticClient();
  await client.connect();
  try {
    return await read(client);
  } finally {
    await client.end();
  }
}
async function copyCounts(source) {
  return withPg((client) => witness.copySnapshot(client, source.namespace));
}
async function imageIdentity(file) {
  return withPg(async (client) =>
    witness.physicalState(
      client,
      pg.escapeIdentifier,
      file,
      await readStore(client, file, "state"),
    ),
  );
}
async function pairedPrepared(summary) {
  const releaseRoot = path.join(state, "git-install");
  const trial = JSON.parse(fs.readFileSync(path.join(releaseRoot, "releases/.trial"), "utf8"));
  const runId = summary.update.runId;
  assert(typeof runId === "string" && runId.length > 0);
  assert.equal(trial.runId, runId);
  assert.equal(trial.phase, "pending");
  assert.equal(trial.buildId, expected.buildId);
  assert.equal(trial.version, expected.version);
  assert.equal(trial.attempts, 0);
  const source = await imageIdentity(stateFile);
  assert.equal(source.storeId, summary.before.state.storeId);
  assert.equal(source.namespace, summary.before.state.namespace);
  assert.equal(source.version, pairedInputs.previous.schema);
  assert.equal(source.hasLogicalMinReader, pairedInputs.hasLogicalMinReader);
  const result = { runId, source, trialTarget: trial.target };
  if (recovery === "cutover-copy") {
    assert.deepEqual(
      summary.prepared.restoreNamespaces,
      summary.before.restoreNamespaces,
      "unexpected online copy on baseline",
    );
    assert.deepEqual(await payloadFingerprint(source.namespace), summary.payloadBefore);
    return result;
  }
  assert(
    summary.update.steps.some((s) => s.step === "recovery:prepare" && s.status === "completed"),
  );
  const { row, file } = witness.readPreparedReceipt(releaseRoot, trial, stateFile);
  const image = await imageIdentity(file);
  const payload = await payloadFingerprint(image.namespace);
  witness.verifyCapture(
    source,
    image,
    row,
    summary.before.restoreNamespaces,
    summary.prepared.restoreNamespaces,
    summary.payloadBefore,
    payload,
  );
  return { ...result, row, image, payload };
}
async function stores() {
  const client = diagnosticClient();
  await client.connect();
  try {
    const result = {};
    result.state = await readStore(client, stateFile, "state");
    result.agent = await readStore(
      client,
      path.join(state, "agents/main/agent/openclaw-agent.sqlite"),
      "agent",
    );
    const namespaces = (
      await client.query(
        `SELECT n.nspname, EXISTS (
           SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid
           AND c.relname = 'openclaw_schema_meta' AND c.relkind IN ('r','p')
         ) AS has_metadata FROM pg_namespace n ORDER BY n.nspname`,
      )
    ).rows;
    result.restoreNamespaces = namespaces
      .map((r) => r.nspname)
      .filter((n) => n.startsWith("restore_"));
    result.storeNamespaces = namespaces.filter((r) => r.has_metadata).map((r) => r.nspname);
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
  if (paired) {
    assert.equal(trial.target, summary.paired.trialTarget);
    assert.equal(trial.buildId, expected.buildId);
    assert.equal(trial.phase, "committed");
    assert.equal(trial.outcome?.status, "succeeded");
  }
  const manifestFile = path.join(path.dirname(path.resolve(releaseRoot, trial.target)), ".restore");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.runId, runId);
  const entries = manifest.files.filter((entry) => entry.live === stateFile);
  if (recovery === "no-state-copy") {
    assert.equal(
      summary.after.state.namespace,
      summary.before.state.namespace,
      "Live state namespace changed in no-state-copy control",
    );
    assert.equal(entries.length, 0, "Unexpected state recovery manifest entry");
    assert(!fs.existsSync(statePreimage), "Unexpected state recovery preimage");
  } else {
    assert.equal(
      entries.length,
      1,
      "Expected a recovery manifest entry for the seeded state store",
    );
    assert.equal(entries[0].preimage, statePreimage);
    assert(fs.lstatSync(statePreimage).isFile(), "Expected a regular state preimage");
  }
  const client = diagnosticClient();
  await client.connect();
  try {
    if (recovery === "no-state-copy") {
      const existing = new Set(summary.before.storeNamespaces);
      for (const namespace of summary.after.storeNamespaces.filter((n) => !existing.has(n))) {
        const { rowCount } = await client.query(
          "SELECT 1 FROM " +
            pg.escapeIdentifier(namespace) +
            ".openclaw_schema_meta WHERE store = 'state' AND store_id = $1 LIMIT 1",
          [summary.before.state.storeId],
        );
        assert.equal(rowCount, 0, "Unexpected state recovery namespace: " + namespace);
      }
      return { runId, manifestFile, stateCopy: false };
    }
    const clone = await readStore(client, statePreimage, "state");
    assert.equal(
      clone.storeId,
      summary.before.state.storeId,
      "Wrong state store in recovery preimage",
    );
    assert.notEqual(clone.namespace, summary.before.state.namespace);
    assert.notEqual(clone.namespace, summary.after.state.namespace);
    const before = schemaCompatibility(summary.before.state.metadata);
    const recovered = schemaCompatibility(clone.metadata);
    assert.equal(recovered.version, before.version, "Recovery schema version changed");
    assert.equal(recovered.minReader, before.minReader, "Recovery minimum reader changed");
    if (recovery !== "cutover-reuse") {
      assert(
        !summary.prepared.restoreNamespaces.includes(clone.namespace),
        "Recovery namespace existed before stop",
      );
    }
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
    if (paired) {
      const physical = await witness.physicalState(
        client,
        pg.escapeIdentifier,
        statePreimage,
        clone,
      );
      for (const key of [
        "storeId",
        "version",
        "minReader",
        "hasLogicalMinReader",
        "logicalMinReader",
      ]) {
        assert.equal(physical[key], summary.paired.source[key]);
      }
      const active = await imageIdentity(stateFile);
      assert.equal(active.namespace, summary.paired.source.namespace);
      assert.equal(active.oid, summary.paired.source.oid);
      assert.equal(active.version, pairedInputs.next.schema);
      assert(
        active.minReader > summary.paired.source.version,
        "successor did not raise the reader floor",
      );
      assert.equal(Number(summary.after.agent.metadata.version), pairedInputs.next.agentSchema);
      if (recovery === "cutover-reuse") {
        witness.verifyReuse(summary.paired, runId, physical, payload);
      }
      const output = ["stdout", "stderr"]
        .map((ext) => fs.readFileSync(path.join(artifacts, "gateway-after." + ext), "utf8"))
        .join("\n");
      witness.verifyPublication(
        output,
        stateFile,
        recovery === "cutover-reuse" ? "reused" : "copied",
      );
    }
    return { runId, manifestFile, stateCopy: true, preimage: statePreimage, ...clone, payload };
  } finally {
    await client.end();
  }
}
async function payloadFingerprint(namespace) {
  const c = diagnosticClient(600_000);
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
  const c = diagnosticClient();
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
  profiled: profileDir !== undefined,
  workload: seedMiB === 0 ? "unseeded-control" : "seeded",
  expectedRecovery: recovery,
};
if (paired) {
  assert.equal(summary.targetSha256, process.env.CUTOVER_NEXT_SHA256);
}
save("summary.json", summary);
let current;
let stopToReadyMs;
const copies = {};
const workspace = path.join(root, "workspace");
const workspaceDoc = { agentId: "main", name: "MEMORY.md" };
const lateContent = marker + "-after-preparation";
async function workspaceRead(name) {
  const read = await call(name, "agents.files.get", workspaceDoc);
  const hash = witness.workspaceAck(read, workspace, lateContent);
  assert.equal(
    createHash("sha256")
      .update(fs.readFileSync(path.join(workspace, workspaceDoc.name)))
      .digest("hex"),
    hash,
  );
  return hash;
}

try {
  current = startGateway("gateway-before");
  await ready(current);
  discoverGatewayGroups(current);
  await call("rpc-bootstrap", "health", {});
  await call("rpc-read", "status", {});
  summary.beforeServing = await serving("probe-before");
  assert.equal(summary.beforeServing.buildId, baseline.buildId);
  bindServingGateway(current, "gateway-before");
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
  if (paired) {
    assert.equal(summary.payloadBefore.bytes, "67117056");
    copies.beforePrepare = await copyCounts(summary.before.state);
  }
  const prepareStart = performance.now();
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
  if (paired) {
    summary.prepareMs = performance.now() - prepareStart;
    copies.afterPrepare = await copyCounts(summary.before.state);
  }
  summary.servingAfterPreparation = await serving("probe-after-preparation");
  assert.equal(summary.servingAfterPreparation.buildId, baseline.buildId);
  summary.prepared = await stores();
  save("prepared.json", summary.prepared);
  if (paired) {
    summary.paired = await pairedPrepared(summary);
    const ack = await call("late-acknowledged-write", "agents.files.set", {
      ...workspaceDoc,
      expectedWorkspace: workspace,
      content: lateContent,
    });
    const hash = witness.workspaceAck(ack, workspace, lateContent, true);
    assert.equal(await workspaceRead("late-ack-reread"), hash);
    summary.lateWorkspaceAck = { method: "agents.files.set", hash };
  } else {
    const late = await call("late-acknowledged-write", "chat.inject", {
      agentId: "main",
      sessionKey: session.key,
      message: marker + "-after-preparation",
    });
    assert(late.ok && late.messageId);
    summary.lateMessageId = late.messageId;
  }
  assert(!fs.existsSync(statePreimage), "State preimage already existed before stop");
  assert(
    current.child.exitCode === null && current.child.signalCode === null,
    "Gateway exited before measured stop",
  );
  if (paired) {
    copies.beforeStop = await copyCounts(summary.before.state);
  }
  const stoppedAt = performance.now();
  await terminate(current, true);
  current = startGateway("gateway-after");
  await ready(current);
  stopToReadyMs = performance.now() - stoppedAt;
  if (paired) {
    copies.afterReady = await copyCounts(summary.before.state);
  }
  discoverGatewayGroups(current);
  summary.afterServing = await serving("probe-after");
  assert.equal(summary.afterServing.buildId, expected.buildId);
  bindServingGateway(current, "gateway-after");
  const history = await call("history-after", "chat.history", {
    agentId: "main",
    sessionKey: session.key,
    limit: 20,
  });
  assert.equal(history.sessionId, session.sessionId);
  checkHistoryMessage(history.messages, acknowledged.messageId, marker);
  if (paired) {
    assert.equal(await workspaceRead("workspace-after"), summary.lateWorkspaceAck.hash);
  } else {
    checkHistoryMessage(history.messages, summary.lateMessageId, marker + "-after-preparation");
  }
  summary.after = await stores();
  save("after.json", summary.after);
  summary.payloadAfter = await payloadFingerprint(summary.after.state.namespace);
  assert.deepEqual(summary.payloadAfter, summary.payloadBefore, "Seeded payload changed");
  for (const role of ["state", "agent"]) {
    assert.equal(summary.after[role].storeId, summary.before[role].storeId);
  }
  if (paired) {
    const trialPath = path.join(state, "git-install/releases/.trial");
    const deadline = performance.now() + 30000;
    while (true) {
      const trial = JSON.parse(fs.readFileSync(trialPath, "utf8"));
      assert.equal(trial.runId, summary.update.runId);
      if (trial.phase === "committed") {
        break;
      }
      assert(
        ["pending", "trial"].includes(trial.phase) && performance.now() < deadline,
        "trial did not commit",
      );
      await delay(100);
    }
  }
  summary.recovery = await checkRecovery(summary);
  await terminate(current, true);
  if (paired) {
    copies.afterStop = await copyCounts(summary.before.state);
    summary.seedTableCopies = {
      snapshots: copies,
      deltas: witness.phaseCounts(copies, summary.payloadBefore.rows),
    };
    summary.recoveryPublishMs = witness.recoveryPublishMs(
      fs.readFileSync(path.join(artifacts, "gateway-after.stderr"), "utf8"),
      fs.readFileSync(path.join(artifacts, "gateway-after.stdout"), "utf8"),
    );
    summary.sourceCommit = pairedInputs.sourceCommit;
    summary.servingTarballSha256 = process.env.CUTOVER_T_SHA256;
  }
  summary.status = "passed";
} catch (error) {
  summary.status = "failed";
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  for (const task of children) {
    try {
      await terminate(task);
    } catch (error) {
      summary.status = "failed";
      summary.cleanupError = String(error);
      process.exitCode = 1;
    }
  }
  if (summary.status === "passed") {
    if (summary.profiled) {
      try {
        summary.cpuProfiles = captures.map(collectGatewayProfile);
      } catch (error) {
        summary.status = "failed";
        summary.error = String(error);
        process.exitCode = 1;
      }
    } else if (summary.recovery.stateCopy) {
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
      profiled: summary.profiled,
      stopToReadyMs: summary.stopToReadyMs,
      noStateCopyControlStopToReadyMs: summary.noStateCopyControlStopToReadyMs,
      cleanupError: summary.cleanupError,
    }),
  );
}
