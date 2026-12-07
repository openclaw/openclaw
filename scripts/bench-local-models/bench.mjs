import { spawn, spawnSync } from "node:child_process";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.cwd(),
  out = path.join(root, "results");
const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
let workspace;
if (fs.existsSync(path.join(out, "results.json"))) {
  throw new Error("Existing measurement receipt: reconcile before starting another matrix");
}
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(path.join(out, "requests"), { recursive: true });
const save = (name, value) =>
  fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const delay = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const model = "muse-glimmer-30b-q4_k_m",
  ref = "llama-cpp/" + model;
const builds = JSON.parse(fs.readFileSync(path.join(root, "prepared-builds.json"), "utf8"));
let token;
let currentBuild,
  cli,
  cliArgs,
  providerPort,
  nativeCommand,
  nativeExecutable,
  nativeLog,
  nativeLogPipe,
  nativeLogHold,
  nativeLogReader,
  blockCleanup,
  cleanupPromise,
  interrupted = false;
function useBuild(mode, rep) {
  if (interrupted) {
    throw new Error("Benchmark interrupted");
  }
  blockCleanup = undefined;
  token = randomBytes(24).toString("hex");
  currentBuild = { ...builds[mode], label: mode };
  if (
    !currentBuild?.root ||
    !currentBuild.command ||
    !currentBuild.configPath ||
    !currentBuild.stateDir
  ) {
    throw new Error("Missing verified build preparation for " + mode);
  }
  cli = currentBuild.command;
  cliArgs = currentBuild.args || [];
  workspace = currentBuild.workspace;
  if (!workspace || !path.resolve(workspace).startsWith(root + path.sep)) {
    throw new Error("Missing task-owned workspace");
  }
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    path.join(workspace, "AGENTS.md"),
    "Use workspace files for file-based tasks. Keep task work under case/. Do not change tests or validation scripts. Verify requested work before reporting completion." +
      String.fromCharCode(10),
  );
  process.env.HOME = currentBuild.home;
  delete process.env.CI;
  process.env.OPENCLAW_STATE_DIR = currentBuild.stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(currentBuild.stateDir, "benchmark-active.json");
  process.env.OPENCLAW_NO_RESPAWN = "1";
  const prepared = JSON.parse(fs.readFileSync(currentBuild.configPath, "utf8"));
  const provider = prepared.models.providers["llama-cpp"];
  const address = new URL(provider.baseUrl);
  providerPort = Number(address.port);
  if (
    !provider.localService ||
    provider.localService.args?.[provider.localService.args.indexOf("--port") + 1] !==
      String(providerPort)
  ) {
    throw new Error("Managed service/port mismatch");
  }
  nativeCommand = provider.localService.command;
  nativeExecutable = fs.realpathSync(nativeCommand);
  if (!nativeExecutable.startsWith(root + path.sep)) {
    throw new Error("Native executable is outside the measurement root");
  }
  nativeLog = path.join(out, "native-" + rep + "-" + mode + ".log");
  nativeLogPipe = nativeLog + ".pipe";
  const made = spawnSync("mkfifo", [nativeLogPipe], { encoding: "utf8" });
  if (made.status !== 0) {
    throw new Error("Native log pipe: " + made.stderr);
  }
  nativeLogHold = fs.openSync(nativeLogPipe, fs.constants.O_RDWR);
  nativeLogReader = launch("cat", [nativeLogPipe], path.basename(nativeLog));
  provider.localService.env = { ...provider.localService.env, LLAMA_ARG_LOG_FILE: nativeLogPipe };
  address.hostname = "127.0.0.2";
  const config = {
    ...prepared,
    gateway: { mode: "local", bind: "loopback", port: 18792, auth: { mode: "token", token } },
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        timeoutSeconds: 900,
        model: { primary: ref },
        models: {
          [ref]: {
            agentRuntime: { id: "openclaw" },
            params: { extra_body: { max_tokens: -1, max_completion_tokens: -1 } },
          },
        },
        modelPolicy: { allow: [ref] },
      },
      entries: { bench: { model: { primary: ref } } },
    },
    models: {
      ...prepared.models,
      providers: { "llama-cpp": { ...provider, baseUrl: address.href } },
    },
    tools: {
      profile: "coding",
      allow: ["read", "write", "edit", "exec", "process"],
      fs: { workspaceOnly: true },
      exec: { mode: "full" },
    },
    discovery: { mdns: { mode: "off" } },
  };
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config, null, 2), {
    mode: 0o600,
  });
  save("config-" + mode + "-redacted.json", {
    ...config,
    gateway: { ...config.gateway, auth: { mode: "token", token: "REDACTED" } },
  });
}
const results = { started: new Date().toISOString(), plannedTurns: 120, turns: [], loads: [] };
const persist = () => save("results.json", results);
let active = null,
  requests = 0,
  gateway = null,
  client = null,
  proxy = null,
  gpuMonitor = null;
const owned = new Set();
function launch(exe, args, file) {
  if (interrupted) {
    throw new Error("Benchmark interrupted");
  }
  const fd = fs.openSync(path.join(out, file), "a");
  const p = spawn(exe, args, {
    cwd: root,
    env: process.env,
    stdio: ["ignore", fd, fd],
    detached: true,
  });
  fs.closeSync(fd);
  owned.add(p);
  p.once("exit", () => owned.delete(p));
  return p;
}
async function stop(p) {
  if (!p?.pid) {
    return;
  }
  const liveGroup = () =>
    fs.readdirSync("/proc").some((name) => {
      if (!/^\d+$/.test(name)) {
        return false;
      }
      try {
        const stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return Number(fields[2]) === p.pid && !["Z", "X"].includes(fields[0]);
      } catch {
        return false;
      }
    });
  for (const [signal, timeout] of [
    ["SIGTERM", 15000],
    ["SIGKILL", 5000],
  ]) {
    if (!liveGroup()) {
      return;
    }
    try {
      process.kill(-p.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") {
        throw error;
      }
    }
    const deadline = performance.now() + timeout;
    while (liveGroup() && performance.now() < deadline) {
      await delay(100);
    }
  }
  if (liveGroup()) {
    throw new Error("Owned process group did not stop");
  }
}
function text(m) {
  if (!m || (m.role && m.role !== "assistant")) {
    return "";
  }
  if (typeof m.content === "string") {
    return m.content;
  }
  return Array.isArray(m.content)
    ? m.content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
    : "";
}
function project(previous, p) {
  if (p.message !== undefined) {
    return p.message;
  }
  if (typeof p.deltaText !== "string") {
    return previous;
  }
  if (!p.deltaText && !p.replace) {
    return previous;
  }
  if (!previous && !p.replace) {
    return undefined;
  }
  const m = previous || { role: "assistant" };
  if (typeof m.content === "string") {
    return { ...m, content: p.replace ? p.deltaText : m.content + p.deltaText };
  }
  const c = Array.isArray(m.content) ? [...m.content] : [];
  if (p.replace) {
    return {
      ...m,
      content: [{ type: "text", text: p.deltaText }, ...c.filter((b) => b?.type !== "text")],
    };
  }
  const i = c.findLastIndex((b) => b?.type === "text");
  if (i < 0) {
    c.push({ type: "text", text: p.deltaText });
  } else {
    c[i] = { ...c[i], text: (c[i].text || "") + p.deltaText };
  }
  return { ...m, content: c };
}
function onEvent(e) {
  const a = active;
  if (!a) {
    return;
  }
  const t = performance.now() - a.start;
  fs.appendFileSync(a.eventFile, JSON.stringify({ tMs: t, event: e }) + "\n");
  const p = e.payload;
  if (!p || (p.sessionKey !== a.sessionKey && p.runId !== a.runId)) {
    return;
  }
  if (e.event === "session.message") {
    const s = text(p.message);
    if (a.firstTextMs === null && s.trim() && !["HEARTBEAT_OK", "NO_REPLY"].includes(s.trim())) {
      a.firstTextMs = t;
      a.firstTextSource = "session.message";
    }
  }
  if (e.event === "agent" && p.stream === "tool" && p.data?.phase === "result") {
    a.toolResults.push({ toolCallId: p.data.toolCallId, name: p.data.name, data: p.data, tMs: t });
  }
  if (e.event !== "chat" || p.runId !== a.runId) {
    return;
  }
  if (p.state === "delta") {
    a.projected = project(a.projected, p);
    if (a.projected === undefined) {
      a.errors.push("missing_chat_stream_baseline");
      return;
    }
    const s = text(a.projected);
    if (a.firstTextMs === null && s.trim() && !["HEARTBEAT_OK", "NO_REPLY"].includes(s.trim())) {
      a.firstTextMs = t;
    }
  }
  if (p.state === "final" && !p.yielded) {
    const s = text(p.message) || text(a.projected);
    if (a.firstTextMs === null && s.trim()) {
      a.firstTextMs = t;
    }
    a.finalText = s;
    a.terminal = p;
    a.endMs = t;
    a.finish();
  } else if (p.state === "error" || p.state === "aborted") {
    a.terminal = p;
    a.endMs = t;
    a.errors.push(p.errorMessage || p.state);
    a.finish();
  } else if (p.state === "final" && p.yielded) {
    a.yielded = true;
  }
}
function inspectResponse(rec, d) {
  if (d.usage) {
    rec.usage = d.usage;
  }
  for (const c of d.choices || []) {
    if (c.finish_reason) {
      rec.finishReasons.push(c.finish_reason);
    }
    rec.contentChars += (c.delta?.content || c.message?.content || "").length;
    rec.reasoningChars += (c.delta?.reasoning_content || c.message?.reasoning_content || "").length;
  }
}
async function startProxy() {
  proxy = http.createServer((req, res) => {
    const a = active,
      id = ++requests,
      rec = {
        id,
        turnId: a?.id || null,
        path: req.url,
        startedAt: new Date().toISOString(),
        tStartMs: a ? performance.now() - a.start : null,
        finishReasons: [],
        contentChars: 0,
        reasoningChars: 0,
      };
    if (a && req.method === "POST") {
      a.requests.push(rec);
    }
    const bodyChunks = [];
    req.on("data", (b) => bodyChunks.push(b));
    req.on("end", () => {
      if (req.method !== "POST") {
        return;
      }
      try {
        const b = JSON.parse(Buffer.concat(bodyChunks).toString());
        const parts = (b.messages || []).flatMap((m) =>
          typeof m.content === "string"
            ? [m.content]
            : Array.isArray(m.content)
              ? m.content.filter((x) => x.type === "text").map((x) => x.text || "")
              : [],
        );
        rec.request = {
          model: b.model,
          max_tokens: b.max_tokens,
          max_completion_tokens: b.max_completion_tokens,
          temperature: b.temperature,
          top_p: b.top_p,
          seed: b.seed,
          reasoning_effort: b.reasoning_effort,
          chat_template_kwargs: b.chat_template_kwargs,
          stream: b.stream,
          toolsCount: b.tools?.length,
          messagesHash: sha(JSON.stringify(b.messages)),
          containsTask: parts.some((s) => s.includes(a?.prompt || "__none__")),
        };
        fs.writeFileSync(path.join(out, "requests", id + ".json"), JSON.stringify(b));
      } catch (e) {
        rec.requestParseError = String(e);
      }
    });
    const up = http.request(
      {
        host: "127.0.0.1",
        port: providerPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: "127.0.0.1:" + providerPort },
      },
      (response) => {
        rec.httpStatus = response.statusCode;
        res.writeHead(response.statusCode || 502, response.headers);
        let buffer = "",
          all = "";
        const sse = String(response.headers["content-type"]).includes("event-stream");
        response.on("data", (b) => {
          if (!res.write(b)) {
            response.pause();
          }
          if (!sse) {
            all += b.toString();
            return;
          }
          buffer = (buffer + b.toString()).replaceAll("\r\n", "\n");
          let pos;
          while ((pos = buffer.indexOf("\n\n")) >= 0) {
            const part = buffer.slice(0, pos);
            buffer = buffer.slice(pos + 2);
            for (const line of part.split("\n")) {
              if (!line.startsWith("data:")) {
                continue;
              }
              const v = line.slice(5).trimStart();
              if (v === "[DONE]") {
                continue;
              }
              try {
                inspectResponse(rec, JSON.parse(v));
              } catch {}
            }
          }
        });
        res.on("drain", () => response.resume());
        response.on("end", () => {
          if (!sse) {
            try {
              inspectResponse(rec, JSON.parse(all));
            } catch {
              rec.responseParseError = true;
            }
          }
          rec.tEndMs = a ? performance.now() - a.start : null;
          res.end();
        });
        response.on("error", (e) => {
          rec.error = String(e);
          res.destroy(e);
        });
      },
    );
    up.on("error", (e) => {
      rec.error = String(e);
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end("upstream unavailable");
    });
    req.pipe(up);
    res.on("close", () => {
      if (!res.writableEnded) {
        up.destroy();
      }
    });
  });
  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(providerPort, "127.0.0.2", resolve);
  });
}
async function startGateway() {
  const require = createRequire(path.join(currentBuild.root, "package.json"));
  const { GatewayClient } = await import(
    pathToFileURL(require.resolve("openclaw/plugin-sdk/gateway-runtime")).href
  );
  gateway = launch(
    cli,
    [...cliArgs, "gateway", "run", "--allow-unconfigured", "--port", "18792", "--bind", "loopback"],
    "gateway-" + currentBuild.label + ".log",
  );
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("Gateway connect deadline")), 120000);
    const onExit = (code, signal) => {
      clearTimeout(deadline);
      reject(new Error("Gateway launcher exited before readiness: " + (signal || code)));
    };
    gateway.once("exit", onExit);
    client = new GatewayClient({
      url: "ws://127.0.0.1:18792",
      token,
      clientName: "gateway-client",
      mode: "backend",
      deviceIdentity: null,
      scopes: ["operator.admin"],
      caps: ["tool-events", "session-scoped-events", "session-scoped-stream-deltas"],
      requestTimeoutMs: 60000,
      onEvent,
      onHelloOk: (h) => {
        gateway.removeListener("exit", onExit);
        clearTimeout(deadline);
        save("gateway-identity.json", { protocol: h.protocol, server: h.server });
        resolve();
      },
      onReconnectPaused: (i) => {
        clearTimeout(deadline);
        reject(new Error("Gateway connection paused: " + i.reason));
      },
      onConnectError: (e) => {
        results.lastConnectError = String(e);
      },
      onClose: (c, r) => {
        if (active) {
          active.errors.push("Gateway closed " + c + " " + r);
          active.finish();
        }
      },
    });
    client.start();
  });
}
function fixture(action, kind, rep, dir) {
  const p = spawnSync(
    "python3",
    [path.join(fixtureRoot, "fixtures.py"), action, kind, String(rep), workspace, dir],
    { encoding: "utf8", timeout: 30000, maxBuffer: 2000000 },
  );
  if (p.status !== 0) {
    throw new Error("fixture " + action + ": " + p.stderr);
  }
  return JSON.parse(p.stdout);
}
async function turn(kind, rep, mode, warm = false) {
  const id = randomUUID(),
    dir = path.join(out, "turns", id);
  fs.mkdirSync(dir, { recursive: true });
  const prepared = warm
    ? { prompt: "Reply with ready when you can answer normally.", gold: {} }
    : fixture("prepare", kind, rep, dir);
  const sessionKey = "agent:bench:measure-" + id;
  await client.request("sessions.create", {
    key: sessionKey,
    agentId: "bench",
    label: "muse-" + id,
    displayName: "Muse measurement " + kind,
    model: ref,
    agentRuntime: "openclaw",
    cwd: workspace,
    permissionMode: "full",
  });
  await client.request("sessions.messages.subscribe", {
    key: sessionKey,
    includeLiveToolOutput: true,
  });
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const row = {
    id,
    kind,
    rep,
    mode,
    warm,
    sessionKey,
    runId: randomUUID(),
    start: performance.now(),
    eventFile: path.join(dir, "events.jsonl"),
    prompt: prepared.prompt,
    firstTextMs: null,
    endMs: null,
    finalText: "",
    projected: undefined,
    requests: [],
    toolResults: [],
    errors: [],
    finish,
  };
  active = row;
  const timer = setTimeout(() => {
    row.errors.push("turn_deadline_900s");
    row.endMs = performance.now() - row.start;
    client.request("chat.abort", { sessionKey, runId: row.runId }).catch(() => {});
    finish();
  }, 900000);
  try {
    const ack = await client.request("chat.send", {
      sessionKey,
      message: prepared.prompt,
      idempotencyKey: row.runId,
      timeoutMs: 900000,
    });
    row.acceptedMs = performance.now() - row.start;
    row.ack = ack;
    if (ack.runId && ack.runId !== row.runId) {
      throw new Error("runId changed");
    }
    await done;
  } catch (e) {
    row.errors.push(String(e));
    row.endMs ??= performance.now() - row.start;
  } finally {
    clearTimeout(timer);
    active = null;
  }
  const taskRequests = row.requests.filter((q) => q.request?.containsTask);
  row.capVerified =
    taskRequests.length > 0 &&
    taskRequests.every(
      (q) =>
        q.request.max_tokens === -1 &&
        (q.request.max_completion_tokens === undefined || q.request.max_completion_tokens === -1),
    );
  row.naturalStops =
    taskRequests.length > 0 &&
    taskRequests.every(
      (q) =>
        q.finishReasons.length > 0 &&
        q.finishReasons.every((x) => x === "stop" || x === "tool_calls"),
    );
  if (!row.capVerified) {
    row.errors.push("uncapped_request_not_verified");
  }
  if (!row.naturalStops) {
    row.errors.push("natural_completion_not_verified");
  }
  if (row.terminal?.state !== "final" || row.terminal?.yielded) {
    row.errors.push("no_completed_terminal");
  }
  try {
    row.history = await client.request("chat.history", {
      sessionKey,
      limit: 100,
      maxChars: 500000,
      toolResultMaxChars: 100000,
    });
    if (!row.finalText.trim()) {
      const messages = (row.history.messages || []).map((m) =>
        m.message && !m.role ? m.message : m,
      );
      const last = messages.findLast((m) => m?.role === "assistant");
      row.finalText = text(last);
      row.finalTextSource = "chat.history";
    }
  } catch (e) {
    row.historyError = String(e);
  }
  if (!row.finalText.trim()) {
    row.errors.push("no_visible_final_answer");
  }
  if (row.firstTextMs === null) {
    row.errors.push("no_visible_text_timestamp");
  }
  fs.writeFileSync(path.join(dir, "answer.txt"), row.finalText);
  if (!warm) {
    fs.cpSync(path.join(workspace, "case"), path.join(dir, "workspace"), { recursive: true });
    row.quality = fixture("check", kind, rep, dir);
  }
  row.status = row.errors.length ? "failed" : "completed";
  row.endToEndSeconds = row.endMs === null ? null : row.endMs / 1000;
  row.firstVisibleTextSeconds = row.firstTextMs === null ? null : row.firstTextMs / 1000;
  delete row.finish;
  delete row.start;
  delete row.projected;
  delete row.prompt;
  delete row.eventFile;
  fs.writeFileSync(path.join(dir, "turn.json"), JSON.stringify(row, null, 2));
  if (warm) {
    save("warmup-" + rep + "-" + mode + ".json", row);
  } else {
    results.turns.push(row);
    persist();
  }
  console.log(
    "TURN_END",
    JSON.stringify({
      completed: results.turns.length,
      planned: results.plannedTurns,
      status: row.status,
    }),
  );
  await client.request("sessions.messages.unsubscribe", { key: sessionKey }).catch(() => {});
  if (row.status !== "completed") {
    throw new Error("Turn protocol/completion verification failed: " + row.errors.join(","));
  }
  return row;
}
function nativeProcesses() {
  if (!nativeCommand || !path.resolve(nativeCommand).startsWith(root + path.sep)) {
    throw new Error("Native process ownership is not task-local");
  }
  const found = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    try {
      const argv = fs
        .readFileSync("/proc/" + name + "/cmdline", "utf8")
        .split("\0")
        .filter(Boolean);
      if (
        argv[0] === nativeCommand ||
        fs.readlinkSync("/proc/" + name + "/exe") === nativeExecutable
      ) {
        found.push({ pid: Number(name), argv });
      }
    } catch {}
  }
  return found;
}
async function stopNative() {
  for (const p of nativeProcesses()) {
    try {
      process.kill(p.pid, "SIGTERM");
    } catch (e) {
      if (e.code !== "ESRCH") {
        throw e;
      }
    }
  }
  const deadline = performance.now() + 15000;
  while (nativeProcesses().length && performance.now() < deadline) {
    await delay(100);
  }
  for (const p of nativeProcesses()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") {
        throw e;
      }
    }
  }
  const killed = performance.now() + 5000;
  while (nativeProcesses().length && performance.now() < killed) {
    await delay(100);
  }
  if (nativeProcesses().length) {
    throw new Error("Owned native process did not stop");
  }
}
function stopBlock() {
  blockCleanup ??= stopCurrentBlock();
  return blockCleanup;
}
async function stopCurrentBlock() {
  if (client) {
    client.stop();
    client = null;
  }
  await stop(gateway);
  gateway = null;
  if (nativeCommand) {
    await stopNative();
  }
  if (nativeLogHold !== undefined) {
    fs.closeSync(nativeLogHold);
    nativeLogHold = undefined;
  }
  if (nativeLogReader && nativeLogReader.exitCode === null && nativeLogReader.signalCode === null) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        nativeLogReader.kill("SIGKILL");
        reject(new Error("Native log collector did not drain"));
      }, 5000);
      nativeLogReader.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error("Native log collector failed: " + code));
        }
      });
    });
  }
  nativeLogReader = null;
  if (nativeLogPipe && fs.existsSync(nativeLogPipe)) {
    fs.unlinkSync(nativeLogPipe);
  }
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise((resolve) => {
      proxy.close(resolve);
    });
    proxy = null;
  }
}
async function startResourceCapture() {
  gpuMonitor = spawn(
    "nvidia-smi",
    ["--query-gpu=memory.used,utilization.gpu", "--format=csv,noheader,nounits", "--loop-ms=500"],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  owned.add(gpuMonitor);
  gpuMonitor.once("exit", () => owned.delete(gpuMonitor));
  gpuMonitor.stderr.on("data", (data) =>
    fs.appendFileSync(path.join(out, "resource-errors.log"), data),
  );
  const newline = String.fromCharCode(10);
  let buffer = "",
    first,
    failed;
  const ready = new Promise((resolve, reject) => {
    first = resolve;
    failed = reject;
  });
  gpuMonitor.on("error", (error) => {
    results.resourceError = String(error);
    failed(error);
  });
  const rss = (pid) => {
    try {
      const line = fs
        .readFileSync("/proc/" + pid + "/status", "utf8")
        .split(newline)
        .find((entry) => entry.startsWith("VmRSS:"));
      return Number(line?.slice(6).trim().split(" ")[0]) * 1024 || null;
    } catch {
      return null;
    }
  };
  gpuMonitor.stdout.setEncoding("utf8");
  gpuMonitor.stdout.on("data", (data) => {
    buffer += data;
    let cut;
    while ((cut = buffer.indexOf(newline)) >= 0) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      const values = line.split(",").map((x) => Number(x.trim()));
      if (values.length !== 2 || !values.every(Number.isFinite)) {
        continue;
      }
      const processes = nativeCommand
        ? nativeProcesses().map((p) => ({ pid: p.pid, rssBytes: rss(p.pid) }))
        : [];
      fs.appendFileSync(
        path.join(out, "resources.jsonl"),
        JSON.stringify({
          timestamp: Date.now(),
          mode: currentBuild?.label,
          turnId: active?.id || null,
          gpuMemoryMiB: values[0],
          gpuUtilization: values[1],
          nativeProcesses: processes,
          launcherRssBytes: gateway?.pid ? rss(gateway.pid) : null,
        }) + newline,
      );
      first();
    }
  });
  const timer = setTimeout(() => failed(new Error("No GPU resource sample")), 10000);
  try {
    await ready;
  } finally {
    clearTimeout(timer);
  }
}
function parseNativeDraftAcceptance(log) {
  return [...log.matchAll(/(\d+) accepted\s*\/\s*(\d+) generated/g)].map((match) => ({
    accepted: Number(match[1]),
    generated: Number(match[2]),
  }));
}
function assertNativeDraftEvidence(mode, processes, accepted) {
  const configuredDraft = processes.some(
    ({ argv }) =>
      argv.includes("--model-draft") && argv[argv.indexOf("--spec-type") + 1] === "draft-dflash2",
  );
  const hasSpeculativeArgs = processes.some(
    ({ argv }) => argv.includes("--model-draft") || argv.includes("--spec-type"),
  );
  if (
    mode === "draft"
      ? !configuredDraft || !accepted.some((item) => item.accepted > 0)
      : hasSpeculativeArgs || accepted.length > 0
  ) {
    throw new Error(
      "Native process and acceptance evidence do not match the prepared arm: " + mode,
    );
  }
}
async function main() {
  await startResourceCapture();
  const kinds = ["chat", "code", "long", "invoice", "repair", "data"];
  for (let rep = 0; rep < 10; rep++) {
    const order = [...kinds.slice(rep % 6), ...kinds.slice(0, rep % 6)];
    for (const mode of rep % 2 ? ["draft", "baseline"] : ["baseline", "draft"]) {
      useBuild(mode, rep);
      await stopNative();
      const started = performance.now();
      try {
        await startProxy();
        await startGateway();
        const gatewayStartSeconds = (performance.now() - started) / 1000;
        const warm = await turn("warmup", rep, mode, true);
        const props = await fetch(
          "http://127.0.0.1:" +
            providerPort +
            "/props?model=" +
            encodeURIComponent(model) +
            "&autoload=false",
          { signal: AbortSignal.timeout(5000) },
        ).then((r) => r.json());
        results.loads.push({
          rep,
          mode,
          gatewayStartSeconds,
          firstTurnSeconds: warm.endToEndSeconds,
          nativeProcesses: nativeProcesses(),
          props,
          source: currentBuild.source,
        });
        persist();
        let warmupAccepted = parseNativeDraftAcceptance(fs.readFileSync(nativeLog, "utf8"));
        if (mode === "draft") {
          const logDeadline = performance.now() + 5000;
          while (
            !warmupAccepted.some((item) => item.accepted > 0) &&
            performance.now() < logDeadline
          ) {
            await delay(50);
            warmupAccepted = parseNativeDraftAcceptance(fs.readFileSync(nativeLog, "utf8"));
          }
        }
        results.loads.at(-1).warmupSpeculation = warmupAccepted;
        persist();
        assertNativeDraftEvidence(mode, results.loads.at(-1).nativeProcesses, warmupAccepted);
        for (const kind of order) {
          await turn(kind, rep, mode);
        }
      } finally {
        await stopBlock();
      }
      const log = fs.readFileSync(nativeLog, "utf8");
      const accepted = parseNativeDraftAcceptance(log);
      results.loads.at(-1).speculation = accepted;
      assertNativeDraftEvidence(mode, results.loads.at(-1).nativeProcesses, accepted);
      persist();
    }
  }
}
function cleanup() {
  cleanupPromise ??= (async () => {
    active = null;
    try {
      await stopBlock();
    } finally {
      await Promise.all([...owned].map(stop));
    }
  })();
  return cleanupPromise;
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    interrupted = true;
    results.fatal = "Interrupted by " + signal;
    persist();
    void cleanup().then(
      () => process.exit(code),
      (error) => {
        console.error("BENCHMARK_CLEANUP_FAILED", String(error));
        process.exit(code);
      },
    );
  });
}
try {
  await main();
  results.ended = new Date().toISOString();
  console.log("BENCHMARK_END", results.turns.length);
} catch (e) {
  results.fatal = String(e);
  console.error("BENCHMARK_FAILED", String(e));
  process.exitCode = 1;
} finally {
  active = null;
  try {
    save(
      "answers-blind.json",
      results.turns
        .map((r) => ({
          sampleId: sha("blind:" + r.id).slice(0, 16),
          kind: r.kind,
          rep: r.rep,
          answer: r.finalText,
          gold: JSON.parse(fs.readFileSync(path.join(out, "turns", r.id, "gold.json"), "utf8")),
          objective: r.quality,
          files: Object.fromEntries(
            ["solution.py", "result.json"].flatMap((name) => {
              const file = path.join(out, "turns", r.id, "workspace", name);
              return fs.existsSync(file) ? [[name, fs.readFileSync(file, "utf8")]] : [];
            }),
          ),
        }))
        .toSorted((a, b) => a.sampleId.localeCompare(b.sampleId)),
    );
    save(
      "answer-map.json",
      results.turns.map((r) => ({
        sampleId: sha("blind:" + r.id).slice(0, 16),
        id: r.id,
        mode: r.mode,
        kind: r.kind,
        rep: r.rep,
      })),
    );
    persist();
  } finally {
    await cleanup();
  }
}
