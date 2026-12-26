import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  parseNonNegativeInt,
  parsePositiveInt,
  summarizeNumbers,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    candidate: { type: "string", default: "." },
    output: { type: "string" },
    pairs: { type: "string" },
    "pace-ms": { type: "string" },
  },
});
assert(values.base && values.output, "--base and --output are required");
const pairs = parsePositiveInt(values.pairs, 7, "--pairs");
const pace = parseNonNegativeInt(values["pace-ms"], 0, "--pace-ms");
const output = path.resolve(values.output);
mkdirSync(output, { mode: 0o700 });
const modelId = "fixture-model";
const modelRef = `fixture/${modelId}`;
const writeBytes = 1024;
const shapes = ["ordinary", "large"] as const;
type Shape = (typeof shapes)[number];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function fixture(shape: Shape) {
  const deltas =
    shape === "ordinary" ? Array.from({ length: 128 }, (_, i) => `${i ? " " : ""}Delta ${i}.`) : [];
  // Vary each 64-byte block so the real Gateway's repetitive-output guard stays enabled.
  const text =
    shape === "large"
      ? Array.from({ length: 16_384 }, (_, i) => digest(String(i)).slice(0, 63)).join(" ") + "."
      : deltas.join("");
  const item = { id: "msg_fixture", type: "message", role: "assistant" };
  const done = {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      ...item,
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    },
  };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    ...deltas.map((delta) => ({
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta,
    })),
    done,
    {
      type: "response.completed",
      response: {
        id: "resp_fixture",
        status: "completed",
        usage: { input_tokens: 10, output_tokens: 128, total_tokens: 138 },
      },
    },
  ];
  const encode = (event: { type: string }) =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const wire = Buffer.from(events.map(encode).join("") + "data: [DONE]\n\n");
  return {
    wire,
    expected: {
      sha256: digest(text),
      bytes: Buffer.byteLength(text),
      eventBytes: Buffer.byteLength(encode(done)),
      writes: Math.ceil(wire.length / writeBytes),
    },
  };
}
const fixtures = { ordinary: fixture("ordinary"), large: fixture("large") };

type Counts = { calls: number; inputChars: number; maxChars: number };
async function probe(child: ChildProcess, command: "sse:start" | "sse:end"): Promise<Counts> {
  const reply = once(child, "message", { signal: AbortSignal.timeout(10000) });
  child.send(command);
  const message: unknown = (await reply)[0];
  assert(isRecord(message) && message.command === command);
  assert(
    typeof message.calls === "number" &&
      typeof message.inputChars === "number" &&
      typeof message.maxChars === "number",
  );
  return { calls: message.calls, inputChars: message.inputChars, maxChars: message.maxChars };
}

const children: ChildProcess[] = [];
const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => interrupted.abort());
}

let active: { shape: Shape; requests: number } | undefined;
const provider = await startOpenAiResponsesModelServer({
  modelId,
  bindError: "Unable to bind fixture provider",
  async onRequest(req, res) {
    let raw = "";
    for await (const chunk of req) {
      raw += String(chunk);
    }
    const body: unknown = JSON.parse(raw);
    assert(
      active && isRecord(body) && body.model === modelId && body.stream === true,
      "Expected one streamed Responses request",
    );
    active.requests++;
    const { wire } = fixtures[active.shape];
    res.socket?.setNoDelay(true);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    for (let offset = 0; offset < wire.length && !res.destroyed; offset += writeBytes) {
      if (!res.write(wire.subarray(offset, offset + writeBytes))) {
        await once(res, "drain");
      }
      await (pace ? delay(pace) : setImmediate());
    }
    res.end();
  },
});

async function startGateway(label: "base" | "candidate", cwd: string) {
  const entry = path.join(cwd, "dist/entry.js");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const build: unknown = JSON.parse(readFileSync(path.join(cwd, "dist/build-info.json"), "utf8"));
  assert(isRecord(build) && build.commit === revision, `Rebuild ${label} at HEAD`);
  const root = path.join(output, label);
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  for (const directory of [root, workspace, home, tmp]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  const port = await getFreePort();
  const profile = `sse-${randomUUID()}`;
  const token = randomUUID();
  const config = createOpenAiResponsesModelConfig({
    baseUrl: provider.baseUrl,
    providerId: "fixture",
    modelId,
    reasoning: false,
    toolProfile: "minimal",
  });
  const configPath = writeGatewayBenchConfig(
    root,
    {
      ...BASE_GATEWAY_BENCH_CONFIG,
      ...config,
      gateway: {
        ...BASE_GATEWAY_BENCH_CONFIG.gateway,
        port,
        auth: { mode: "token", token },
        http: { endpoints: { chatCompletions: { enabled: true } } },
      },
      logging: { file: path.join(root, "gateway.log"), level: "warn" },
      plugins: { ...config.plugins, allow: ["openai"], entries: { openai: { enabled: true } } },
      agents: {
        defaults: {
          ...config.agents?.defaults,
          thinkingDefault: "off",
          models: {
            [modelRef]: { agentRuntime: { id: "openclaw" }, params: { transport: "sse" } },
          },
        },
      },
      tools: { deny: ["*"], codeMode: { enabled: false }, toolSearch: false },
      skills: { load: { watch: false } },
      cron: { enabled: false },
    },
    { agentList: [{ id: "main", workspace }] },
  );
  const env = createGatewayBenchEnv(home, configPath, {
    startupTrace: false,
    caseEnv: {
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      OPENCLAW_PROFILE: profile,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_GATEWAY_PORT: String(port),
      OPENCLAW_LAUNCHD_LABEL: `ai.openclaw.${profile}`,
      OPENCLAW_SYSTEMD_UNIT: `openclaw-gateway-${profile}`,
      OPENCLAW_WINDOWS_TASK_NAME: `OpenClaw Gateway (${profile})`,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
    },
  });
  const preload = new URL("./provider-sse-gateway-preload.mjs", import.meta.url);
  preload.searchParams.set("parent", String(process.pid));
  const args = buildGatewayBenchChildArgs(entry, port, ["--import", preload.href], "token");
  const log = openSync(path.join(root, "child.log"), "wx", 0o600);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", log, log, "ipc"] });
  children.push(child);
  closeSync(log);
  const startAt = performance.now();
  const ready = await waitForInitialProbe({
    startAt,
    port,
    path: "/readyz",
    deadlineAt: startAt + 120_000,
    isDone: () =>
      interrupted.signal.aborted || child.exitCode !== null || child.signalCode !== null,
  });
  assert.equal(ready.status, 200, `${label} Gateway failed readiness`);
  return { label, revision, token, port, child };
}

async function turn(gateway: Awaited<ReturnType<typeof startGateway>>, shape: Shape) {
  const request = { shape, requests: 0 };
  active = request;
  const start = performance.now();
  const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(90_000)]),
    headers: { "content-type": "application/json", authorization: `Bearer ${gateway.token}` },
    body: JSON.stringify({
      model: "openclaw/main",
      stream: true,
      messages: [{ role: "user", content: "Send the synthetic fixture." }],
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const wire = await response.text();
  const elapsedMs = performance.now() - start;
  const frames = wire.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  active = undefined;
  assert.equal(request.requests, 1, "Expected one loopback provider request");
  assert(frames.pop()?.slice(5).trim() === "[DONE]", "Missing terminal Gateway frame");
  const choices = frames.map((line) => {
    const event: unknown = JSON.parse(line.slice(5));
    assert(
      isRecord(event) && !event.error && Array.isArray(event.choices),
      "Invalid Gateway event",
    );
    const choice: unknown = event.choices[0];
    assert(isRecord(choice) && isRecord(choice.delta));
    return { finish: choice.finish_reason, content: choice.delta.content ?? "" };
  });
  assert.equal(choices.at(-1)?.finish, "stop");
  const text = choices.map((choice) => choice.content).join("");
  assert.equal(digest(text), fixtures[shape].expected.sha256, "Gateway output hash differs");
  return elapsedMs;
}

async function closeChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const stopped = once(child, "close");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    child.kill("SIGTERM");
    await stopped;
  } finally {
    clearTimeout(timer);
  }
}

try {
  const base = await startGateway("base", realpathSync(values.base));
  const candidate = await startGateway("candidate", realpathSync(values.candidate));
  const loadBefore = loadavg();
  const rows: Array<{
    phase: string;
    index: number;
    label: string;
    shape: Shape;
    ms: number;
    counts: Counts | undefined;
  }> = [];
  for (const phase of ["warmup", "timing", "counts"] as const) {
    for (let index = 0; index < (phase === "warmup" ? 1 : pairs); index++) {
      const order = index % 2 === 0 ? [base, candidate] : [candidate, base];
      for (const shape of shapes) {
        for (const gateway of order) {
          interrupted.signal.throwIfAborted();
          if (phase === "counts") {
            await probe(gateway.child, "sse:start");
          }
          const ms = await turn(gateway, shape);
          const counts = phase === "counts" ? await probe(gateway.child, "sse:end") : undefined;
          assert(!counts || counts.calls > 0, "Gateway did not run the SSE sanitizer");
          rows.push({ phase, index, label: gateway.label, shape, ms, counts });
        }
      }
    }
  }
  const summary = shapes.flatMap((shape) =>
    [base, candidate].map(({ label, revision }) => {
      const samples = rows.filter((r) => r.shape === shape && r.label === label);
      const work = samples.flatMap((r) => (r.counts ? [r.counts] : []));
      return {
        label,
        revision,
        shape,
        expected: fixtures[shape].expected,
        ms: summarizeNumbers(samples.filter((r) => r.phase === "timing").map((r) => r.ms)),
        calls: summarizeNumbers(work.map((w) => w.calls)),
        inputChars: summarizeNumbers(work.map((w) => w.inputChars)),
        maxChars: summarizeNumbers(work.map((w) => w.maxChars)),
      };
    }),
  );
  const evidence = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pairs,
    writeBytes,
    pace,
    loadBefore,
    loadAfter: loadavg(),
    summary,
  };
  writeFileSync(path.join(output, "results.json"), JSON.stringify({ ...evidence, rows }, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  for (const child of children) {
    await closeChild(child);
  }
  await provider.close();
}
for (const label of ["base", "candidate"]) {
  rmSync(path.join(output, label), { recursive: true });
}
