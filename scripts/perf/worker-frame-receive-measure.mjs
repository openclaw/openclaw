// Reconstructed frames, never production credentials. Run from the checkout:
// OPENCLAW_STATE_DIR=<isolated> node --import ./scripts/tsx.mjs \
//   scripts/perf/worker-frame-receive-measure.mjs --launch <launch.json> \
//   --hello <hello.json> --baseline-supervisor <git-show baseline supervisor.ts>
// Repeat with --cpu-duty 0.333 for a task-owned 10ms-on/20ms-off CPU quota.
// Acceptance: identical decoded launch/hash and hello; five alternating AB/BA warm
// batches plus first use; launch admission improves, unchanged receive paths hold.
// This measures local decode/validation and the real supervisor prefix up to its
// existing workspace-admission boundary. It excludes tunnel, ws scheduling, DB,
// child startup and logging I/O. No remote latency claim follows from this script.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { constants, deflateRawSync, inflateRawSync } from "node:zlib";

const { values } = parseArgs({
  options: {
    launch: { type: "string" },
    hello: { type: "string" },
    "baseline-supervisor": { type: "string" },
    "cpu-duty": { type: "string", default: "1" },
    reconstruct: { type: "boolean", default: false },
    child: { type: "boolean", default: false },
  },
});
assert(process.env.OPENCLAW_STATE_DIR, "Use an isolated OPENCLAW_STATE_DIR");
const duty = Number(values["cpu-duty"]);
assert(duty === 1 || Math.abs(duty - 1 / 3) < 0.001, "CPU duty must be 1 or 0.333");
if (duty < 1 && !values.child) {
  const child = fork(fileURLToPath(import.meta.url), [...process.argv.slice(2), "--child"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let timer;
  const resume = () => {
    child.kill("SIGCONT");
  };
  const stop = () => {
    child.kill("SIGSTOP");
    timer = setTimeout(() => {
      resume();
      timer = setTimeout(stop, 10);
    }, 20);
  };
  child.on("message", (message) => {
    if (message === "ready") {
      timer = setTimeout(stop, 10);
      child.send("run");
    }
    if (message === "done") {
      clearTimeout(timer);
      resume();
    }
  });
  const cleanup = () => {
    clearTimeout(timer);
    resume();
    child.kill("SIGTERM");
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  const childExitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (signal) {
        reject(new Error(`measurement child exited with ${signal}`));
      } else {
        resolve(code ?? 1);
      }
    });
  });
  process.exitCode = childExitCode;
} else {
  const source = (p) => pathToFileURL(path.resolve(p)).href;
  const baselineUrl = source("src/node-host/node-worker-supervisor.ts") + "?frameBaseline";
  assert(values["baseline-supervisor"]);
  if (values.reconstruct) {
    assert(!values.launch && !values.hello, "Choose captured frames or reconstruction");
    fs.mkdirSync(process.env.OPENCLAW_STATE_DIR, { recursive: true });
    values.launch = path.join(process.env.OPENCLAW_STATE_DIR, "launch.json");
    values.hello = path.join(process.env.OPENCLAW_STATE_DIR, "hello.json");
    const generator = fork(
      path.resolve("scripts/perf/worker-launch-frame-measure.mjs"),
      ["--frame-output", values.launch],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    assert.equal(
      await new Promise((resolve, reject) => {
        generator.once("error", reject);
        generator.once("exit", resolve);
      }),
      0,
    );
    const { createOpenClawCodingToolsInternalAsync } = await import(
      source("src/agents/agent-tools.async.ts")
    );
    const { projectAgentToolDefinition } = await import(
      source("src/agents/prepared-tool-definition.ts")
    );
    const { prepareAgentToolSurfacePresentation } = await import(
      source("src/agents/tool-surface-model-plan.ts")
    );
    const { prepareCoreToolPolicy } = await import(source("src/agents/prepared-tool-surface.ts"));
    const { buildWorkerHello } = await import(
      source("src/gateway/server/ws-connection/worker-connection-frames.ts")
    );
    const { WORKER_PROTOCOL_FEATURES } = await import(
      source("packages/gateway-protocol/src/schema/worker-admission.ts")
    );
    const { createWorkerConnectionIdentity } = await import(
      source("src/gateway/worker-environments/connection-identity.test-support.ts")
    );
    const config = {
      plugins: { enabled: false },
      tools: { exec: { host: "gateway", mode: "full" } },
    };
    const tools = await createOpenClawCodingToolsInternalAsync({
      config,
      workspaceDir: process.env.OPENCLAW_STATE_DIR,
      agentId: "main",
      sessionKey: "agent:main:frame-measure",
      sessionId: "frame-measure",
      wrapBeforeToolCallHook: false,
      unverifiedExecutionPolicy: true,
    });
    const identity = createWorkerConnectionIdentity(null, {
      sessionId: "synthetic-session",
      runId: "synthetic-run",
      protocolFeatures: WORKER_PROTOCOL_FEATURES,
    });
    fs.writeFileSync(
      values.hello,
      JSON.stringify({
        type: "res",
        id: "synthetic-hello",
        ok: true,
        payload: {
          ...buildWorkerHello(identity),
          toolSurface: {
            generation: "synthetic-generation",
            presentation: prepareAgentToolSurfacePresentation({
              config: {},
              toolsEnabled: true,
              forceDirectMessageTool: false,
            }),
            policy: prepareCoreToolPolicy({ config: {} }),
            tools: tools.map((tool, index) => ({
              id: String(index),
              execution: "gateway",
              definition: { ...projectAgentToolDefinition(tool), outputSchema: tool.outputSchema },
            })),
          },
        },
      }),
    );
  }
  assert(values.launch && values.hello, "Pass --launch and --hello or --reconstruct");
  const baseline = fs.readFileSync(values["baseline-supervisor"], "utf8");
  registerHooks({
    load(url, context, nextLoad) {
      return url === baselineUrl
        ? { format: "module", source: stripTypeScriptTypes(baseline), shortCircuit: true }
        : nextLoad(url, context);
    },
  });
  const protocol = await import(source("src/worker/node-supervisor-protocol.ts"));
  const { coerceNodeInvokePayload } = await import(source("src/node-host/invoke-payload.ts"));
  const { isGatewayEventFrame } = await import(
    source("packages/gateway-protocol/src/frame-guards.ts")
  );
  const { validateWorkerAdmissionResponseFrame: validateHello } = await import(
    source("packages/gateway-protocol/src/worker-response-validators.ts")
  );
  const { createNodeWorkerSupervisor } = await import(
    source("src/node-host/node-worker-supervisor.ts")
  );
  const { createNodeWorkerSupervisor: createBaseline } = await import(baselineUrl);
  const launch = fs.readFileSync(values.launch);
  const hello = fs.readFileSync(values.hello);
  const lf = JSON.parse(launch.toString());
  const hf = JSON.parse(hello.toString());
  const input = protocol.parseNodeWorkerLaunchInput(lf.payload.paramsJSON);
  assert(validateHello(hf), JSON.stringify(validateHello.errors));
  const packed = Object.fromEntries(
    [
      ["launch", launch],
      ["hello", hello],
    ].map(([key, bytes]) => [
      key,
      deflateRawSync(bytes, { level: 1, windowBits: 15, finishFlush: constants.Z_SYNC_FLUSH }),
    ]),
  );
  const endpoint = {
    kind: "unix",
    socketPath: path.join(process.env.OPENCLAW_STATE_DIR, "unused.sock"),
  };
  const boundary = new Error("measurement reached workspace admission");
  const admitted = [];
  const options = {
    env: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR },
    workspace: {
      processes: {
        captureAdmission(binding) {
          admitted.push(binding);
          return () => {
            throw boundary;
          };
        },
      },
    },
  };
  const supervisors = {
    baseline: createBaseline(options),
    candidate: createNodeWorkerSupervisor(options),
  };
  const nodeReceive = () => {
    const frame = JSON.parse(launch.toString());
    assert(isGatewayEventFrame(frame));
    const request = coerceNodeInvokePayload(frame.payload);
    assert(request);
    return request;
  };
  const helloReceive = () => {
    const frame = JSON.parse(hello.toString());
    assert(validateHello(frame));
    return frame;
  };
  const prefix = async (side) => {
    const request = nodeReceive();
    const decoded = protocol.parseNodeWorkerLaunchInput(request.paramsJSON);
    try {
      await supervisors[side].launch(decoded, endpoint);
    } catch (error) {
      if (error !== boundary) {
        throw error;
      }
      return decoded;
    }
    throw new Error("measurement did not reach the workspace boundary");
  };
  // Both implementations must preserve the same admitted environment and input.
  const original = structuredClone(input);
  const baselineInput = await prefix("baseline");
  const candidateInput = await prefix("candidate");
  assert.deepEqual(baselineInput, candidateInput);
  assert.equal(
    protocol.nodeWorkerPlanHash(baselineInput),
    protocol.nodeWorkerPlanHash(candidateInput),
  );
  assert.deepEqual(admitted[0], admitted[1]);
  assert.deepEqual(input, original);
  admitted.length = 0;
  const stages = {
    nodeReceive,
    helloReceive,
    launchInflate: () => inflateRawSync(packed.launch, { finishFlush: constants.Z_SYNC_FLUSH }),
    helloInflate: () => inflateRawSync(packed.hello, { finishFlush: constants.Z_SYNC_FLUSH }),
    launchOuterParse: () => JSON.parse(launch.toString()),
    paramsParse: () => JSON.parse(lf.payload.paramsJSON),
    launchValidate: () => protocol.validateNodeWorkerLaunchInput(input),
    launchClone: () => structuredClone(input),
    launchHash: () => protocol.nodeWorkerPlanHash(input),
    helloParse: () => JSON.parse(hello.toString()),
    helloValidate: () => validateHello(hf),
    baseline: () => prefix("baseline"),
    candidate: () => prefix("candidate"),
  };
  if (values.child) {
    await new Promise((resolve) => {
      process.once("message", resolve);
      process.send("ready");
    });
  }
  const sample = async (fn, count) => {
    const cpu = process.threadCpuUsage();
    const start = performance.now();
    for (let index = 0; index < count; index++) {
      await fn();
    }
    const wallMs = performance.now() - start;
    const used = process.threadCpuUsage(cpu);
    return { wallMs: wallMs / count, threadCpuMs: (used.user + used.system) / 1000 / count };
  };
  const summarize = (rows) =>
    Object.fromEntries(
      ["wallMs", "threadCpuMs"].map((key) => {
        const sorted = rows.map((row) => row[key]).toSorted((a, b) => a - b);
        return [
          key,
          { median: sorted[Math.floor(sorted.length / 2)], p95: sorted.at(-1), min: sorted[0] },
        ];
      }),
    );
  const firstUse = {};
  for (const side of ["baseline", "candidate"]) {
    firstUse[side] = await sample(stages[side], 1);
  }
  const samples = Object.fromEntries(Object.keys(stages).map((name) => [name, []]));
  // Long batches amortize quota granularity; p95 is across batch means, not frames.
  for (let index = 0; index < 5; index++) {
    for (const name of Object.keys(stages).filter(
      (stage) => !["baseline", "candidate"].includes(stage),
    )) {
      samples[name].push(await sample(stages[name], 200));
    }
    for (const side of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      samples[side].push(await sample(stages[side], 200));
    }
    admitted.length = 0;
  }
  if (values.child) {
    process.send("done");
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        load: loadavg(),
        cpuDuty: duty,
        scope:
          "Reconstructed payloads; local receive decoding and real supervisor prefix through workspace admission; no live tunnel or DB",
        bytes: { launch: launch.length, hello: hello.length },
        batchSize: 200,
        batches: 5,
        firstTimedAfterFixtureChecks: firstUse,
        samples: Object.fromEntries(
          Object.entries(samples).map(([name, rows]) => [name, summarize(rows)]),
        ),
      },
      null,
      2,
    ),
  );
  process.disconnect?.();
}
