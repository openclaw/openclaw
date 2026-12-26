// The caller supplies the original command deadline, established BEFORE installs/builds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { stripInboundMetadata } from "openclaw/plugin-sdk/qa-runtime";
import { buildAgentMainSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import { runtimeFiles, startZalouserFixture } from "./zalouser-sdk.fixture.mjs";

const BASELINE = "e86434ea4002cdd7ff484a06811256e126fd0612";
const BASELINE_TREE = "b49c00b19f31c943a79526f75a2b358a6c487455";
const ACCOUNT = "default";
const OBSERVER_PLUGIN_ID = "qa-zalouser-delivery-observer";
// The explicit paragraph break survives the mock directive's outer trim. The
// unchanged IR keeps two newlines; 28 quote levels clamp to wire style ind_50.
const STRESS = "probe\n\n" + "   >".repeat(28) + "x";
const BENIGN = "**🦊x**";
const CLEANUP_MS = 60_000; // Native owner: 30s TERM + 10s KILL + log/client/profile settlement.
const PROFILE_FLUSH_MS = 8_000;
const SAMPLE_MS = 210_000;
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
function object(value: unknown): Record<string, unknown> {
  assert(isRecord(value));
  return value;
}
function string(value: unknown): string {
  assert.equal(typeof value, "string");
  return value as string;
}
function number(value: unknown): number {
  assert.equal(typeof value, "number");
  return value as number;
}

const { values } = parseArgs({
  options: {
    "baseline-root": { type: "string" },
    "candidate-root": { type: "string" },
    "candidate-sha": { type: "string" },
    "output-dir": { type: "string" },
    "command-deadline-ms": { type: "string" },
  },
});
for (const name of [
  "baseline-root",
  "candidate-root",
  "candidate-sha",
  "output-dir",
  "command-deadline-ms",
] as const) {
  assert(values[name], "missing --" + name);
}
assert.equal(process.versions.node.split(".")[0], "24");
assert(!process.versions.bun && !process.env.OPENCLAW_QA_ZALOUSER_FIXTURE_URL);
assert(/^[a-f0-9]{40}$/.test(values["candidate-sha"]!));
const commandDeadline = Number(values["command-deadline-ms"]);
assert(Number.isSafeInteger(commandDeadline) && commandDeadline > Date.now() + CLEANUP_MS);
assert(commandDeadline <= Date.now() + 40 * 60_000, "caller reset the original command budget");
const output = path.resolve(values["output-dir"]!);
await mkdir(output, { recursive: true, mode: 0o700 });
const fixtureUrl = new URL("./zalouser-sdk.fixture.mjs", import.meta.url);

function git(root: string, ...args: string[]) {
  assert(commandDeadline > Date.now(), "command deadline reached before source readback");
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: Math.max(1, Math.min(10_000, commandDeadline - Date.now())),
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  }).trim();
}
async function identity(input: string, sha: string) {
  const root = await realpath(input);
  assert.equal(git(root, "rev-parse", "HEAD"), sha);
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=no"), "");
  const tree = git(root, "rev-parse", "HEAD^{tree}");
  if (sha === BASELINE) {
    assert.equal(tree, BASELINE_TREE);
  }
  for (const [file, field] of [
    [".buildstamp", "head"],
    [".runtime-postbuildstamp", "head"],
    ["build-info.json", "commit"],
  ] as const) {
    assert.equal(
      object(JSON.parse(await readFile(path.join(root, "dist", file), "utf8")))[field],
      sha,
    );
  }
  const entries = [];
  // Match the native CLI resolver's built-entry order; both may coexist.
  for (const name of ["index.mjs", "index.js"]) {
    const filename = path.join(root, "dist", name);
    if (
      await stat(filename).then(
        (s) => s.isFile(),
        () => false,
      )
    ) {
      entries.push(await realpath(filename));
      break;
    }
  }
  assert.equal(entries.length, 1, "prepared CLI entry missing");
  const plugin = await realpath(path.join(root, "dist", "extensions", "zalouser"));
  const files = runtimeFiles(plugin);
  const require = createRequire(path.join(plugin, "package.json"));
  const sdk = await realpath(require.resolve("zca-js"));
  return {
    root,
    sha,
    tree,
    entry: entries[0]!,
    entryHash: hash(await readFile(entries[0]!)),
    runtimeHash: hash(JSON.stringify(files)),
    runtimeRoot: plugin,
    files,
    sdkSha256: hash(await readFile(sdk)),
  };
}
const baseline = await identity(values["baseline-root"]!, BASELINE);
const candidate = await identity(values["candidate-root"]!, values["candidate-sha"]!);
assert.notEqual(baseline.root, candidate.root);
for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
  assert.equal(
    hash(await readFile(path.join(baseline.root, file))),
    hash(await readFile(path.join(candidate.root, file))),
    "frozen input drift: " + file,
  );
}
type Identity = Awaited<ReturnType<typeof identity>>;
type Observation = { kind: string; at: number; data: Record<string, unknown> };
type RpcResult = {
  accepted?: Record<string, unknown>;
  acceptedAt?: number;
  terminal?: Record<string, unknown>;
  terminalAt?: number;
  sessionKey?: string;
  promptSha256?: string;
  error?: string;
};
type Health = { start: number; end: number; ok: boolean; error?: string };

function diagnosticText(value: string, limit = 2_048) {
  const redacted = formatErrorMessage(value);
  return { text: redacted.slice(0, limit), truncated: redacted.length > limit };
}

function loginResultSummary(value: unknown) {
  if (!isRecord(value)) {
    return { kind: typeof value };
  }
  return {
    connected: typeof value.connected === "boolean" ? value.connected : undefined,
    message: typeof value.message === "string" ? diagnosticText(value.message) : undefined,
    hasQrDataUrl: typeof value.qrDataUrl === "string" && value.qrDataUrl.length > 0,
  };
}

async function writeDeliveryObserver(directory: string, baseUrl: string, token: string) {
  await mkdir(directory, { mode: 0o700 });
  await writeFile(
    path.join(directory, "openclaw.plugin.json"),
    JSON.stringify({
      id: OBSERVER_PLUGIN_ID,
      activation: { onStartup: true },
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    }),
    { flag: "wx", mode: 0o600 },
  );
  // Observe the existing post-ACK hook; do not wrap or replace delivery itself.
  await writeFile(
    path.join(directory, "index.cjs"),
    `module.exports = {
    id: ${JSON.stringify(OBSERVER_PLUGIN_ID)},
    register(api) {
      api.on("message_sent", async (event, context) => {
        if (context.channelId !== "zalouser") return;
        const response = await fetch(${JSON.stringify(new URL("/witness", baseUrl).href)}, {
          method: "POST",
          headers: { "content-type": "application/json", "x-qa-token": ${JSON.stringify(token)} },
          body: JSON.stringify({ phase: "gateway-message-sent", pid: process.pid,
            threadId: require("node:worker_threads").threadId,
            event: { success: event.success, messageId: event.messageId, runId: event.runId,
              sessionKey: event.sessionKey, error: event.error, to: event.to },
            context: { channelId: context.channelId, accountId: context.accountId,
              runId: context.runId, sessionKey: context.sessionKey } }),
          signal: AbortSignal.timeout(1000),
        });
        if (!response.ok) throw new Error("proof observer rejected the post-ACK event");
      });
    },
  };`,
    { flag: "wx", mode: 0o600 },
  );
}

// An observation deadline is never a stopped-process receipt. Native owner.stop
// supplies cancellation/settlement; expiry leaves a durable unknown outcome.
async function observeUntil<T>(task: Promise<T>, deadline: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error(label + " observation deadline"), {
                code: "OBSERVATION_DEADLINE",
              }),
            ),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function inspectorClient(url: string, deadline: number, signal: AbortSignal) {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  signal.throwIfAborted();
  const socket = new WebSocket(url);
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  let sequence = 0;
  let failure: Error | undefined;
  let closing = false;
  function fail(error: Error) {
    failure ??= error;
    for (const task of pending.values()) {
      task.reject(error);
    }
    pending.clear();
  }
  socket.addEventListener("error", () => fail(new Error("inspector socket error")));
  socket.addEventListener("close", () => {
    if (!closing) {
      fail(new Error("inspector socket closed"));
    }
  });
  socket.addEventListener("message", (event) => {
    try {
      const text = String(event.data);
      assert(Buffer.byteLength(text) <= 8 * 1024 * 1024);
      const message = object(JSON.parse(text));
      if (typeof message.id !== "number") {
        return;
      }
      const task = pending.get(message.id);
      if (!task) {
        return;
      }
      pending.delete(message.id);
      if (message.error) {
        task.reject(new Error(string(object(message.error).message)));
      } else {
        task.resolve(message.result);
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      socket.close();
    }
  });
  const abortOpen = () => {
    closing = true;
    try {
      socket.close();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  signal.addEventListener("abort", abortOpen, { once: true });
  try {
    await once(socket, "open", {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now()))),
      ]),
    });
    signal.throwIfAborted();
  } catch (error) {
    closing = true;
    if (socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, "close", { signal: AbortSignal.timeout(2_000) });
      try {
        socket.close();
        await closed;
      } catch (closeError) {
        throw new AggregateError([error, closeError], "inspector acquisition cleanup unconfirmed", {
          cause: closeError,
        });
      }
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", abortOpen);
  }
  return {
    async post(method: string) {
      if (failure) {
        throw failure;
      }
      assert(!closing && socket.readyState === WebSocket.OPEN);
      const id = ++sequence;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await new Promise<unknown>((resolve, reject) => {
          timer = setTimeout(
            () => {
              pending.delete(id);
              reject(new Error(method + " deadline"));
            },
            Math.max(1, Math.min(2_000, deadline - Date.now())),
          );
          pending.set(id, { resolve, reject });
          socket.send(JSON.stringify({ id, method }));
        });
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
    async close() {
      closing = true;
      for (const task of pending.values()) {
        task.reject(new Error("inspector stopping"));
      }
      pending.clear();
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, "close", { signal: AbortSignal.timeout(2_000) });
        socket.close();
        await closed;
      }
      if (failure) {
        throw failure;
      }
    },
  };
}

async function profileBinding(
  profile: Record<string, unknown>,
  target: Identity,
  runtimeRoot: string,
  requireSelectedSamples: boolean,
) {
  assert(Array.isArray(profile.nodes) && Array.isArray(profile.samples));
  assert(profile.nodes.length > 0 && profile.samples.length > 0, "empty CPU profile");
  const nodes = profile.nodes.map((node: unknown) => object(node));
  const byId = new Map(nodes.map((node) => [number(node.id), node]));
  const parents = new Map<number, number>();
  for (const node of nodes) {
    if (Array.isArray(node.children)) {
      for (const child of node.children as unknown[]) {
        parents.set(number(child), number(node.id));
      }
    }
  }
  const permitted = new Map(target.files.map((file) => [file.path, file.sha256]));
  const sourceNodes = new Map<number, { path: string; sha256: string; functionName: string }>();
  for (const node of nodes) {
    const frame = object(node.callFrame);
    if (typeof frame.url !== "string" || !frame.url.startsWith("file:")) {
      continue;
    }
    try {
      const file = await realpath(fileURLToPath(frame.url));
      const relative = path.relative(runtimeRoot, file);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        continue;
      }
      const digest = hash(await readFile(file));
      if (permitted.get(relative) === digest) {
        sourceNodes.set(number(node.id), {
          path: relative,
          sha256: digest,
          functionName: string(frame.functionName),
        });
      }
    } catch {
      /* Native/virtual scripts are not evidence for a selected artifact. */
    }
  }
  let matchedSamples = 0;
  for (const value of profile.samples as unknown[]) {
    let id: number | undefined = number(value);
    const seen = new Set<number>();
    while (id !== undefined && !seen.has(id) && byId.has(id)) {
      seen.add(id);
      if (sourceNodes.has(id)) {
        matchedSamples++;
        break;
      }
      id = parents.get(id);
    }
  }
  if (requireSelectedSamples) {
    assert(matchedSamples > 0, "baseline profile missed the selected Zalo artifact");
  }
  return {
    samples: profile.samples.length,
    matchedSamples,
    sourceFrames: [...sourceNodes.values()],
  };
}

async function sample(
  side: "baseline" | "candidate",
  target: Identity,
  iteration: number,
  profiled: boolean,
) {
  const id = (profiled ? "profile" : "timing") + "-" + side + "-" + iteration;
  assert(commandDeadline - Date.now() > SAMPLE_MS, "insufficient remaining command budget");
  const sampleDeadline = Math.min(commandDeadline, Date.now() + SAMPLE_MS);
  const profileDeadline = sampleDeadline - CLEANUP_MS;
  const activeDeadline = profileDeadline - PROFILE_FLUSH_MS;
  const stop = new AbortController();
  const owner = createQaGatewayChild();
  const pending = new Set<Promise<unknown>>();
  const report: Record<string, unknown> = {
    id,
    side,
    profiled,
    sha: target.sha,
    tree: target.tree,
    entryHash: target.entryHash,
    runtimeHash: target.runtimeHash,
    sampleDeadline,
    workDeadline: activeDeadline,
    profileDeadline,
    timingKind: "instrumented synthetic provider/channel transport",
    timingCondition: "fresh Gateway warmed by one fixed readiness turn; fresh stress session",
    arrivalMetric: "real SDK request arrival at synthetic transport",
    completionMetric: "later of agent terminal and matching post-ACK message_sent observation",
  };
  let mock: Awaited<ReturnType<typeof startQaMockOpenAiServer>> | undefined;
  let fixture: Awaited<ReturnType<typeof startZalouserFixture>> | undefined;
  let profiler: Awaited<ReturnType<typeof inspectorClient>> | undefined;
  let inspectorOpening: ReturnType<typeof inspectorClient> | undefined;
  let profileWrite: Promise<void> | undefined;
  let profileWriteSettled = false;
  let profileStarted = false;
  let work: Promise<void> | undefined;
  let workSettled = false;
  let healthTask: Promise<void> | undefined;
  let observing = false;
  const health: Health[] = [];
  const errors: string[] = [];
  const failures: unknown[] = [];
  report.failures = failures;
  const recordFailure = (stage: string, error: unknown) => {
    let unreadableField = false;
    const ownField = (value: unknown, key: string): unknown => {
      if ((typeof value !== "object" && typeof value !== "function") || value === null) {
        return undefined;
      }
      try {
        return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
      } catch {
        unreadableField = true;
        return undefined;
      }
    };
    const messageField = ownField(error, "message");
    const rawMessage =
      typeof error === "string"
        ? error
        : typeof messageField === "string"
          ? messageField
          : "Failure details unavailable";
    let summary = { text: "Failure details unavailable", truncated: false };
    try {
      summary = diagnosticText(rawMessage);
    } catch {
      unreadableField = true;
    }
    errors.push(stage + ": " + summary.text);
    if (failures.length >= 16) {
      report.failuresOmitted = true;
      return;
    }
    try {
      const queue: unknown[] = [];
      const seen = new Set<unknown>();
      let causesOmitted = false;
      let repeatedNodesOmitted = false;
      const enqueue = (value: unknown) => {
        if (value === undefined || value === null) {
          return;
        }
        if (seen.has(value)) {
          repeatedNodesOmitted = true;
          return;
        }
        if (queue.length >= 4) {
          causesOmitted = true;
          return;
        }
        seen.add(value);
        queue.push(value);
      };
      enqueue(error);
      const chain = [];
      for (const failure of queue) {
        const name = ownField(failure, "name");
        const code = ownField(failure, "code");
        const message = ownField(failure, "message");
        const stack = ownField(failure, "stack");
        chain.push({
          name: diagnosticText(
            typeof name === "string"
              ? name
              : failure instanceof Error
                ? "Error"
                : "Non-Error failure",
            128,
          ),
          code: diagnosticText(
            typeof code === "string" ? code : typeof code === "number" ? String(code) : "",
            128,
          ),
          message: diagnosticText(
            typeof failure === "string"
              ? failure
              : typeof message === "string"
                ? message
                : "Failure details unavailable",
          ),
          stack: diagnosticText(typeof stack === "string" ? stack : "", 8_192),
        });
        // Aggregate entries come first so the original acquisition failure is
        // retained when a later cleanup error is also exposed as the cause.
        const aggregate = ownField(failure, "errors");
        if (Array.isArray(aggregate)) {
          causesOmitted ||= aggregate.length > 4;
          for (let item = 0; item < Math.min(aggregate.length, 4); item++) {
            enqueue(aggregate[item]);
          }
        }
        enqueue(ownField(failure, "cause"));
      }
      failures.push({
        stage,
        summaryTruncated: summary.truncated,
        causesOmitted,
        repeatedNodesOmitted,
        unreadableField,
        chain,
      });
    } catch {
      report.failureDiagnosticUnavailable = true;
    }
  };
  const snapshotObservations = (phase: string) => {
    try {
      const records = fixture?.records ?? [];
      const selected = records.slice(-32).map((entry: Observation) => {
        const data: Record<string, unknown> = {};
        for (const key of [
          "phase",
          "path",
          "provenance",
          "sdkMethod",
          "method",
          "message",
          "receipt",
          "runtimeHash",
          "sdkSha256",
          "pid",
          "threadId",
          "node",
          "textSha256",
        ]) {
          const value = entry.data[key];
          if (typeof value === "string") {
            data[key] = diagnosticText(value);
          } else if (typeof value === "number" || typeof value === "boolean") {
            data[key] = value;
          }
        }
        if (Array.isArray(entry.data.caller)) {
          data.caller = entry.data.caller
            .slice(0, 8)
            .filter(isRecord)
            .map((caller) => ({
              path: typeof caller.path === "string" ? diagnosticText(caller.path, 512) : undefined,
              sha256:
                typeof caller.sha256 === "string" ? diagnosticText(caller.sha256, 64) : undefined,
            }));
          data.callersOmitted = Math.max(0, entry.data.caller.length - 8);
        }
        return { kind: entry.kind, at: entry.at, data };
      });
      report[phase] = {
        total: records.length,
        omitted: Math.max(0, records.length - selected.length),
        records: selected,
      };
    } catch {
      report.observationDiagnosticUnavailable = true;
    }
  };
  const expectedDeliveries: Array<{ runId: string; sessionKey: string; messageId: string }> = [];
  let servicesClosing = false;
  let fixtureStop: Promise<void> | undefined;
  let mockStop: Promise<void> | undefined;
  const stopOwnedServices = () => {
    servicesClosing = true;
    if (fixture && !fixtureStop) {
      fixtureStop = fixture.stop();
      void fixtureStop.catch(() => {});
    }
    if (mock && !mockStop) {
      mockStop = mock.stop();
      void mockStop.catch(() => {});
    }
  };
  const deliveryEvents = (runId: string) =>
    fixture!.records.filter(
      (entry: Observation) =>
        entry.kind === "witness" &&
        entry.data.phase === "gateway-message-sent" &&
        isRecord(entry.data.event) &&
        entry.data.event.runId === runId,
    );
  const spawned: Array<{ kind: "gateway" | "cli"; pid: number; at: number }> = [];
  report.processes = spawned;
  const expiry = setTimeout(
    () => stop.abort(new Error("sample operational deadline")),
    activeDeadline - Date.now(),
  );
  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
    return task;
  }
  try {
    work = (async () => {
      report.stage = "mock-start";
      report.stageStartedAt = performance.now();
      mock = await startQaMockOpenAiServer();
      report.mockOrigin = mock.baseUrl;
      if (servicesClosing) {
        stopOwnedServices();
      }
      stop.signal.throwIfAborted();
      report.stage = "fixture-start";
      report.stageStartedAt = performance.now();
      fixture = await startZalouserFixture({
        upstreamBaseUrl: mock.baseUrl,
        normalizePrompt: stripInboundMetadata,
        deadlineMs: activeDeadline,
      });
      report.fixtureOrigin = fixture.baseUrl;
      if (servicesClosing) {
        stopOwnedServices();
      }
      stop.signal.throwIfAborted();
      const observerDirectory = path.join(output, id + "-observer");
      report.stage = "observer-write";
      report.stageStartedAt = performance.now();
      await writeDeliveryObserver(observerDirectory, fixture.baseUrl, fixture.token);
      stop.signal.throwIfAborted();
      report.stage = "gateway-start";
      report.stageStartedAt = performance.now();
      const gateway = await owner.start({
        onProcessSpawn: (process) => {
          assert(spawned.length < 64);
          spawned.push({ ...process, at: performance.now() });
        },
        repoRoot: target.root,
        providerMode: "mock-openai",
        providerBaseUrl: fixture.providerBaseUrl + "/v1",
        forcedRuntime: "openclaw",
        runtimeSelection: "forced",
        controlUiEnabled: false,
        transportBaseUrl: fixture.baseUrl,
        transport: {
          requiredPluginIds: ["zalouser"],
          createGatewayConfig: () => ({
            channels: {
              zalouser: { enabled: true, profile: ACCOUNT, dmPolicy: "open", allowFrom: ["*"] },
            },
          }),
        },
        mutateConfig: (config) => {
          config.plugins = {
            ...config.plugins,
            allow: [...(config.plugins?.allow ?? []), OBSERVER_PLUGIN_ID],
            load: {
              ...config.plugins?.load,
              paths: [...(config.plugins?.load?.paths ?? []), observerDirectory],
            },
            entries: { ...config.plugins?.entries, [OBSERVER_PLUGIN_ID]: { enabled: true } },
          };
          return config;
        },
        command: { executablePath: process.execPath, cwd: target.root, argsPrefix: [target.entry] },
        runtimePreloads: [fixtureUrl.href],
        runtimeEnvPatch: {
          OPENCLAW_QA_ZALOUSER_FIXTURE_URL: fixture.baseUrl,
          OPENCLAW_QA_ZALOUSER_FIXTURE_TOKEN: fixture.token,
          OPENCLAW_QA_ZALOUSER_PROFILE: profiled ? "1" : "0",
          OPENCLAW_QA_ZALOUSER_RUNTIME_HASH: target.runtimeHash,
        },
      });
      report.stage = "gateway-start-returned";
      report.stageStartedAt = performance.now();
      report.gatewayStartup = { pid: gateway.pid, evidenceIdentity: gateway.evidenceIdentity };
      assert.equal(gateway.cliCommand?.executablePath, process.execPath);
      assert(gateway.cliCommand?.argsPrefix.includes(target.entry));
      assert.equal(gateway.runtimeEnv.OPENCLAW_QA_FORCE_RUNTIME, "openclaw");
      assert.equal(object(object(gateway.cfg.channels).zalouser).profile, ACCOUNT);
      const call = (
        method: string,
        args: Record<string, unknown>,
        cap = 10_000,
        expectFinal = true,
      ) => {
        stop.signal.throwIfAborted();
        return track(
          gateway.call(method, args, { deadlineMs: activeDeadline, timeoutMs: cap, expectFinal }),
        );
      };
      // Use the child's explicit roster, then confirm the running Gateway agrees
      // before requesting work under that agent's session namespace.
      report.stage = "agent-roster";
      report.stageStartedAt = performance.now();
      const configuredAgentIds = listAgentIds(gateway.cfg);
      assert.equal(configuredAgentIds.length, 1, "proof requires one configured agent");
      const agentId = string(configuredAgentIds[0]);
      assert(Object.hasOwn(gateway.cfg.agents?.entries ?? {}, agentId));
      const roster = object(await call("agents.list", {}));
      assert(Array.isArray(roster.agents));
      assert.equal(roster.agents.length, 1, "live proof roster must have one agent");
      const liveAgent = object(roster.agents[0]);
      report.agentSelection = {
        configuredId: diagnosticText(agentId, 96),
        liveId: diagnosticText(string(liveAgent.id), 96),
        defaultId: diagnosticText(string(roster.defaultId), 96),
      };
      assert.equal(liveAgent.id, agentId);
      assert.equal(roster.defaultId, agentId);
      assert.equal(roster.selectionRequired, false);
      assert.notEqual(liveAgent.status, "degraded");
      assert.equal(liveAgent.admissionRefusal, undefined);
      report.stage = "web.login.start";
      report.stageStartedAt = performance.now();
      const loginStart = await call("web.login.start", {
        channel: "zalouser",
        accountId: ACCOUNT,
        timeoutMs: 5_000,
      });
      report.loginStart = loginResultSummary(loginStart);
      report.stage = "web.login.wait";
      report.stageStartedAt = performance.now();
      const loginResult = await call("web.login.wait", {
        channel: "zalouser",
        accountId: ACCOUNT,
        timeoutMs: 5_000,
      });
      report.loginWait = loginResultSummary(loginResult);
      report.stage = "login-connected-assert";
      report.stageStartedAt = performance.now();
      const login = object(loginResult);
      assert.equal(login.connected, true);
      report.stage = "login-witness";
      report.stageStartedAt = performance.now();
      const loginWitness = await fixture.waitFor(
        (entry: Observation) => entry.kind === "witness" && entry.data.phase === "loginQR",
        activeDeadline,
        stop.signal,
      );
      function validateWitness(value: unknown, sdkMethod: "loginQR" | "sendMessage") {
        const witness = object(value);
        assert.equal(witness.pid, gateway.pid);
        assert.equal(witness.threadId, 0);
        assert.equal(witness.runtimeHash, target.runtimeHash);
        assert.equal(witness.runtimeRoot, target.runtimeRoot);
        assert.equal(witness.sdkSha256, target.sdkSha256);
        assert(Array.isArray(witness.caller) && witness.caller.length > 0);
        assert.equal(witness.sdkMethod, sdkMethod);
        assert.equal(
          witness.provenance,
          sdkMethod === "loginQR" ? "direct-callsite" : "sdk-method-entry",
        );
        if (sdkMethod === "sendMessage") {
          assert.equal(witness.phase, "sdk-request");
          assert.equal(witness.method, "POST");
          assert.equal(witness.path, "/api/message/sms");
        } else {
          assert.equal(witness.phase, "loginQR");
        }
        return witness;
      }
      report.stage = "login-witness-validate";
      report.stageStartedAt = performance.now();
      const execution = validateWitness(loginWitness.data, "loginQR");
      report.execution = {
        provenance: execution.provenance,
        sdkMethod: execution.sdkMethod,
        pid: execution.pid,
        threadId: execution.threadId,
        node: execution.node,
        sdkSha256: execution.sdkSha256,
        runtimeRoot: execution.runtimeRoot,
        caller: execution.caller,
      };
      async function deliver(text: string, label: string, observation: RpcResult) {
        const prompt = "Proof sample " + id + "-" + label + ". Reply exactly \x60" + text + "\x60.";
        observation.promptSha256 = hash(prompt);
        observation.sessionKey = buildAgentMainSessionKey({
          agentId,
          mainKey: "proof-" + id + "-" + label,
        });
        fixture!.armModel(prompt, text);
        observation.accepted = object(
          await call(
            "agent",
            {
              agentId,
              sessionKey: observation.sessionKey,
              message: prompt,
              deliver: true,
              replyChannel: "zalouser",
              replyTo: "user:200",
              replyAccountId: ACCOUNT,
              idempotencyKey: randomUUID(),
            },
            15_000,
            false,
          ),
        );
        observation.acceptedAt = performance.now();
        const runId = string(observation.accepted.runId);
        observation.terminal = object(
          await call("agent.wait", { runId, timeoutMs: 20_000 }, 25_000),
        );
        assert.equal(observation.terminal.status, "ok");
        const delivery = object(observation.terminal.terminalDelivery);
        assert.equal(delivery.status, "sent");
        assert.equal(delivery.resultCount, 1);
        observation.terminalAt = performance.now();
        return observation.terminalAt;
      }
      async function confirmGatewayDelivery(
        delivered: Observation,
        observation: RpcResult,
        deadline: number,
      ) {
        const expected = {
          runId: string(observation.accepted?.runId),
          sessionKey: string(observation.sessionKey),
          messageId: string(delivered.data.receipt),
        };
        const confirmed = await fixture!.waitFor(
          (entry: Observation) => deliveryEvents(expected.runId).includes(entry),
          deadline,
          stop.signal,
        );
        assert.equal(deliveryEvents(expected.runId).length, 1, "duplicate Gateway delivery events");
        const event = object(confirmed.data.event);
        const context = object(confirmed.data.context);
        assert.equal(event.success, true);
        assert.equal(event.error, undefined);
        assert.equal(event.messageId, expected.messageId);
        assert.equal(event.sessionKey, expected.sessionKey);
        assert.equal(context.runId, expected.runId);
        assert.equal(context.sessionKey, expected.sessionKey);
        assert.equal(context.channelId, "zalouser");
        assert.equal(context.accountId, ACCOUNT);
        assert.equal(confirmed.data.pid, gateway.pid);
        assert.equal(confirmed.data.threadId, 0);
        expectedDeliveries.push(expected);
        return confirmed;
      }
      const benignRpc: RpcResult = {};
      report.stage = "readiness-delivery";
      report.stageStartedAt = performance.now();
      await deliver(BENIGN, "readiness", benignRpc);
      report.stage = "readiness-sdk-receipt";
      report.stageStartedAt = performance.now();
      const benign = await fixture.waitFor(
        (entry: Observation) => entry.kind === "delivery",
        activeDeadline,
        stop.signal,
      );
      const benignParams = object(benign.data.params);
      assert.equal(benignParams.toid, "200");
      assert.equal(benignParams.message, "🦊x");
      assert.deepEqual(JSON.parse(string(benignParams.textProperties)), {
        styles: [{ start: 0, len: 3, st: "b" }],
        ver: 0,
      });
      const benignWitness = validateWitness(benign.data.witness, "sendMessage");
      report.stage = "readiness-gateway-receipt";
      report.stageStartedAt = performance.now();
      const benignConfirmed = await confirmGatewayDelivery(benign, benignRpc, activeDeadline);
      report.stage = "readiness-model";
      report.stageStartedAt = performance.now();
      const benignModel = await fixture.waitFor(
        (entry: Observation) =>
          entry.kind === "model" && entry.data.promptSha256 === benignRpc.promptSha256,
        activeDeadline,
        stop.signal,
      );
      assert.equal(benignModel.data.text, BENIGN);
      report.stage = "readiness-health";
      report.stageStartedAt = performance.now();
      await call("health", {}, 1_000);
      report.readiness = {
        connected: true,
        agent: benignRpc,
        wireReceipt: benign.data.receipt,
        sdkWitness: benignWitness,
        gatewayDelivery: benignConfirmed,
        verifiedModelOutput: benignModel,
      };
      if (profiled) {
        stop.signal.throwIfAborted();
        inspectorOpening = inspectorClient(
          string(execution.inspectorUrl),
          profileDeadline,
          stop.signal,
        );
        report.stage = "profile-open";
        report.stageStartedAt = performance.now();
        profiler = await inspectorOpening;
        stop.signal.throwIfAborted();
        report.stage = "profile-enable";
        report.stageStartedAt = performance.now();
        await profiler.post("Profiler.enable");
        report.stage = "profile-start";
        report.stageStartedAt = performance.now();
        await profiler.post("Profiler.start");
        profileStarted = true;
      }
      report.stage = "stress";
      report.stageStartedAt = performance.now();
      const marker = fixture.records.length;
      observing = true;
      healthTask = (async () => {
        while (!stop.signal.aborted && health.length < 4096) {
          if (!observing) {
            break;
          }
          const start = performance.now();
          let ok = true;
          let error: string | undefined;
          try {
            await call("health", {}, 500);
          } catch (cause) {
            ok = false;
            error = String(cause);
          }
          health.push({ start, end: performance.now(), ok, error });
          if (observing) {
            await sleep(50, undefined, { signal: stop.signal }).catch(() => {});
          }
        }
      })();
      const agent: RpcResult = {};
      const completion = track(
        deliver(STRESS, "stress", agent).catch((error: unknown) => {
          agent.error = String(error);
          throw error;
        }),
      );
      void completion.catch(() => {});
      report.agent = agent;
      report.health = health;
      const forwarded = await fixture.waitFor(
        (entry: Observation, index: number) =>
          index >= marker &&
          entry.kind === "model-start" &&
          entry.data.promptSha256 === agent.promptSha256,
        activeDeadline,
        stop.signal,
      );
      report.providerStart = forwarded;
      const deadline = Math.min(
        activeDeadline,
        Date.now() + Math.max(0, 2_000 - (performance.now() - forwarded.at)),
      );
      let replyWindowEnd = forwarded.at + 2_000;
      let turnEnd: number;
      try {
        try {
          const delivered = await fixture.waitFor(
            (entry: Observation, index: number) => index >= marker && entry.kind === "delivery",
            deadline,
            stop.signal,
          );
          const replyMs = delivered.at - forwarded.at;
          assert(replyMs >= 0, "SDK delivery preceded the first forwarded provider byte");
          const params = object(delivered.data.params);
          assert.equal(params.toid, "200");
          assert.equal(params.message, "probe\n\nx");
          assert.deepEqual(JSON.parse(string(params.textProperties)), {
            styles: [{ start: 7, len: 1, st: "ind_50" }],
            ver: 0,
          });
          report.sdkWitness = validateWitness(delivered.data.witness, "sendMessage");
          report.wireReceipt = delivered.data.receipt;
          report.arrivalMs = replyMs;
          if (replyMs <= 2_000) {
            const terminalAt = await observeUntil(completion, deadline, "Gateway terminal");
            const confirmed = await confirmGatewayDelivery(delivered, agent, deadline);
            turnEnd = Math.max(terminalAt, confirmed.at);
            report.gatewayDelivery = confirmed;
            const completionMs = turnEnd - forwarded.at;
            assert(completionMs >= 0, "Gateway terminal preceded the provider origin");
            if (completionMs <= 2_000) {
              report.outcome = "completed";
              report.completionMs = completionMs;
              replyWindowEnd = turnEnd;
            } else {
              assert.equal(
                side,
                "baseline",
                "candidate Gateway/SDK completion exceeded the recorded 2s bound",
              );
              report.outcome = "censored-at-2s";
              report.observedLateCompletionMs = completionMs;
            }
          } else {
            assert.equal(side, "baseline", "candidate SDK delivery exceeded the recorded 2s bound");
            report.outcome = "censored-at-2s";
            report.observedLateReplyMs = replyMs;
            turnEnd = performance.now();
          }
        } catch (error) {
          if (
            !isRecord(error) ||
            !["FIXTURE_TIMEOUT", "OBSERVATION_DEADLINE"].includes(String(error.code)) ||
            agent.error ||
            side !== "baseline"
          ) {
            throw error;
          }
          turnEnd = performance.now();
          report.outcome = "censored-at-2s";
        }
        const model = await fixture.waitFor(
          (entry: Observation, index: number) =>
            index >= marker &&
            entry.kind === "model" &&
            entry.data.promptSha256 === agent.promptSha256,
          activeDeadline,
          stop.signal,
        );
        assert.equal(model.data.text, STRESS);
        assert.equal(model.data.firstForwardedAt, forwarded.at);
        assert.equal(model.data.promptSha256, forwarded.data.promptSha256);
        report.verifiedModelOutput = model;
      } finally {
        observing = false;
        await healthTask;
        healthTask = undefined;
      }
      assert(health.length > 0);
      const acceptedAt = number(agent.acceptedAt);
      const wholeTurn = health.filter((probe) => probe.start < turnEnd! && probe.end > acceptedAt);
      assert(
        wholeTurn.length > 0,
        "health overlap with the observed agent turn was not established",
      );
      if (side === "candidate") {
        assert(wholeTurn.every((probe) => probe.ok));
      }
      const replyWindow = health.filter(
        (probe) => probe.start < replyWindowEnd && probe.end > forwarded.at,
      );
      report.healthObservation = {
        scope: "agent-acceptance-received to confirmed delivery or censor observation",
        wholeTurn: {
          start: acceptedAt,
          end: turnEnd!,
          probes: wholeTurn.length,
          healthy: wholeTurn.filter((probe) => probe.ok).length,
        },
        replyWindow: {
          scope: "first forwarded provider byte to completion or 2s censor",
          start: forwarded.at,
          end: replyWindowEnd,
          probes: replyWindow.length,
          healthy: replyWindow.filter((probe) => probe.ok).length,
          overlapObserved: replyWindow.length > 0,
        },
      };
    })();
    void work.then(
      () => {
        workSettled = true;
      },
      () => {
        workSettled = true;
      },
    );
    await observeUntil(work, activeDeadline, "sample work");
  } catch (error) {
    report.failureStage = { name: report.stage, startedAt: report.stageStartedAt };
    recordFailure("sample work", error);
    snapshotObservations("observationsBeforeCleanup");
  } finally {
    observing = false;
    stop.abort(new Error("sample work complete or cut off"));
    clearTimeout(expiry);
    let cleanupUnknown = false;
    let persisted = false;
    const persist = (phase: string) => {
      report.phase = phase;
      report.errors = errors;
      // Flush the pending disposition before any cleanup await. An observer
      // timeout cannot turn a still-running native cleanup into success.
      writeFileSync(path.join(output, id + ".json"), JSON.stringify(report, null, 2) + "\n", {
        flag: persisted ? "w" : "wx",
        mode: 0o600,
        flush: true,
      });
      persisted = true;
    };
    try {
      persist("cleanup-pending");
    } catch (error) {
      recordFailure("pending record", error);
    }
    if (inspectorOpening) {
      try {
        profiler = await observeUntil(
          inspectorOpening,
          profileDeadline,
          "inspector acquisition join",
        );
      } catch (error) {
        cleanupUnknown = true;
        recordFailure("inspector acquisition", error);
      }
    }
    if (profiler) {
      try {
        if (profileStarted) {
          const reply = object(
            await observeUntil(profiler.post("Profiler.stop"), profileDeadline, "profile flush"),
          );
          const profile = object(reply.profile);
          const bytes = JSON.stringify(profile);
          const filename = id + ".cpuprofile";
          const savedProfile = { file: filename, sha256: hash(bytes) };
          report.profile = savedProfile;
          profileWrite = writeFile(path.join(output, filename), bytes, {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
          void profileWrite.then(
            () => {
              profileWriteSettled = true;
            },
            () => {
              profileWriteSettled = true;
            },
          );
          let profileSaved = false;
          try {
            await observeUntil(profileWrite, profileDeadline, "profile persistence");
            profileSaved = true;
          } catch (error) {
            cleanupUnknown = true;
            recordFailure("profile", error);
          }
          if (profileSaved) {
            const witness = fixture?.records.find((r: Observation) => r.kind === "witness");
            assert(witness);
            report.profile = {
              ...savedProfile,
              ...(await observeUntil(
                profileBinding(
                  profile,
                  target,
                  string(witness.data.runtimeRoot),
                  side === "baseline",
                ),
                profileDeadline,
                "profile attribution",
              )),
            };
          }
        }
      } catch (error) {
        if (profileWrite && !profileWriteSettled) {
          cleanupUnknown = true;
        }
        recordFailure("profile", error);
      }
      try {
        await observeUntil(profiler.close(), profileDeadline, "inspector close");
      } catch (error) {
        cleanupUnknown = true;
        recordFailure("inspector close unconfirmed", error);
      }
    }
    let nativeStopped = false;
    try {
      const result = await observeUntil(owner.stop(), sampleDeadline, "native Gateway cleanup");
      report.cleanup = result;
      nativeStopped = result.process === "confirmed-stopped" || result.process === "never-spawned";
      assert(nativeStopped);
      assert.deepEqual(result.errors, []);
    } catch (error) {
      cleanupUnknown = true;
      recordFailure("Gateway cleanup unconfirmed", error);
    }
    if (nativeStopped) {
      try {
        await observeUntil(
          Promise.allSettled([
            ...pending,
            ...(work ? [work] : []),
            ...(healthTask ? [healthTask] : []),
            ...(inspectorOpening ? [inspectorOpening] : []),
            ...(profileWrite ? [profileWrite] : []),
          ]),
          sampleDeadline,
          "work, acquisition, write and probe join",
        );
      } catch (error) {
        cleanupUnknown = true;
        recordFailure("work join unconfirmed", error);
      }
    }
    // A late acquisition sees servicesClosing and starts the same idempotent
    // shutdown. Join our servers even when the native child's state is unknown.
    stopOwnedServices();
    try {
      const settled = await observeUntil(
        Promise.allSettled([
          ...(fixtureStop ? [fixtureStop] : []),
          ...(mockStop ? [mockStop] : []),
        ]),
        sampleDeadline,
        "owned HTTP server cleanup",
      );
      const failedStop = settled.find((result) => result.status === "rejected");
      if (failedStop?.status === "rejected") {
        cleanupUnknown = true;
        recordFailure("owned HTTP cleanup unconfirmed", failedStop.reason);
      } else {
        for (const expected of expectedDeliveries) {
          assert.equal(
            deliveryEvents(expected.runId).length,
            1,
            "late duplicate Gateway delivery event",
          );
        }
        report.serviceCleanup = {
          fixture: fixtureStop ? "closed" : "not-acquired",
          mock: mockStop ? "closed" : "not-acquired",
          lateAcquisitionPossible: !workSettled,
        };
      }
    } catch (error) {
      cleanupUnknown = true;
      recordFailure("owned HTTP cleanup unconfirmed", error);
    }
    report.cleanupUnknown = cleanupUnknown;
    report.resourceDisposition = cleanupUnknown
      ? "retain unknown resources; outer command owner must reconcile"
      : "settled";
    snapshotObservations("observationsAfterCleanup");
    persist(cleanupUnknown ? "cleanup-unconfirmed" : "settled");
  }
  assert.equal(errors.length, 0, "sample failed; inspect retained partial record " + id);
  return report;
}

const results: Record<string, unknown>[] = [];
try {
  for (let i = 1; i <= 5; i++) {
    results.push(await sample("baseline", baseline, i, false));
    results.push(await sample("candidate", candidate, i, false));
  }
  results.push(await sample("baseline", baseline, 1, true));
  results.push(await sample("candidate", candidate, 1, true));
  const [finalBaseline, finalCandidate] = await observeUntil(
    Promise.all([identity(baseline.root, baseline.sha), identity(candidate.root, candidate.sha)]),
    commandDeadline,
    "final source/artifact readback",
  );
  assert.deepEqual(finalBaseline, baseline);
  assert.deepEqual(finalCandidate, candidate);
  console.log(
    JSON.stringify(
      {
        kind: "zalouser-real-gateway-proof",
        status: "complete",
        node: process.versions.node,
        baseline: { sha: baseline.sha, tree: baseline.tree },
        candidate: { sha: candidate.sha, tree: candidate.tree },
        finalSourceAndArtifactReadback: "unchanged",
        results,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.log(
    JSON.stringify(
      {
        kind: "zalouser-real-gateway-proof",
        status: "incomplete",
        node: process.versions.node,
        error: String(error),
        results,
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
}
