import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseJsonOutputValues } from "./lib/json-output.mjs";

const [baseline, archive, runtimeNetwork] = process.argv.slice(2);
const network = runtimeNetwork ?? "slirp4netns:allow_host_loopback=true";
assert.ok(
  runtimeNetwork === undefined ||
    [
      "slirp4netns:allow_host_loopback=true",
      "pasta:--map-host-loopback=10.0.2.2",
      "pasta:-T,auto",
      "pasta:--map-gw",
    ].includes(runtimeNetwork),
  "unsupported existing-runtime probe network",
);
assert.match(baseline ?? "", /^2026\.\d+\.\d+$/);
const target = path.resolve(archive);
const expected = JSON.parse(
  execFileSync("tar", ["-xOf", target, "package/dist/build-info.json"], { encoding: "utf8" }),
);
const root = mkdtempSync(path.join(tmpdir(), "openclaw-podman-upgrade-"));
const prefix = path.join(root, "npm");
const state = path.join(root, "state");
let packageRoot = path.join(prefix, "lib/node_modules/openclaw");
let cli = path.join(packageRoot, "openclaw.mjs");
const token = randomUUID();
const env = {
  ...process.env,
  ...(runtimeNetwork ? {} : { HOME: root }),
  OPENCLAW_HOME: root,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENCLAW_SKIP_PROVIDERS: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
  OPENCLAW_SKIP_CRON: "1",
  npm_config_prefix: prefix,
  NPM_CONFIG_PREFIX: prefix,
  PATH: path.join(prefix, "bin") + path.delimiter + process.env.PATH,
};
const updateEnv = { ...env, OPENCLAW_UPDATE_PACKAGE_SPEC: "file:" + target };
const run = (bin, args) =>
  execFileSync(bin, args, {
    env: bin === cli && args[0] === "update" ? updateEnv : env,
    cwd: bin === cli ? packageRoot : root,
    stdio: "inherit",
  });
const output = (args) =>
  execFileSync(cli, args, { env, cwd: packageRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const json = (text) => {
  const values = parseJsonOutputValues(text);
  assert.ok(values.length, "missing JSON output");
  return values.at(-1);
};
const installedBuild = () =>
  JSON.parse(readFileSync(path.join(packageRoot, "dist/build-info.json"), "utf8"));
const get = (key) => json(output(["config", "get", key, "--json"]));
let port;
let gateway;
let listener;
let previousRuntime;
const sessionKey = "agent:main:network-upgrade-" + randomUUID();
const newSessionKey = sessionKey + "-new";
const runtimeKeys = new Set();

async function reservePort() {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const value = reservation.address().port;
  await new Promise((resolve, reject) => {
    reservation.close((error) => {
      if (error) {
        reject(new Error("Failed to release the test port", { cause: error }));
      } else {
        resolve();
      }
    });
  });
  return value;
}

async function startGateway(entrypoint, label) {
  port ??= await reservePort();
  const logPath = path.join(root, label + "-gateway.log");
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      "gateway",
      "run",
      "--port",
      String(port),
      "--bind",
      "loopback",
      "--token",
      token,
      "--allow-unconfigured",
    ],
    {
      env,
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  gateway = child;
  await new Promise((resolve, reject) => {
    let tail = "";
    const timer = setTimeout(
      () => reject(new Error(label + " Gateway readiness deadline: " + tail)),
      180_000,
    );
    const onData = (chunk) => {
      const text = chunk.toString().replaceAll(token, "[task-token]");
      appendFileSync(logPath, text, { mode: 0o600 });
      tail = (tail + text).slice(-12_000);
      if (/\[gateway\] ready(?:\s|$)/u.test(tail)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(label + " Gateway failed to start", { cause: error }));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(label + " Gateway exited " + code + "/" + signal + ": " + tail));
    });
  });
}

async function stopGateway() {
  if (!gateway) {
    return;
  }
  const child = gateway;
  gateway = undefined;
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const closed = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.kill("SIGTERM");
  await closed;
  clearTimeout(timer);
}

const rpc = (method, params) =>
  json(
    output([
      "gateway",
      "call",
      method,
      "--params",
      JSON.stringify(params),
      "--port",
      String(port),
      "--token",
      token,
      "--expect-url",
      "ws://127.0.0.1:" + port,
      "--json",
    ]),
  );
const options = (key) => rpc("projects.moveSessionOptions", { sessionKey: key });
const createSession = (key) =>
  rpc("sessions.create", { key, label: "Podman network upgrade proof" });
const list = () => json(output(["sandbox", "list", "--json"])).containers;
const inspect = (name) => {
  const [value] = JSON.parse(execFileSync("podman", ["inspect", name], { env, encoding: "utf8" }));
  const configHash = value.Config?.Labels?.["openclaw.configHash"];
  assert.match(value.Id, /^[a-f0-9]{64}$/u);
  assert.ok(typeof configHash === "string" && configHash.length > 0, "missing runtime config hash");
  return { id: value.Id, configHash };
};
const asyncExecFile = promisify(execFile);
let listenerPort;
const marker = "owned-" + randomUUID();
async function probe(id, expectedReachable) {
  const python =
    "import json,socket,urllib.request\nport=" +
    listenerPort +
    "\nmarker=" +
    JSON.stringify(marker) +
    "\ngateway=next((socket.inet_ntoa(bytes.fromhex(r.split()[2])[::-1]) for r in open('/proc/net/route').read().splitlines()[1:] if r.split()[1]=='00000000'),None)\n" +
    "result={'gateway':gateway,'reached':[]}\nopener=urllib.request.build_opener(urllib.request.ProxyHandler({}))\n" +
    "for host in dict.fromkeys([gateway,'10.0.2.2','127.0.0.1']):\n if not host: continue\n try:\n  value=opener.open('http://'+host+':'+str(port)+'/'+marker,timeout=2).read().decode()\n  if value==marker: result['reached'].append(host)\n except Exception: pass\nprint(json.dumps(result))";
  const result = JSON.parse(
    (await asyncExecFile("podman", ["exec", id, "python3", "-c", python], { env })).stdout,
  );
  assert.equal(result.reached.length > 0, expectedReachable, JSON.stringify(result));
  if (expectedReachable && network === "pasta:--map-gw") {
    assert.ok(
      result.gateway && result.reached.includes(result.gateway),
      "actual gateway did not reach owned listener",
    );
  }
  return result;
}

try {
  mkdirSync(state, { mode: 0o700 });
  const npmMajor = Number(execFileSync("npm", ["--version"], { encoding: "utf8" }).split(".")[0]);
  run("npm", [
    "install",
    "--global",
    "--no-audit",
    "--no-fund",
    ...(npmMajor >= 12 ? ["--allow-scripts=openclaw"] : []),
    "openclaw@" + baseline,
  ]);
  const baselineBuild = installedBuild();
  assert.notDeepEqual(baselineBuild, expected, "baseline already has the candidate build");
  run(cli, ["config", "set", "gateway.mode", "local"]);
  run(cli, ["config", "set", "agents.defaults.sandbox.mode", "all"]);
  run(cli, ["config", "set", "agents.defaults.sandbox.backend", "podman"]);
  run(cli, ["config", "set", "agents.defaults.sandbox.docker.network", network]);
  if (runtimeNetwork) {
    run(cli, ["config", "set", "agents.defaults.sandbox.scope", "session"]);
  }
  run(cli, ["config", "validate"]);
  const savedSandbox = get("agents.defaults.sandbox");
  assert.equal(savedSandbox.mode, "all");
  assert.equal(savedSandbox.docker.network, network);
  assert.equal(savedSandbox.dangerous_network_mode, undefined);
  if (runtimeNetwork) {
    listener = createHttpServer((req, res) => {
      res.writeHead(req.url === "/" + marker ? 200 : 404);
      res.end(req.url === "/" + marker ? marker : "");
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    listenerPort = listener.address().port;
    await startGateway(cli, "baseline");
    createSession(sessionKey);
    assert.equal(options(sessionKey).available, true);
    const containers = list();
    assert.equal(containers.length, 1);
    const entry = containers[0];
    assert.equal(entry.backendId, "podman");
    runtimeKeys.add(entry.sessionKey);
    previousRuntime = { ...entry, ...inspect(entry.containerName) };
    console.log(
      JSON.stringify({
        event: "baseline-runtime",
        build: baselineBuild,
        runtime: previousRuntime,
        probe: await probe(previousRuntime.id, true),
      }),
    );
    await stopGateway();
  }
  const updatedOutput = execFileSync(
    cli,
    ["update", "--channel", "stable", "--tag", "file:" + target, "--yes", "--no-restart", "--json"],
    { env: updateEnv, cwd: packageRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  process.stdout.write(updatedOutput);
  const prepared = parseJsonOutputValues(updatedOutput).findLast((value) => value?.runId);
  if (prepared?.status === "running" && prepared.phase === "activating") {
    await startGateway(path.join(state, "git-install/openclaw-launcher.mjs"), "activation");
    packageRoot = path.join(state, "git-install/openclaw");
    cli = path.join(packageRoot, "openclaw.mjs");
    const serving = json(
      output(["gateway", "probe", "--url", "ws://127.0.0.1:" + port, "--token", token, "--json"]),
    ).targets.find((entry) => entry.url === "ws://127.0.0.1:" + port);
    assert.equal(serving?.connect.ok, true);
    assert.equal(serving.server.buildId, expected.buildId);
    assert.ok(rpc("status", {}));
    const status = json(output(["update", "status", "--json"]));
    assert.equal(status.lastRun?.runId, prepared.runId);
    assert.equal(status.lastRun?.status, "succeeded");
  }
  assert.deepEqual(installedBuild(), expected);
  assert.deepEqual(get("agents.defaults.sandbox"), savedSandbox);
  run(cli, ["config", "validate"]);
  run(cli, ["config", "set", "gateway.mode", "local"]);
  const beforeConsent = json(output(["security", "audit", "--json"]));
  assert.ok(
    beforeConsent.findings.some((finding) => finding.checkId === "sandbox.dangerous_network_mode"),
  );
  if (runtimeNetwork) {
    if (!gateway) {
      await startGateway(cli, "candidate");
    }
    assert.equal(options(sessionKey).available, true);
    assert.deepEqual(inspect(previousRuntime.containerName), {
      id: previousRuntime.id,
      configHash: previousRuntime.configHash,
    });
    console.log(
      JSON.stringify({
        event: "existing-runtime-preserved",
        runtime: previousRuntime,
        probe: await probe(previousRuntime.id, true),
      }),
    );
    createSession(newSessionKey);
    assert.throws(
      () => options(newSessionKey),
      (error) =>
        error.status === 1 && String(error.stdout).includes("sandbox.dangerous_network_mode=true"),
    );
    assert.equal(list().length, 1);
  }
  run(cli, [
    "config",
    "set",
    "agents.defaults.sandbox.dangerous_network_mode",
    "true",
    "--strict-json",
  ]);
  assert.equal(get("agents.defaults.sandbox.dangerous_network_mode"), true);
  assert.equal(get("agents.defaults.sandbox.docker.network"), network);
  const audit = json(output(["security", "audit", "--json"]));
  assert.ok(audit.findings.some((finding) => finding.checkId === "sandbox.dangerous_network_mode"));
  if (runtimeNetwork) {
    await stopGateway();
    await startGateway(cli, "consent");
    assert.equal(options(newSessionKey).available, true);
    const created = list().find((entry) => entry.containerName !== previousRuntime.containerName);
    assert.ok(created, "new session did not create a distinct runtime");
    runtimeKeys.add(created.sessionKey);
    const createdRuntime = inspect(created.containerName);
    assert.notEqual(createdRuntime.id, previousRuntime.id);
    await probe(createdRuntime.id, true);
    run(cli, [
      "config",
      "set",
      "agents.defaults.sandbox.dangerous_network_mode",
      "false",
      "--strict-json",
    ]);
    run(cli, ["config", "set", "agents.defaults.sandbox.docker.network", "none"]);
    await stopGateway();
    await startGateway(cli, "safe-config");
    assert.equal(options(sessionKey).available, true);
    assert.equal(inspect(previousRuntime.containerName).id, previousRuntime.id);
    await probe(previousRuntime.id, true);
    await stopGateway();
    run(cli, ["sandbox", "recreate", "--session", previousRuntime.sessionKey, "--force"]);
    assert.deepEqual(inspect(created.containerName), createdRuntime);
    await startGateway(cli, "recreated");
    assert.equal(options(sessionKey).available, true);
    const safeRuntime = inspect(previousRuntime.containerName);
    assert.notEqual(safeRuntime.id, previousRuntime.id);
    await probe(safeRuntime.id, false);
    console.log(
      JSON.stringify({ event: "new-runtime-and-safe-recreation", createdRuntime, safeRuntime }),
    );
  }
  run(cli, ["config", "validate"]);
  console.log(
    JSON.stringify({
      baseline,
      commit: expected.commit,
      network,
      existingRuntime: previousRuntime?.id,
      result: "passed",
    }),
  );
} finally {
  let cleanupComplete = false;
  try {
    await stopGateway();
    if (runtimeNetwork) {
      for (const entry of list()) {
        runtimeKeys.add(entry.sessionKey);
      }
    }
    for (const key of runtimeKeys) {
      run(cli, ["sandbox", "recreate", "--session", key, "--force"]);
    }
    cleanupComplete = true;
  } finally {
    if (listener) {
      await new Promise((resolve, reject) => {
        listener.close((error) => {
          if (error) {
            reject(new Error("Failed to close the owned test listener", { cause: error }));
          } else {
            resolve();
          }
        });
      });
    }
    if (cleanupComplete) {
      rmSync(root, { recursive: true, force: true });
    } else {
      console.error("Podman upgrade test state retained at " + root);
    }
  }
}
