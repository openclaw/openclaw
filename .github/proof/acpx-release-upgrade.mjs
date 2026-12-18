import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const candidate = process.env.CANDIDATE_SHA;
assert.match(candidate ?? "", /^[a-f0-9]{40}$/);
const root = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP, "acpx-release-upgrade-"));
const output = path.resolve(process.env.PROOF_OUTPUT);
await fs.mkdir(output, { recursive: true });
const nativeHome = process.env.PROOF_HOME;
assert.equal(nativeHome, path.join(process.env.RUNNER_TEMP, "acpx-upgrade-home"));
const state = path.join(root, "state");
const workspace = path.join(root, "workspace");
const prefix = path.join(root, "install");
const configPath = path.join(state, "openclaw.json");
const acpxState = path.join(root, "acpx");
await fs.mkdir(state, { recursive: true });
await fs.mkdir(workspace, { recursive: true });
const token = randomBytes(24).toString("hex");
const server = net.createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const cliPath = path.join(prefix, "lib/node_modules/openclaw/openclaw.mjs");
const env = {
  ...process.env,
  HOME: nativeHome,
  CLAUDE_CONFIG_DIR: path.join(nativeHome, ".claude"),
  PATH: `${prefix}/bin:${process.env.PATH}`,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENCLAW_GATEWAY_PORT: String(port),
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_CANVAS_HOST: "1",
};
const secretValues = Object.entries(env)
  .filter(
    ([k, v]) =>
      /TOKEN|KEY|SECRET|CREDENTIAL|AUTH_JSON/.test(k) && typeof v === "string" && v.length > 6,
  )
  .map(([, v]) => v)
  .concat(token, root, nativeHome, process.env.HOME)
  .filter(Boolean);
function clean(value) {
  let text = String(value);
  for (const secret of secretValues) text = text.split(secret).join("[redacted]");
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}
const report = {
  baseline: { version: "2026.12.15", source: "5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8" },
  candidate: { source: candidate },
  phases: [],
  limits: [
    "Direct Gateway-backed ACP agent path, not Slack transport.",
    "No cron or MCP claim.",
    "No fabricated session records or mock adapter.",
  ],
};
let gateway;
let gatewayLog;
function phase(name) {
  report.phases.push({ name, at: new Date().toISOString() });
  console.log(name);
}
function command(name, executable, args, timeout = 300000) {
  const result = spawnSync(executable, args, {
    env,
    cwd: workspace,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(
      `${name} failed (${result.status ?? result.signal}): ${clean((result.stderr || result.stdout || result.error).slice(-9000))}`,
    );
  return result.stdout.trim();
}
function cli(name, args, timeout) {
  return command(name, process.execPath, [cliPath, ...args], timeout);
}
function rpc(method, params) {
  return JSON.parse(
    cli(method, [
      "gateway",
      "call",
      method,
      "--url",
      `ws://127.0.0.1:${port}`,
      "--token",
      token,
      "--params",
      JSON.stringify(params),
      "--timeout",
      "20000",
      "--json",
    ]),
  );
}
function agent(key, message, label) {
  const value = JSON.parse(
    cli(
      label,
      [
        "agent",
        "--agent",
        "upgrade",
        "--session-key",
        key,
        "--message",
        message,
        "--timeout",
        "300",
        "--json",
      ],
      360000,
    ),
  );
  assert.notEqual(value.status, "error", label);
  assert.notEqual(value.result?.status, "error", label);
  const payloads = value.result?.payloads ?? value.payloads;
  assert.ok(Array.isArray(payloads), `${label}: assistant reply payloads`);
  assert.ok(
    payloads.every((payload) => payload.isError !== true),
    `${label}: no error payload`,
  );
  const text = payloads.map((payload) => payload.text ?? "").join("\n");
  assert.ok(text.trim(), `${label}: nonempty assistant reply`);
  return text;
}
async function start(label) {
  gatewayLog = path.join(root, `${label}-gateway.log`);
  const log = openSync(gatewayLog, "w", 0o600);
  gateway = spawn(
    process.execPath,
    [
      cliPath,
      "gateway",
      "run",
      "--bind",
      "loopback",
      "--port",
      String(port),
      "--auth",
      "token",
      "--token",
      token,
    ],
    { env, cwd: workspace, detached: true, stdio: ["ignore", log, log] },
  );
  closeSync(log);
  let last = "";
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (gateway.exitCode !== null)
      throw new Error(`${label} Gateway exited: ${clean(await fs.readFile(gatewayLog, "utf8"))}`);
    const r = spawnSync(
      process.execPath,
      [
        cliPath,
        "gateway",
        "health",
        "--url",
        `ws://127.0.0.1:${port}`,
        "--token",
        token,
        "--timeout",
        "2000",
        "--json",
      ],
      { env, cwd: workspace, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 },
    );
    if (r.status === 0) {
      phase(`${label}:gateway-ready`);
      return;
    }
    last = r.stderr || r.stdout;
    await delay(1000);
  }
  throw new Error(
    `${label} readiness failed: ${clean(last)}\n${clean((await fs.readFile(gatewayLog, "utf8")).slice(-9000))}`,
  );
}
async function stop() {
  if (!gateway) return;
  const child = gateway;
  gateway = undefined;
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    const deadline = Date.now() + 30000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline)
      await delay(100);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
  phase("owned-gateway-stopped");
}
function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}
async function record(marker) {
  const directory = path.join(acpxState, "sessions");
  const rows = [];
  for (const name of await fs.readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const value = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
    if (value.schema === "acpx.session.v1" && JSON.stringify(value.messages).includes(marker))
      rows.push(value);
  }
  assert.equal(rows.length, 1, "one real persisted ACP conversation");
  const row = rows[0];
  for (const field of ["acpx_record_id", "acp_session_id"])
    assert.ok(row[field], `persisted ${field}`);
  assert.ok(row.messages.length >= 2, "stored conversation history");
  assert.ok(row.acpx?.current_model_id, "stored model preference");
  return row;
}
function observe(row) {
  return {
    recordId: digest(row.acpx_record_id),
    backendId: digest(row.acp_session_id),
    nativeId: typeof row.agent_session_id === "string" ? digest(row.agent_session_id) : null,
    model: row.acpx.current_model_id,
    mode: row.acpx.current_mode_id ?? null,
    messages: row.messages.length,
  };
}
function historyContent(history) {
  assert.ok(Array.isArray(history.messages), "Gateway history messages");
  return history.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map(({ role, content }) => ({ role, content }));
}
function sameConversation(before, after) {
  assert.equal(after.acpx_record_id, before.acpx_record_id, "record identity survives");
  assert.equal(after.acp_session_id, before.acp_session_id, "ACP conversation identity survives");
  if (typeof before.agent_session_id === "string") {
    assert.equal(
      after.agent_session_id,
      before.agent_session_id,
      "reported native conversation identity survives",
    );
  }
  assert.equal(after.acpx.current_model_id, before.acpx.current_model_id, "saved model survives");
  assert.equal(
    after.acpx.current_mode_id ?? null,
    before.acpx.current_mode_id ?? null,
    "saved mode survives",
  );
  assert.ok(after.messages.length > before.messages.length, "continued history grows");
  assert.deepEqual(
    after.messages.slice(0, before.messages.length),
    before.messages,
    "all old ACP messages remain unchanged",
  );
}
async function pluginIdentity(expected) {
  const info = JSON.parse(cli("plugin info", ["plugins", "info", "acpx", "--json"]));
  let dir =
    info.install?.installPath ||
    info.plugin?.rootDir ||
    (info.plugin?.source ? path.dirname(info.plugin.source) : null);
  assert.ok(dir, "plugin info exposes installed root");
  while (
    !existsSync(path.join(dir, "package.json")) ||
    JSON.parse(readFileSync(path.join(dir, "package.json"))).name !== "@openclaw/acpx"
  ) {
    const parent = path.dirname(dir);
    assert.notEqual(parent, dir, "installed ACPX package root");
    dir = parent;
  }
  const req = createRequire(path.join(dir, "package.json"));
  let runtimeDir = path.dirname(req.resolve("acpx/runtime"));
  while (!existsSync(path.join(runtimeDir, "package.json"))) runtimeDir = path.dirname(runtimeDir);
  const dependency = JSON.parse(readFileSync(path.join(runtimeDir, "package.json")));
  assert.equal(dependency.version, expected);
  return {
    plugin: JSON.parse(readFileSync(path.join(dir, "package.json"))).version,
    acpx: dependency.version,
    runtimeSha256: digest(readFileSync(req.resolve("acpx/runtime"))),
  };
}
try {
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
        agents: { defaults: { workspace }, entries: { upgrade: { workspace } } },
      },
      null,
      2,
    ),
  );
  phase("install-actual-npm-release");
  const released = await fetch("https://registry.npmjs.org/openclaw/-/openclaw-2026.12.15.tgz");
  assert.equal(released.status, 200, "released npm tarball");
  const releasedBytes = Buffer.from(await released.arrayBuffer());
  assert.equal(
    "sha512-" + createHash("sha512").update(releasedBytes).digest("base64"),
    "sha512-8e/vK3xsGpHcLPp8Z8uU9LnukZPRVeAIt1qoe981jOQTRpbB/jp3/qm+9I6w6aqA8J5XcmuM3aidCrpjBPxAEA==",
    "released npm integrity",
  );
  const releasedArchive = path.join(root, "openclaw-release.tgz");
  await fs.writeFile(releasedArchive, releasedBytes);
  report.baseline.npmSha256 = createHash("sha256").update(releasedBytes).digest("hex");
  command(
    "baseline install",
    "npm",
    ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", releasedArchive],
    600000,
  );
  const baselineBuild = JSON.parse(
    await fs.readFile(path.join(prefix, "lib/node_modules/openclaw/dist/build-info.json"), "utf8"),
  );
  assert.equal(baselineBuild.version, report.baseline.version);
  assert.equal(baselineBuild.commit, report.baseline.source);
  cli(
    "baseline plugin install",
    ["plugins", "install", "npm:@openclaw/acpx@2026.12.15", "--pin"],
    600000,
  );
  report.baseline.installed = await pluginIdentity("0.26.0");
  const cfg = JSON.parse(await fs.readFile(configPath, "utf8"));
  cfg.agents.entries.upgrade = {
    ...cfg.agents.entries.upgrade,
    runtime: {
      type: "acp",
      acp: { agent: "claude", backend: "acpx", mode: "persistent", cwd: workspace },
    },
    model: { primary: "claude-sonnet-4-6" },
  };
  cfg.acp = {
    enabled: true,
    backend: "acpx",
    defaultAgent: "claude",
    allowedAgents: ["claude"],
    dispatch: { enabled: true },
  };
  cfg.plugins = {
    ...cfg.plugins,
    enabled: true,
    allow: [...new Set([...(cfg.plugins?.allow ?? []), "acpx"])],
    entries: {
      ...cfg.plugins?.entries,
      acpx: {
        ...cfg.plugins?.entries?.acpx,
        enabled: true,
        config: {
          ...cfg.plugins?.entries?.acpx?.config,
          stateDir: acpxState,
          probeAgent: "claude",
          permissionMode: "approve-all",
          nonInteractivePermissions: "deny",
        },
      },
    },
  };
  await fs.writeFile(configPath, JSON.stringify(cfg, null, 2));
  await start("release");
  const created = rpc("sessions.create", {
    agentId: "upgrade",
    permissionMode: "full",
    label: "retained-upgrade",
  });
  const key = created.key ?? created.sessionKey;
  assert.ok(key, "released Gateway created session");
  const marker = `cedar canoe ${["amber", "violet", "silver", "quiet"][randomBytes(1)[0] % 4]} ${randomBytes(3).toString("hex")}`;
  const first = agent(
    key,
    `Remember this harmless phrase for our later conversation: ${marker}. Reply with only that phrase. Do not use tools.`,
    "release initial turn",
  );
  assert.ok(JSON.stringify(first).includes(marker), "release produced first reply");
  const modeControl = rpc("chat.send", {
    sessionKey: key,
    message: "/acp set-mode plan",
    idempotencyKey: randomBytes(16).toString("hex"),
  });
  assert.equal(typeof modeControl.runId, "string", "mode control accepted");
  const modeWait = rpc("agent.wait", { runId: modeControl.runId, timeoutMs: 15000 });
  assert.equal(modeWait.status, "ok", "mode control completed");
  assert.equal(
    (await record(marker)).acpx.current_mode_id,
    "plan",
    "nondefault mode accepted by real adapter",
  );
  const recall = agent(
    key,
    "Repeat the harmless phrase I asked you to remember, with no other text. Do not use tools or read files.",
    "release recall",
  );
  assert.ok(JSON.stringify(recall).includes(marker), "release conversation works before upgrade");
  const beforeDescription = rpc("sessions.describe", { key }).session;
  const beforeHistory = rpc("chat.history", { sessionKey: key, limit: 100 });
  assert.ok(JSON.stringify(beforeHistory).includes(marker));
  await stop();
  const before = await record(marker);
  report.baseline.record = observe(before);
  assert.equal(before.acpx.current_mode_id, "plan", "released nondefault mode persisted");
  const retainedHistory = historyContent(beforeHistory);
  assert.ok(
    retainedHistory.some(
      (message) => message.role === "assistant" && JSON.stringify(message.content).includes(marker),
    ),
    "released assistant history exists",
  );
  report.baseline.historyMessages = retainedHistory.length;
  if (Number.isInteger(before.pid) && before.pid > 1) {
    let alive = true;
    try {
      process.kill(before.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") alive = false;
      else throw error;
    }
    assert.equal(alive, false, "released runtime process stopped before replacement");
  }
  await fs.cp(state, path.join(root, "state-backup"), { recursive: true });
  await fs.cp(acpxState, path.join(root, "acpx-backup"), { recursive: true });
  await fs.cp(
    path.join(nativeHome, ".claude", "projects"),
    path.join(root, "native-projects-backup"),
    { recursive: true },
  );
  phase("released-conversation-created-and-backed-up");
  command(
    "candidate core install",
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      process.env.CANDIDATE_PACKAGE,
    ],
    600000,
  );
  const candidateBuild = JSON.parse(
    await fs.readFile(path.join(prefix, "lib/node_modules/openclaw/dist/build-info.json"), "utf8"),
  );
  assert.equal(candidateBuild.commit, candidate, "installed candidate commit");
  report.candidate.version = candidateBuild.version;
  cli(
    "candidate plugin install",
    [
      "plugins",
      "install",
      `npm-pack:${process.env.CANDIDATE_PLUGIN}`,
      "--force",
      "--accept-capabilities",
    ],
    600000,
  );
  report.candidate.installed = await pluginIdentity("0.27.0");
  const installedRecord = await record(marker);
  assert.deepEqual(
    installedRecord,
    before,
    "package replacement preserves the whole released ACP record",
  );
  phase("same-install-and-state-upgraded");
  await start("candidate");
  const afterDescription = rpc("sessions.describe", { key }).session;
  assert.equal(
    afterDescription.sessionId,
    beforeDescription.sessionId,
    "OpenClaw session identity survives",
  );
  const afterHistory = rpc("chat.history", { sessionKey: key, limit: 100 });
  assert.deepEqual(
    historyContent(afterHistory),
    retainedHistory,
    "all released Gateway user and assistant content loads unchanged",
  );
  const loadedRecord = await record(marker);
  assert.deepEqual(
    loadedRecord.messages,
    before.messages,
    "all released ACP history loads unchanged",
  );
  assert.equal(loadedRecord.acpx.current_mode_id, "plan", "saved nondefault mode loads");
  const continued = agent(
    key,
    "Repeat the harmless phrase I asked you to remember before the restart, with no other text. Do not use tools or read files.",
    "candidate continuation",
  );
  assert.ok(
    JSON.stringify(continued).includes(marker),
    "actual adapter recalls released conversation",
  );
  const continuedHistory = historyContent(rpc("chat.history", { sessionKey: key, limit: 100 }));
  assert.deepEqual(
    continuedHistory.slice(0, retainedHistory.length),
    retainedHistory,
    "released Gateway history remains after continuation",
  );
  await stop();
  const after = await record(marker);
  sameConversation(before, after);
  report.candidate.record = observe(after);
  phase("real-adapter-continuation-after-upgrade-passed");
  await start("candidate-restart");
  const restarted = agent(
    key,
    "Repeat our remembered harmless phrase once more, with no other text. Do not use tools or read files.",
    "candidate second restart",
  );
  assert.ok(
    JSON.stringify(restarted).includes(marker),
    "candidate retains conversation across another restart",
  );
  await stop();
  const final = await record(marker);
  sameConversation(after, final);
  report.candidate.afterRestart = observe(final);
  report.status = "passed";
  report.sameInstall = true;
  report.sameState = true;
  report.originalOpenClawSessionIdPreserved = true;
  report.realAdapter = "claude";
  report.savedMode = "plan";
  report.modelProof =
    "Configured model retained; nondefault plan mode selected through the released Gateway and retained through upgrade.";
  phase("upgrade-and-second-restart-passed");
} catch (error) {
  report.status = "failed";
  report.error = clean(error?.stack ?? error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await stop();
  if (gatewayLog && existsSync(gatewayLog)) {
    const log = await fs.readFile(gatewayLog);
    report.gatewayLog = {
      bytes: log.length,
      sha256: createHash("sha256").update(log).digest("hex"),
    };
  }
  await fs.writeFile(
    path.join(output, "upgrade-result.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(nativeHome, { recursive: true, force: true });
  assert.equal(
    existsSync(root) || existsSync(nativeHome),
    false,
    "task-owned product and native state removed",
  );
  await fs.writeFile(
    path.join(output, "cleanup.txt"),
    "Task-owned installation, OpenClaw/ACPX/native Claude state, backups and Gateway processes removed. Workflow finalizer also removes the job-private authentication home.\n",
  );
}
