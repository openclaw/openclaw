// Benchmark by vinny4820, adapted from https://github.com/openclaw/openclaw/pull/233301#pullrequestreview-6513686025
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { Session } from "node:inspector/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const COUNTED = ["splitMediaFromOutput", "findMarkdownCodeRegions", "findMarkdownFileLinkSpans"];

const REQUEST_MS = 60_000;
let context = "setup";
let phase = "arguments";

if (process.env.FILE_LINK_PROBE_PORT) {
  if (isMainThread && process.argv.includes("gateway")) {
    await probe(Number(process.env.FILE_LINK_PROBE_PORT));
  }
} else {
  try {
    await main();
  } catch (error) {
    console.error(
      error?.code === "EEXIST" && context === "setup"
        ? "Output already exists. Choose a new directory."
        : `Benchmark failed (${context}, phase=${phase}). Check the arguments, built checkouts and free loopback ports.`,
    );
    process.exitCode = 1;
  }
}

async function probe(port) {
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  let cpu = process.threadCpuUsage();
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  const count = process.env.FILE_LINK_COUNT === "1";
  if (count) {
    await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  }
  const calls = async () => {
    const totals = Object.fromEntries(COUNTED.map((name) => [name, 0]));
    if (count) {
      for (const script of (await session.post("Profiler.takePreciseCoverage")).result) {
        for (const fn of script.functions) {
          if (Object.hasOwn(totals, fn.functionName)) {
            totals[fn.functionName] += fn.ranges[0].count;
          }
        }
      }
    }
    return totals;
  };
  const routes = {
    "/reset": async () => {
      await calls();
      loop.reset();
      cpu = process.threadCpuUsage();
    },
    "/read": async () => {
      const used = process.threadCpuUsage(cpu);
      const loopMaxMs = loop.max / 1e6;
      return { cpuMs: (used.user + used.system) / 1e3, loopMaxMs, calls: await calls() };
    },
    "/profile/start": () => session.post("Profiler.start"),
    "/profile/stop": async () => (await session.post("Profiler.stop")).profile,
  };
  const server = http.createServer(async (req, res) => {
    if (
      !Object.hasOwn(routes, req.url) ||
      req.headers.authorization !== process.env.FILE_LINK_PROBE_TOKEN
    ) {
      res.writeHead(403).end();
      return;
    }
    res.end(JSON.stringify((await routes[req.url]()) ?? {}));
  });
  server.listen(port, "127.0.0.1").unref();
}

function inclusiveMs({ nodes, samples, timeDeltas }) {
  const parents = new Map();
  const names = new Map();
  for (const { id, children, callFrame } of nodes) {
    names.set(id, callFrame.functionName);
    for (const child of children ?? []) {
      parents.set(child, id);
    }
  }
  const totals = Object.fromEntries(COUNTED.map((name) => [name, 0]));
  for (const [index, sample] of samples.entries()) {
    const seen = new Set();
    for (let id = sample; id !== undefined; id = parents.get(id)) {
      const name = names.get(id);
      if (Object.hasOwn(totals, name) && !seen.has(name)) {
        totals[name] += timeDeltas[index] / 1000;
        seen.add(name);
      }
    }
  }
  return totals;
}

async function main() {
  const [
    baseline,
    candidate,
    outArg,
    mode = "time",
    rounds = "5",
    warm = "2",
    portArg = "43010",
    only = "",
  ] = process.argv.slice(2);
  const out = path.resolve(outArg);
  if (mode === "summary") {
    const rows = readdirSync(out)
      .filter((file) => file.startsWith("time-") && file.endsWith(".jsonl"))
      .map((file) => JSON.parse(readFileSync(path.join(out, file), "utf8")));
    summary(rows);
    return;
  }
  if (
    !["time", "count", "profile"].includes(mode) ||
    ![rounds, warm, portArg].every((value) => Number.isSafeInteger(Number(value))) ||
    Number(rounds) < 1 ||
    Number(warm) < 0 ||
    Number(portArg) < 1 ||
    Number(portArg) > 65533
  ) {
    throw new Error("Invalid arguments");
  }
  mkdirSync(path.dirname(out), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  const cwd = process.cwd();
  const root = mkdtempSync(path.resolve(tmpdir(), "file-link-reply-"));
  try {
    await measure(
      path.resolve(baseline),
      path.resolve(candidate),
      out,
      root,
      mode,
      Number(rounds),
      Number(warm),
      Number(portArg),
      only,
    );
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

async function withDeadline(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function measure(baseline, candidate, out, root, mode, rounds, warm, portArg, only) {
  const rows = [];
  const exclusive = { flag: "wx", mode: 0o600 };
  const probeToken = randomBytes(18).toString("hex");
  const home = path.join(root, "client");
  mkdirSync(home);
  process.env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    OPENCLAW_STATE_DIR: home,
    OPENCLAW_INTERNAL_WORKER_TMPDIR: home,
  };
  process.chdir(home);
  const [GATEWAY, MODEL, PROBE] = [0, 1, 2].map((offset) => Number(portArg) + offset);
  const token = randomBytes(18).toString("hex");
  const run = path.join(root, "gateway");
  // Pad the path to a fixed length modulo 24. Otherwise the temp path length decides where the
  // 24-character chunks cut the table, and some cuts cost about 40 times more scans on any build.
  const reportAt = (pad) => path.join(run, "workspace", `r${"x".repeat(pad)}`, "report.txt");
  const report = reportAt(23 - (pathToFileURL(reportAt(0)).href.length % 24));

  const id = (i) => String(i).padStart(4, "0");
  const table = (rowCount, cite) =>
    ["| File | Source | Notes |", "| --- | --- | --- |"]
      .concat(
        Array.from(
          { length: rowCount },
          (_, i) => `| \`mod${id(i)}.ts\` | ${cite(i)} | Checked \`load${i % 7}\` ok |`,
        ),
      )
      .join("\n");
  const linked = (i) => `[\`mod${id(i)}.ts#L10-L20\`](file:///srv/demo/src/mod${id(i)}.ts#L10-L20)`;
  const unlinked = (i) => `\`mod${id(i)}.ts#L10-L20\` in /srv/demo/src/mod${id(i)}.ts lines 10-20`;
  const link = `[report.txt](${pathToFileURL(report).href})`;
  const CASES = {
    citations: { reply: table(150, linked) },
    citationsLive: { reply: table(150, linked), agent: "live" },
    citations25k: { reply: table(240, linked), once: true },
    citations70k: { reply: table(670, linked), once: true },
    attachment: {
      reply: `The report is ready.\n\n${link}`,
      text: "The report is ready.",
      attachments: 1,
    },
    mixed: { reply: `${table(150, linked)}\n\n${link}`, text: table(150, linked), attachments: 1 },
    linkFirst: {
      reply: `${link}\n\n${table(150, linked)}`,
      text: table(150, linked),
      attachments: 1,
    },
    plain: { reply: table(150, unlinked) },
  };

  const selected = only
    ? only.split(",")
    : Object.keys(CASES).filter((name) => mode !== "count" || name !== "citations70k");
  if (
    selected.some((name) => !Object.hasOwn(CASES, name)) ||
    new Set(selected).size !== selected.length
  ) {
    throw new Error("Invalid cases");
  }
  const lastByteAt = new Map();
  const liveMedia = new Map();
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const model = http.createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== "synthetic") {
      res.writeHead(403).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
    }
    let request;
    try {
      request = JSON.parse(raw);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const asked = [...raw.matchAll(/RUN:(\w+):([\w-]+)/g)].at(-1);
    const text = CASES[asked?.[1]]?.reply ?? "ok";
    const usage = { input_tokens: 100, output_tokens: Math.ceil(text.length / 4) };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      event("message_start", {
        message: {
          id: `msg_${randomBytes(8).toString("hex")}`,
          type: "message",
          role: "assistant",
          model: request.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      }),
    );
    res.write(
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    );
    for (let i = 0; i < text.length; i += 24) {
      res.write(
        event("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: text.slice(i, i + 24) },
        }),
      );
      await sleep(2);
    }
    res.write(event("content_block_stop", { index: 0 }));
    res.write(
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage }),
    );
    res.end(event("message_stop", {}), () => asked && lastByteAt.set(asked[2], performance.now()));
  });
  phase = "model.listen";
  await new Promise((resolve, reject) => {
    model.once("error", reject);
    model.listen(MODEL, "127.0.0.1", resolve);
  });

  const get = (port, url, timeoutMs = REQUEST_MS) =>
    new Promise((resolve, reject) => {
      http
        .get(
          {
            host: "127.0.0.1",
            port,
            path: url,
            agent: false,
            signal: AbortSignal.timeout(timeoutMs),
            headers: port === PROBE ? { authorization: probeToken } : undefined,
          },
          (res) => {
            let body = "";
            res.on("error", reject);
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => {
              if (port === PROBE && res.statusCode !== 200) {
                reject(new Error("Probe failed"));
                return;
              }
              resolve({ status: res.statusCode, body });
            });
          },
        )
        .on("error", reject);
    });
  const readProbe = async (url) => {
    phase = url;
    return JSON.parse((await get(PROBE, url)).body);
  };
  const textOf = (message) =>
    typeof message?.content === "string"
      ? message.content
      : (message?.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
  const attachmentsOf = (content) =>
    (Array.isArray(content) ? content : [])
      .filter((b) => b.type !== "text")
      .map((b) =>
        b.type === "attachment" && b.attachment?.label === "report.txt"
          ? "attachment:report.txt"
          : "other",
      );
  const sha = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
  const mismatch = (expected, actual) => {
    let offset = 0;
    while (offset < expected.length && expected[offset] === actual[offset]) {
      offset++;
    }
    return {
      expectedLength: expected.length,
      actualLength: actual.length,
      firstDifference: expected === actual ? null : offset,
      expectedSha: sha(expected),
      actualSha: sha(actual),
    };
  };

  let turns = 0;
  async function turn(client, finals, build, round, name, kind) {
    context = `build=${build}, round=${round}, case=${name}, kind=${kind}`;
    const runId = `run-${++turns}`;
    const prefix = path.join(out, `${mode}-${build}-r${round}-${name}-${kind}-${runId}`);
    const profile = mode === "profile" && kind !== "warmup";
    if (profile) {
      await readProbe("/profile/start");
    }
    const { reply, text = reply, attachments = 0, agent = "main" } = CASES[name];
    const sessionKey = `agent:${agent}:${runId}`;
    await readProbe("/reset");
    const poll = { on: true };
    let healthzMaxMs = 0;
    let healthFailed = false;
    const poller = (async () => {
      while (poll.on) {
        const at = performance.now();
        if ((await get(GATEWAY, "/healthz").catch(() => undefined))?.status !== 200) {
          healthFailed = true;
          return;
        }
        healthzMaxMs = Math.max(healthzMaxMs, performance.now() - at);
        await sleep(20);
      }
    })();
    const done = new Promise((resolve) => {
      finals.set(runId, resolve);
    });
    const load1 = loadavg()[0];
    let final;
    let probed;
    try {
      phase = "chat.send";
      await client.request("chat.send", {
        sessionKey,
        message: `RUN:${name}:${runId}`,
        idempotencyKey: runId,
      });
      phase = "chat.final";
      final = await withDeadline(done, 180_000);
      await sleep(250);
      probed = await readProbe("/read");
    } finally {
      finals.delete(runId);
      poll.on = false;
      await poller;
    }
    phase = healthFailed ? "/healthz" : "chat.final";
    if (healthFailed || !lastByteAt.has(runId) || final.state !== "final") {
      throw new Error("Incomplete turn");
    }
    phase = "chat.history";
    const { messages } = await client.request("chat.history", {
      sessionKey,
      limit: 20,
      maxChars: 400_000,
    });
    const stored = messages.findLast((m) => m.role === "assistant");
    phase = "output";
    const finalAttachments = attachmentsOf(
      final.message?.openclawDisplayContent ?? final.message?.content,
    );
    const storedAttachments = attachmentsOf(stored?.content);
    const liveAttachments = [...(liveMedia.get(runId) ?? [])].map((url) =>
      url === report || url === pathToFileURL(report).href ? "attachment:report.txt" : "other",
    );
    const row = {
      build,
      round,
      kind,
      name,
      bytes: Buffer.byteLength(reply),
      state: final.state,
      cpuMs: round1(probed.cpuMs),
      loopMaxMs: round1(probed.loopMaxMs),
      lastByteToFinalMs: round1(final.at - lastByteAt.get(runId)),
      healthzMaxMs: round1(healthzMaxMs),
      ...(mode === "count" ? { calls: probed.calls } : {}),
      finalText: textOf(final.message).trimEnd() === text,
      storedText: textOf(stored).trimEnd() === text,
      storedSha: sha(textOf(stored)),
      finalAttachments,
      liveAttachments,
      attachments: storedAttachments,
      attachmentsOk: [liveAttachments, storedAttachments].every(
        (found) => found.length === attachments && !found.includes("other"),
      ),
      load1: round1(load1),
    };
    if (!row.finalText || !row.storedText || !row.attachmentsOk) {
      process.exitCode = 1;
      writeFileSync(
        `${prefix}.mismatch.json`,
        JSON.stringify({
          final: mismatch(text, textOf(final.message).trimEnd()),
          stored: mismatch(text, textOf(stored).trimEnd()),
          expectedAttachments: attachments,
          finalAttachments: finalAttachments.length,
          liveAttachments: liveAttachments.length,
          actualAttachments: row.attachments.length,
        }),
        exclusive,
      );
    }
    rows.push(row);
    writeFileSync(`${prefix}.jsonl`, `${JSON.stringify(row)}\n`, exclusive);
    console.log(JSON.stringify(row));
    if (profile) {
      const times = inclusiveMs(await readProbe("/profile/stop"));
      writeFileSync(`${prefix}.profile.json`, JSON.stringify({ inclusiveMs: times }), exclusive);
    }
  }

  async function gateway(build, checkout, round) {
    context = `build=${build}, round=${round}, case=${selected[0]}`;
    phase = "startup";
    for (const dir of ["home", "tmp", "state", "workspace"]) {
      mkdirSync(path.join(run, dir), { recursive: true, mode: 0o700 });
    }
    mkdirSync(path.dirname(report), { mode: 0o700 });
    writeFileSync(report, "synthetic report\n", exclusive);
    const config = path.join(run, "state/openclaw.json");
    const [primary, live] = ["claude-opus-5-5", "claude-opus-4-6"].map(
      (name) => `anthropic/${name}`,
    );
    const runtime = { agentRuntime: { id: "openclaw" } };
    const scripted = (name) => ({
      id: name,
      name,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
    writeFileSync(
      config,
      JSON.stringify({
        gateway: { mode: "local", port: GATEWAY, bind: "loopback", auth: { mode: "token", token } },
        logging: { file: path.join(run, "tmp", "gateway.log") },
        update: { checkOnStart: false },
        agents: {
          defaults: {
            workspace: path.join(run, "workspace"),
            skipBootstrap: true,
            sandbox: { mode: "off" },
            utilityModel: "",
            thinkingDefault: "off",
            model: { primary, fallbacks: [] },
            models: { [primary]: runtime, [live]: runtime },
          },
          list: [
            { id: "main", default: true },
            { id: "live", model: { primary: live, fallbacks: [] } },
          ],
        },
        models: {
          mode: "merge",
          providers: {
            anthropic: {
              baseUrl: `http://127.0.0.1:${MODEL}`,
              apiKey: "synthetic",
              api: "anthropic-messages",
              request: { allowPrivateNetwork: true },
              models: [scripted("claude-opus-5-5"), scripted("claude-opus-4-6")],
            },
          },
        },
        plugins: { enabled: true, allow: ["anthropic"], slots: { memory: "none" } },
      }),
      exclusive,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        fileURLToPath(import.meta.url),
        path.join(checkout, "openclaw.mjs"),
        "gateway",
        "run",
        "--port",
        String(GATEWAY),
      ],
      {
        cwd: run,
        stdio: "ignore",
        env: {
          PATH: process.env.PATH,
          HOME: path.join(run, "home"),
          TMPDIR: path.join(run, "tmp"),
          LANG: "C.UTF-8",
          TZ: "UTC",
          OPENCLAW_STATE_DIR: path.join(run, "state"),
          OPENCLAW_CONFIG_PATH: config,
          FILE_LINK_PROBE_TOKEN: probeToken,
          OPENCLAW_INTERNAL_WORKER_TMPDIR: path.join(run, "tmp"),
          OPENCLAW_DISABLE_BONJOUR: "1",
          OPENCLAW_NO_RESPAWN: "1",
          OPENCLAW_TEST_DISABLE_UPDATE_CHECK: "1",
          OPENCLAW_SKIP_CRON: "1",
          OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
          FILE_LINK_PROBE_PORT: String(PROBE),
          FILE_LINK_COUNT: mode === "count" ? "1" : "0",
        },
      },
    );
    const exited = new Promise((resolve) => {
      child.once("error", resolve);
      child.once("close", resolve);
    });
    let client;
    try {
      phase = "/readyz";
      const deadline = Date.now() + 120_000;
      while (
        (await get(GATEWAY, "/readyz", Math.max(1, deadline - Date.now())).catch(() => undefined))
          ?.status !== 200
      ) {
        if (!child.pid || child.exitCode !== null || child.signalCode || Date.now() > deadline) {
          throw new Error(`Gateway ${build} did not become ready`);
        }
        await sleep(250);
      }
      await sleep(3000);
      phase = "connect";
      const { GatewayClient } = await import(
        pathToFileURL(path.join(checkout, "dist/plugin-sdk/gateway-runtime.js")).href
      );
      const finals = new Map();
      const connected = new Promise((resolve, reject) => {
        client = new GatewayClient({
          url: `ws://127.0.0.1:${GATEWAY}`,
          token,
          deviceIdentity: null,
          requestTimeoutMs: REQUEST_MS,
          clientName: "gateway-client",
          mode: "backend",
          role: "operator",
          scopes: ["operator.admin"],
          onHelloOk: resolve,
          onConnectError: reject,
          onEvent: ({ event: type, payload }) => {
            if (type === "agent" && payload?.stream === "assistant") {
              const urls = liveMedia.get(payload.runId) ?? new Set();
              payload.data?.mediaUrls?.forEach((url) => urls.add(url));
              liveMedia.set(payload.runId, urls);
            }
            if (type === "chat" && ["final", "error", "aborted"].includes(payload?.state)) {
              finals.get(payload.runId)?.({ ...payload, at: performance.now() });
            }
          },
        });
        client.start();
      });
      await withDeadline(connected, REQUEST_MS);
      await turn(client, finals, build, round, selected[0], "cold");
      await turn(client, finals, build, round, "attachment", "warmup");
      if (mode === "profile") {
        for (const name of selected) {
          await turn(client, finals, build, round, name, "warmup");
          await turn(client, finals, build, round, name, "profile");
        }
        return;
      }
      for (let i = 0; i < warm; i++) {
        for (const name of selected) {
          if (!CASES[name].once || i === 0) {
            await turn(client, finals, build, round, name, "warm");
          }
        }
      }
    } finally {
      client?.stop();
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      await exited;
      clearTimeout(killer);
      rmSync(run, { recursive: true, force: true });
    }
  }
  try {
    console.log(
      `node ${process.version}, ${availableParallelism()} CPUs, load ${loadavg().map(round1).join(" ")}`,
    );
    for (let round = 1; round <= rounds; round++) {
      await gateway("baseline", baseline, round);
      await gateway("candidate", candidate, round);
    }
    if (mode !== "profile") {
      summary(rows);
    }
  } finally {
    model.close();
    model.closeAllConnections();
  }
}

function summary(rows) {
  const counts = rows[0].calls ? COUNTED : [];
  for (const key of new Set(
    rows.filter((r) => r.kind !== "warmup").map((r) => `${r.kind} ${r.name}`),
  )) {
    for (const build of ["baseline", "candidate"]) {
      const cell = rows.filter((r) => r.build === build && `${r.kind} ${r.name}` === key);
      const stats = (
        counts.length ? counts : ["cpuMs", "loopMaxMs", "lastByteToFinalMs", "healthzMaxMs"]
      ).map((metric) => {
        const v = cell.map((r) => r.calls?.[metric] ?? r[metric]).toSorted((a, b) => a - b);
        const mid = (v[Math.floor((v.length - 1) / 2)] + v[Math.ceil((v.length - 1) / 2)]) / 2;
        return `${metric} ${round1(mid)} / ${v[Math.ceil(0.95 * v.length) - 1]} [${v[0]}-${v.at(-1)}]`;
      });
      const finals = new Set(cell.map((r) => r.finalAttachments.join(",") || "none"));
      const same = cell.filter((r) => r.finalText && r.storedText && r.attachmentsOk).length;
      console.log(
        `${key} ${build} n=${cell.length} text+attachments ok ${same}/${cell.length}, in final event: ${[...finals].join(" or ")} | ${stats.join(" | ")}`,
      );
    }
  }
  const loads = rows.map((r) => r.load1);
  console.log(`median / p95 [min-max]; load1 ${Math.min(...loads)}-${Math.max(...loads)}`);
}
