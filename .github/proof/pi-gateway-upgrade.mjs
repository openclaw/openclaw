import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const candidate = process.env.CANDIDATE_SHA;
assert.match(candidate ?? "", /^[a-f0-9]{40}$/);
const scratch = path.join(process.env.GITHUB_WORKSPACE, ".openclaw", "tmp", "pi-gateway-proof");
await fs.mkdir(scratch, { recursive: true });
const root = await fs.mkdtemp(path.join(scratch, "run-"));
const piPrefix = path.join(root, "native-pi");
assert.ok(!process.env.PI_ACP_PI_COMMAND?.trim(), "no native Pi launcher override");
const liveProvider = process.env.PI_LIVE_PROVIDER;
const liveModel = process.env.PI_LIVE_MODEL;
assert.ok(["anthropic", "openai"].includes(liveProvider), "explicit supported provider");
assert.match(liveModel ?? "", /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/, "explicit model ID");
assert.ok(
  process.env[liveProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"],
  "existing CI API-key route required; OAuth alone is not a Pi API-key credential",
);
const output = path.resolve(process.env.PROOF_OUTPUT);
assert.equal(
  output,
  path.join(process.env.GITHUB_WORKSPACE, "test-results", "pi-gateway-compat"),
  "sanitized artifact directory",
);
await fs.mkdir(output, { recursive: true });
const nativeHome = process.env.PROOF_HOME;
assert.equal(nativeHome, path.join(scratch, "native-home"));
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
  PI_SKIP_VERSION_CHECK: "1",
  npm_config_cache: path.join(root, "npm-cache"),
  npm_config_yes: "true",
  PATH: `${piPrefix}/bin:${prefix}/bin:${process.env.PATH}`,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENCLAW_GATEWAY_PORT: String(port),
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_CANVAS_HOST: "1",
};
const diagnosticSecrets = new Set([
  token,
  root,
  nativeHome,
  workspace,
  state,
  acpxState,
  ...Object.entries(env)
    .filter(
      ([key, value]) =>
        /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH/.test(key) &&
        typeof value === "string" &&
        value.length > 6,
    )
    .map(([, value]) => value),
]);
function diagnosticMessage(value) {
  const messages = [];
  const appendError = (entry) => {
    const error = entry?.error ?? entry?.result?.error;
    if (typeof error === "string") messages.push(error);
    else if (typeof error?.message === "string") messages.push(error.message);
  };
  if (value && typeof value === "object") appendError(value);
  for (const raw of [value?.stderr, value?.stdout]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const text = raw.replace(/\u001b\[[0-9;]*m/g, "").trim();
    try {
      appendError(JSON.parse(text));
    } catch {
      if (raw === value?.stderr) {
        const lines = text
          .split("\n")
          .filter(
            (line) =>
              /error|failed|cannot|not found|denied|unknown|timeout/i.test(line) &&
              !/[\[{]/.test(line) &&
              !/payloads|messages|tool_calls|content\s*:/i.test(line),
          );
        messages.push(...lines.slice(-3));
      }
    }
  }
  let result = messages.join(" | ");
  for (const secret of diagnosticSecrets)
    if (secret) result = result.split(secret).join("[redacted]");
  return (
    result
      .replace(/(?:sk-|Bearer\s+)[A-Za-z0-9_.-]{12,}/g, "[redacted]")
      .replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi, "[session-id]")
      .slice(0, 900) || null
  );
}

const expectedSignature = "Unknown command: get_available_thinking_levels";
function signals(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const codes = [
    "ACP_TURN_FAILED",
    "ACP_SESSION_INIT_FAILED",
    "ACP_BACKEND_UNAVAILABLE",
    "ETIMEDOUT",
    "ENOENT",
    "EACCES",
    "-32603",
    "-32000",
  ].filter((code) => text?.includes(code));
  const methods = [
    "session/load",
    "session/new",
    "session/prompt",
    "get_available_thinking_levels",
  ].filter((method) => text?.includes(method));
  const classes = ["SessionResumeRequiredError", "RequestError"].filter((name) =>
    text?.includes(name),
  );
  const unknownThinkingRpc = text?.includes(expectedSignature) ?? false;
  const refusalOrAuthFailure =
    /\brefusal\b|safety[_ -]refus|policy[_ -]refus|authentication required|invalid[_ -]api[_ -]key|permission[_ -]denied|unauthorized|insufficient[_ -]quota/i.test(
      text ?? "",
    );
  return {
    codes,
    methods,
    classes,
    unknownThinkingRpc,
    refusalOrAuthFailure,
    text: unknownThinkingRpc ? expectedSignature : "Raw error details withheld.",
  };
}
function failure(operation, details, metadata = {}) {
  const error = new Error("Proof operation failed");
  error.proofSummary = {
    operation,
    ...metadata,
    ...signals(details),
    diagnostic: diagnosticMessage(details),
  };
  return error;
}
function errorSummary(error) {
  if (error?.proofSummary) return error.proofSummary;
  return {
    operation: report.phases.at(-1)?.name ?? "setup",
    assertion: error?.code === "ERR_ASSERTION",
    ...signals({ code: error?.code, name: error?.name, message: error?.message }),
  };
}
const report = {
  baseline: { version: "2026.12.15", source: "5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8" },
  candidate: { source: candidate },
  provider: {
    id: liveProvider,
    model: liveModel,
    selection: ["explicit-provider", "preflight-key-presence"].includes(
      process.env.PI_LIVE_SELECTION,
    )
      ? process.env.PI_LIVE_SELECTION
      : "unspecified",
    credential: "existing trusted CI hydrator direct API-key environment",
    fallbackAttempted: false,
  },
  defaultLaunch: {
    piCommandOverride: false,
    pluginAgentOverride: false,
    nativeResolution: "first PATH entry: isolated native Pi 0.80.10 installation",
  },
  phases: [],
  limits: [
    "Direct Gateway-backed ACP agent path, not Slack transport.",
    "No cron or MCP claim.",
    "No fabricated session records, fake provider reply, adapter overlay, or launcher override.",
    "Pi 0.80.10 stays installed unchanged; actual provider replies are required for the baseline.",
    "Nondefault ACP mode selection and preservation are not verified.",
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
    throw failure(
      name,
      { stderr: result.stderr, stdout: result.stdout, code: result.error?.code },
      {
        exitCode: result.status,
        signal: ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV"].includes(result.signal)
          ? result.signal
          : null,
      },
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
function agent(sessionId, message, label) {
  const value = JSON.parse(
    cli(
      label,
      [
        "agent",
        "--agent",
        "upgrade",
        "--session-id",
        sessionId,
        "--message",
        message,
        "--timeout",
        "300",
        "--json",
      ],
      360000,
    ),
  );
  if (value.status === "error" || value.result?.status === "error")
    throw failure(label, value, { kind: "agent-response-error" });
  const payloads = value.result?.payloads ?? value.payloads;
  assert.ok(Array.isArray(payloads), `${label}: assistant reply payloads`);
  if (payloads.some((payload) => payload.isError === true))
    throw failure(label, value, { kind: "agent-error-payload" });
  const text = payloads.map((payload) => payload.text ?? "").join("\n");
  assert.ok(text.trim(), `${label}: nonempty assistant reply`);
  return text;
}
async function start(label) {
  gatewayLog = path.join(scratch, `${path.basename(root)}-${label}-gateway.log`);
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
      throw failure(`${label} gateway exited`, await fs.readFile(gatewayLog, "utf8"), {
        exitCode: gateway.exitCode,
      });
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
  throw failure(
    `${label} readiness`,
    { last, log: await fs.readFile(gatewayLog, "utf8") },
    { deadlineExceeded: true },
  );
}
async function stop() {
  if (!gateway) return;
  const child = gateway;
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
      const killDeadline = Date.now() + 10000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < killDeadline)
        await delay(100);
      assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        "owned Gateway termination confirmed",
      );
    }
  }
  gateway = undefined;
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
    schema: row.schema,
    parsed: true,
    modelMatchesRequested: [liveModel, `${liveProvider}/${liveModel}`].includes(
      row.acpx.current_model_id,
    ),
    modePresent: typeof row.acpx.current_mode_id === "string",
    messages: row.messages.length,
  };
}
function historyContent(history) {
  assert.ok(Array.isArray(history.messages), "Gateway history messages");
  return history.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map(({ role, content }) => ({ role, content }));
}
function sameConversation(before, after, continued) {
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
  assert.ok(after.messages.length >= before.messages.length, "old history is not truncated");
  if (continued)
    assert.ok(
      after.messages.length > before.messages.length,
      "successful continuation grows history",
    );
  assert.deepEqual(
    after.messages.slice(0, before.messages.length),
    before.messages,
    "all old ACP messages remain unchanged",
  );
}
function launcherSummary(row) {
  const text = JSON.stringify([row.agent_command, row.agent_argv]);
  return {
    packageSpecs: [...new Set(text.match(/pi-acp@\^?\d+\.\d+\.\d+/g) ?? [])],
    openclawNpmPrefixPresent: text.includes("--prefix"),
    configuredCommandWrapper: text.includes("--openclaw-run-configured"),
    commandIdentitySha256: digest(text),
  };
}
async function cachedAdapters() {
  const cache = path.join(env.npm_config_cache, "_npx");
  const found = [];
  if (!existsSync(cache)) return found;
  for (const name of await fs.readdir(cache)) {
    const packageFile = path.join(cache, name, "node_modules", "pi-acp", "package.json");
    if (!existsSync(packageFile)) continue;
    const pkg = JSON.parse(await fs.readFile(packageFile, "utf8"));
    if (pkg.name !== "pi-acp" || !/^\d+\.\d+\.\d+$/.test(pkg.version)) continue;
    const lockFile = path.join(cache, name, "package-lock.json");
    const lock = existsSync(lockFile) ? JSON.parse(await fs.readFile(lockFile, "utf8")) : null;
    const integrity = lock?.packages?.["node_modules/pi-acp"]?.integrity;
    found.push({
      package: "pi-acp",
      version: pkg.version,
      integrity: /^sha512-[A-Za-z0-9+/]+=*$/.test(integrity ?? "") ? integrity : null,
    });
  }
  return found.sort((a, b) => a.version.localeCompare(b.version));
}
function nativeSessionSummary(bytes) {
  const entries = bytes
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const header = entries[0];
  assert.equal(header?.type, "session", "native Pi session header parses");
  assert.ok(typeof header.id === "string", "native Pi session identity parses");
  return {
    parsed: true,
    sessionIdSha256: digest(header.id),
    entries: entries.length,
    messageEntries: entries.filter((entry) => entry.type === "message").length,
    bytes: bytes.length,
  };
}
async function observeTurn({
  sessionId,
  message,
  label,
  expectedReply,
  contract,
  correlationIds = [],
}) {
  const startOffset = (await fs.stat(gatewayLog)).size;
  let result;
  try {
    const reply = agent(sessionId, message, label);
    result = { status: "succeeded", replyMatches: reply.includes(expectedReply) };
  } catch (error) {
    result = { status: "failed", error: errorSummary(error) };
  }
  const log = (await fs.readFile(gatewayLog)).subarray(startOffset).toString("utf8");
  const correlated = log
    .split("\n")
    .filter((line) =>
      [sessionId, ...correlationIds].some(
        (id) => typeof id === "string" && id.length > 0 && line.includes(id),
      ),
    )
    .join("\n");
  result.contractAttempted = contract;
  result.diagnostics = signals(log);
  result.diagnostics.scope = "attempt-log-window; not a wire protocol capture";
  result.correlatedDiagnostics = signals(correlated);
  const expectedFailure =
    result.status === "failed" &&
    !result.error.refusalOrAuthFailure &&
    (result.error.unknownThinkingRpc || result.correlatedDiagnostics.unknownThinkingRpc);
  result.classification =
    result.status === "succeeded"
      ? result.replyMatches
        ? "working"
        : "different-failure"
      : expectedFailure
        ? "expected-unknown-command"
        : "different-failure";
  result.expectedFailureEvidence = !expectedFailure
    ? null
    : result.error.unknownThinkingRpc
      ? "direct-error"
      : "session-correlated-log";
  return result;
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
  const defaultArgv = JSON.parse(
    command("default Pi registry identity", process.execPath, [
      "--input-type=module",
      "-e",
      'import { pathToFileURL } from "node:url"; const runtime = await import(pathToFileURL(process.argv[1])); process.stdout.write(JSON.stringify(runtime.createAgentRegistry().resolve("pi")));',
      req.resolve("acpx/runtime"),
    ]),
  );
  const expectedAdapter = expected === "0.26.0" ? "0.0.33" : "0.0.36";
  assert.deepEqual(
    defaultArgv,
    ["npx", `--package=pi-acp@^${expectedAdapter}`, "--", "pi-acp"],
    "unmodified built-in Pi launcher",
  );
  return {
    defaultArgv,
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
        ...(process.env.HTTPS_PROXY ? { proxy: { proxyUrl: process.env.HTTPS_PROXY } } : {}),
        gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
        agents: { defaults: { workspace }, entries: { upgrade: { workspace } } },
      },
      null,
      2,
    ),
  );
  phase("install-published-native-pi-0.80.10");
  const piResponse = await fetch(
    "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-0.80.10.tgz",
    { signal: AbortSignal.timeout(60000) },
  );
  assert.equal(piResponse.status, 200);
  const piBytes = Buffer.from(await piResponse.arrayBuffer());
  assert.equal(
    "sha512-" + createHash("sha512").update(piBytes).digest("base64"),
    "sha512-aL4apbupCHiVLSXASXvRzH4Q2vmtfrDa+0s909CJuVu/GgGylbDzr7oyF1mPmip5E+VxYYxKWmph4hV04wUcQg==",
  );
  const piArchive = path.join(root, "pi-0.80.10.tgz");
  await fs.writeFile(piArchive, piBytes);
  command(
    "native Pi install",
    "npm",
    ["install", "--global", "--prefix", piPrefix, "--no-audit", "--no-fund", piArchive],
    600000,
  );
  const piPath = command("native Pi PATH identity", "/bin/sh", ["-c", "command -v pi"]);
  assert.equal(piPath, path.join(piPrefix, "bin", "pi"), "default PATH selects isolated native Pi");
  const nativeExecutableBefore = await fs.readFile(await fs.realpath(piPath));
  report.nativePi = {
    package: "@earendil-works/pi-coding-agent",
    version: command("native Pi version", "pi", ["--version"]),
    tarballSha256: createHash("sha256").update(piBytes).digest("hex"),
    tarballIntegrity: "sha512-" + createHash("sha512").update(piBytes).digest("base64"),
    integrityVerified: true,
    entrypointSha256: createHash("sha256").update(nativeExecutableBefore).digest("hex"),
    defaultPathVerified: true,
  };
  assert.equal(report.nativePi.version, "0.80.10");
  await fs.mkdir(path.join(nativeHome, ".pi", "agent"), { recursive: true });
  await fs.writeFile(
    path.join(nativeHome, ".pi", "agent", "settings.json"),
    JSON.stringify({ defaultProvider: liveProvider, defaultModel: liveModel, quietStartup: true }),
  );
  phase("install-actual-npm-release");
  const released = await fetch("https://registry.npmjs.org/openclaw/-/openclaw-2026.12.15.tgz", {
    signal: AbortSignal.timeout(60000),
  });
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
      acp: { agent: "pi", backend: "acpx", mode: "persistent", cwd: workspace },
    },
    model: { primary: `${liveProvider}/${liveModel}` },
  };
  cfg.acp = {
    enabled: true,
    backend: "acpx",
    defaultAgent: "pi",
    allowedAgents: ["pi"],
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
          probeAgent: "pi",
          permissionMode: "approve-all",
          nonInteractivePermissions: "deny",
        },
      },
    },
  };
  assert.equal(
    Object.keys(cfg.plugins.entries.acpx.config.agents ?? {}).length,
    0,
    "no ACP launcher overrides",
  );
  await fs.writeFile(configPath, JSON.stringify(cfg, null, 2));
  await start("release");
  const sessionId = randomUUID();
  const marker = `cedar canoe ${["amber", "violet", "silver", "quiet"][randomBytes(1)[0] % 4]} ${randomBytes(3).toString("hex")}`;
  diagnosticSecrets.add(marker);
  const first = agent(
    sessionId,
    `Remember this harmless phrase for our later conversation: ${marker}. Reply with only that phrase. Do not use tools.`,
    "release initial turn",
  );
  assert.ok(JSON.stringify(first).includes(marker), "release produced first reply");
  const resolved = rpc("sessions.resolve", { sessionId, agentId: "upgrade" });
  const key = resolved.key;
  assert.ok(key, "released Gateway resolves its created session");
  report.baseline.createdBy = "released Gateway-backed agent --session-id";
  const recall = agent(
    sessionId,
    "Repeat the harmless phrase I asked you to remember, with no other text. Do not use tools or read files.",
    "release recall",
  );
  assert.ok(JSON.stringify(recall).includes(marker), "release conversation works before upgrade");
  report.baseline.actualProviderReplies = 2;
  report.baseline.uncuedRecall = true;
  const beforeDescription = rpc("sessions.describe", { key }).session;
  assert.equal(beforeDescription.sessionId, sessionId, "released named session identity");
  const beforeHistory = rpc("chat.history", { sessionKey: key, limit: 100 });
  assert.ok(JSON.stringify(beforeHistory).includes(marker));
  await stop();
  const before = await record(marker);
  report.baseline.record = { ...observe(before), savedLauncher: launcherSummary(before) };
  assert.equal(
    report.baseline.record.modelMatchesRequested,
    true,
    "baseline uses the explicitly selected provider model",
  );
  report.baseline.adapterPackages = await cachedAdapters();
  assert.match(JSON.stringify([before.agent_command, before.agent_argv]), /pi-acp@\^0\.0\.33/);
  const nativeMap = JSON.parse(
    await fs.readFile(path.join(nativeHome, ".pi", "pi-acp", "session-map.json"), "utf8"),
  );
  const nativeRecord = nativeMap.sessions[before.acp_session_id];
  assert.ok(nativeRecord?.sessionFile, "adapter persisted the original Pi session file");
  const nativeBefore = await fs.readFile(nativeRecord.sessionFile);
  report.baseline.nativeSessionSha256 = createHash("sha256").update(nativeBefore).digest("hex");
  report.baseline.nativeSession = nativeSessionSummary(nativeBefore);
  assert.ok(
    nativeBefore.includes(Buffer.from(marker)),
    "native Pi file contains actual conversation",
  );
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
  await fs.cp(path.join(nativeHome, ".pi"), path.join(root, "native-pi-backup"), {
    recursive: true,
  });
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
  report.nativePi.afterVersion = command("unchanged native Pi version", "pi", ["--version"]);
  assert.equal(report.nativePi.afterVersion, "0.80.10");
  assert.equal(command("unchanged native Pi PATH", "/bin/sh", ["-c", "command -v pi"]), piPath);
  assert.deepEqual(
    await fs.readFile(await fs.realpath(piPath)),
    nativeExecutableBefore,
    "native Pi executable bytes unchanged",
  );
  report.nativePi.entrypointUnchanged = true;
  const installedRecord = await record(marker);
  assert.deepEqual(
    installedRecord,
    before,
    "package replacement preserves the whole released ACP record",
  );
  report.candidate.originalRecord = {
    parsed: true,
    schema: installedRecord.schema,
    entireRecordUnchangedAfterInstall: true,
  };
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
  assert.equal(
    loadedRecord.acpx.current_mode_id ?? null,
    before.acpx.current_mode_id ?? null,
    "released mode metadata loads unchanged",
  );
  report.candidate.originalRecord.historyLoadedUnchanged = true;
  report.candidate.originalRecord.gatewayHistoryLoadedUnchanged = true;
  report.followup = await observeTurn({
    sessionId,
    message:
      "Repeat the harmless phrase I asked you to remember before the restart, with no other text. Do not use tools or read files.",
    label: "candidate continuation",
    expectedReply: marker,
    contract: "session/load",
    correlationIds: [before.acp_session_id, before.acpx_record_id],
  });
  report.followup.replyRecallsMarker = report.followup.replyMatches ?? false;
  phase("candidate-original-conversation-followup-observed");
  const stopAfterRefusal =
    report.followup.error?.refusalOrAuthFailure ||
    (report.followup.status === "failed" &&
      report.followup.correlatedDiagnostics.refusalOrAuthFailure);
  report.fresh = stopAfterRefusal
    ? {
        status: "not-attempted",
        classification: "different-failure",
        reason: "No further provider attempts after a refusal or authentication failure.",
      }
    : await observeTurn({
        sessionId: randomUUID(),
        message: "Reply with exactly PI_FRESH_OK. Do not use tools.",
        label: "candidate fresh session",
        expectedReply: "PI_FRESH_OK",
        contract: "session/new",
      });
  const finalDescription = rpc("sessions.describe", { key }).session;
  assert.equal(
    finalDescription.sessionId,
    beforeDescription.sessionId,
    "original Gateway session identity retained after attempts",
  );
  const finalHistory = historyContent(rpc("chat.history", { sessionKey: key, limit: 100 }));
  assert.deepEqual(
    finalHistory.slice(0, retainedHistory.length),
    retainedHistory,
    "all old Gateway history retained after attempts",
  );
  if (report.followup.status === "succeeded")
    assert.ok(
      finalHistory.length > retainedHistory.length,
      "successful continuation grows Gateway history",
    );
  report.candidate.gatewayHistory = {
    oldMessages: retainedHistory.length,
    finalMessages: finalHistory.length,
    originalPrefixPreserved: true,
    change: finalHistory.length === retainedHistory.length ? "unchanged" : "appended",
  };
  await stop();
  const after = await record(marker);
  sameConversation(before, after, report.followup.status === "succeeded");
  report.candidate.record = {
    ...observe(after),
    savedLauncher: launcherSummary(after),
    originalHistoryPrefixPreserved: true,
    historyChange: after.messages.length === before.messages.length ? "unchanged" : "appended",
    originalRecordIdentityPreserved: true,
    originalAcpSessionIdentityPreserved: true,
    originalModelAndModePreserved: true,
  };
  const nativeAfter = await fs.readFile(nativeRecord.sessionFile);
  const prefixPreserved =
    nativeAfter.length >= nativeBefore.length &&
    nativeAfter.subarray(0, nativeBefore.length).equals(nativeBefore);
  report.candidate.nativeSession = {
    ...nativeSessionSummary(nativeAfter),
    originalPrefixPreserved: prefixPreserved,
    change: !prefixPreserved
      ? "changed-or-truncated"
      : nativeAfter.length === nativeBefore.length
        ? "unchanged"
        : "appended",
    appendedBytes: prefixPreserved ? nativeAfter.length - nativeBefore.length : null,
    sha256: createHash("sha256").update(nativeAfter).digest("hex"),
  };
  assert.equal(
    prefixPreserved,
    true,
    "original native Pi bytes remain an exact prefix on both failed and successful loads",
  );
  assert.equal(
    report.candidate.nativeSession.sessionIdSha256,
    report.baseline.nativeSession.sessionIdSha256,
    "original native session identity retained",
  );
  report.nativeDataUnchanged = report.candidate.nativeSession.change === "unchanged";
  report.nativeDataPrefixPreserved = true;
  report.candidate.adapterPackages = await cachedAdapters();
  report.candidate.resume = {
    classification: report.followup.classification,
    observedErrorClasses: [
      ...new Set([
        ...(report.followup.error?.classes ?? []),
        ...report.followup.correlatedDiagnostics.classes,
      ]),
    ],
    expectedFailureEvidence: report.followup.expectedFailureEvidence,
  };
  report.sameInstall = true;
  report.sameState = true;
  report.originalOpenClawSessionIdPreserved = true;
  report.realAdapter = "pi";
  report.status =
    report.followup.classification === "expected-unknown-command"
      ? "reproduced"
      : report.followup.classification === "working" && report.fresh.classification === "working"
        ? "not-reproduced"
        : "different-failure";
  report.fullyWorking = report.status === "not-reproduced";
  report.completeObservation =
    report.fresh.classification !== "different-failure" &&
    report.followup.classification !== "different-failure";
  report.modelProof =
    "Real baseline provider replies and uncued recall; candidate continuation and fresh-session outcomes are independent.";
  report.exitSemantics =
    "Zero means a complete observation (reproduced or fully working), not that the product passed compatibility.";
  if (!report.completeObservation || report.status === "different-failure") process.exitCode = 1;
  phase("pi-compatibility-observed");
} catch (error) {
  report.status = "different-failure";
  report.completeObservation = false;
  report.error = errorSummary(error);
  console.error(JSON.stringify(report.error));
  process.exitCode = 1;
} finally {
  report.cleanup = { gatewayStopped: false, taskStateRemoved: false, rawLogsExported: false };
  try {
    await stop();
    report.cleanup.gatewayStopped = true;
    if (gatewayLog && existsSync(gatewayLog)) {
      const log = await fs.readFile(gatewayLog);
      report.gatewayLog = {
        bytes: log.length,
        sha256: createHash("sha256").update(log).digest("hex"),
      };
    }
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(nativeHome, { recursive: true, force: true });
    assert.equal(
      existsSync(root) || existsSync(nativeHome),
      false,
      "task-owned product and native state removed",
    );
    report.cleanup.taskStateRemoved = true;
  } catch (error) {
    report.cleanup.error = errorSummary(error);
    report.status = "different-failure";
    report.completeObservation = false;
    process.exitCode = 1;
  }
  await fs.writeFile(
    path.join(output, "upgrade-result.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await fs.writeFile(
    path.join(output, "cleanup.txt"),
    report.cleanup.gatewayStopped && report.cleanup.taskStateRemoved
      ? "Task-owned Gateway stopped and installation/state/backups removed. Raw logs remain private and are not exported. Workflow finalizer owns remaining job-private authentication cleanup.\n"
      : "Task-owned cleanup incomplete; inspect structured cleanup status. Workflow finalizer still owns job-private authentication cleanup.\n",
  );
}
