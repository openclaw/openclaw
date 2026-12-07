// Run from the checkout with an isolated OPENCLAW_STATE_DIR:
// node --import ./scripts/tsx.mjs scripts/perf/worker-launch-frame-measure.mjs
// --baseline-resources <base resources.ts> --baseline-payload <base worker-turn-payload.ts>
// --baseline-adapter <base node-launch-adapter.ts> compares launch sizing work.
// Acceptance for preparation changes: identical artifacts/prompt/frame and lower warm
// median/p95 assembly and CPU; no repeated first-fit preparation. Five AB/BA pairs.
// Wire changes additionally report frame bytes and injected transit. First use stays separate.
// This exercises real resource preparation, launch fitting and node frame serialization.
// It does not reproduce Gateway dispatch/admission or a real proxy/network connection.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "baseline-resources": { type: "string" },
    "baseline-payload": { type: "string" },
    "frame-output": { type: "string" },
    "baseline-adapter": { type: "string" },
    "plan-output": { type: "string" },
    "bytes-per-second": { type: "string", default: "1000000" },
    "one-way-ms": { type: "string", default: "85" },
  },
});
assert(process.env.OPENCLAW_STATE_DIR, "Use an isolated OPENCLAW_STATE_DIR");
const bandwidth = Number(values["bytes-per-second"]);
const latencyMs = Number(values["one-way-ms"]);
assert(Number.isFinite(bandwidth) && bandwidth > 0 && Number.isFinite(latencyMs) && latencyMs >= 0);
const source = (relative) => pathToFileURL(path.resolve(relative)).href;
const baselineSources = new Map(
  [
    [
      source("src/skills/runtime/resources.ts") + "?launchFrameBaseline",
      values["baseline-resources"],
    ],
    [
      source("src/gateway/worker-environments/worker-turn-payload.ts") + "?launchFrameBaseline",
      values["baseline-payload"],
    ],
    [
      source("src/gateway/worker-environments/node-launch-adapter.ts") + "?launchFrameBaseline",
      values["baseline-adapter"],
    ],
  ]
    .filter(([, file]) => file)
    .map(([url, file]) => [url, fs.readFileSync(file, "utf8")]),
);
registerHooks({
  load(url, context, nextLoad) {
    const text = baselineSources.get(url);
    return text === undefined
      ? nextLoad(url, context)
      : {
          format: "module",
          source: stripTypeScriptTypes(text, { mode: "transform" }),
          shortCircuit: true,
        };
  },
});
const { loadSkillRootRecords } = await import(source("src/skills/loading/skill-root-loader.ts"));
const { formatSkillsForPromptCore } = await import(source("src/skills/loading/skill-contract.ts"));
const { buildAgentSystemPrompt } = await import(source("src/agents/system-prompt.ts"));
const { createWorkerPlacementTools } = await import(source("src/worker/worker-placement-tools.ts"));
const { prepareSkillBundle } = await import(source("src/skills/library/bundle.ts"));
const { parseWorkerLaunchPlan } = await import(source("src/worker/launch-descriptor.ts"));
const { testWorkerDescriptor } = await import(
  source("src/node-host/node-worker-supervisor.test-support.ts")
);
const candidateAdapter = await import(
  source("src/gateway/worker-environments/node-launch-adapter.ts")
);
const { buildNodeInvokeRequest, serializeNodeEvent } = await import(
  source("src/gateway/node-invoke-request.ts")
);
const { createOperationalRunInstanceRef, prepareAgentRunAdmission } = await import(
  source("src/agents/admitted-run-context.ts")
);
const candidateResources = await import(source("src/skills/runtime/resources.ts"));
const candidatePayload = await import(
  source("src/gateway/worker-environments/worker-turn-payload.ts")
);
const baselineResources = values["baseline-resources"]
  ? await import(source("src/skills/runtime/resources.ts") + "?launchFrameBaseline")
  : candidateResources;
const baselinePayload = values["baseline-payload"]
  ? await import(
      source("src/gateway/worker-environments/worker-turn-payload.ts") + "?launchFrameBaseline"
    )
  : candidatePayload;
const baselineAdapter = values["baseline-adapter"]
  ? await import(
      source("src/gateway/worker-environments/node-launch-adapter.ts") + "?launchFrameBaseline"
    )
  : candidateAdapter;
const skills = loadSkillRootRecords({
  dir: path.resolve("skills"),
  source: "openclaw-bundled",
  rejectHardlinks: false,
}).map(({ skill }) => skill);
const contextFiles = [{ path: "AGENTS.md", content: fs.readFileSync("AGENTS.md", "utf8") }];
const snapshot = {
  prompt: formatSkillsForPromptCore(skills),
  skills: skills.map(({ name }) => ({ name })),
  resolvedSkills: skills,
};
const operationalRunInstance = createOperationalRunInstanceRef("launch-frame-measure");
const admission = prepareAgentRunAdmission({
  cfg: {},
  operationalRunInstance,
  facts: {
    runId: operationalRunInstance.runId,
    agentId: "main",
    ingress: { kind: "worker", boundary: "launch-frame-measure", state: "present" },
  },
});
await admission.admit("embedded");
const input = (plan) => ({
  environmentSession: 1,
  launchId: plan.assignment.turnId,
  gatewayNamespace: "synthetic-gateway",
  expectedBundleHash: plan.admission.handshake.bundleHash,
  placementGeneration: 1,
  descriptor: plan,
});
const frame = (plan) =>
  serializeNodeEvent(
    "node.invoke.request",
    buildNodeInvokeRequest({
      id: "00000000-0000-4000-8000-000000000000",
      nodeId: "synthetic-node",
      command: "worker.launch.v1",
      params: input(plan),
      timeoutMs: 60000,
      idempotencyKey: plan.assignment.turnId,
    }),
  );
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
function composition(plan) {
  const total = Buffer.byteLength(frame(plan));
  return {
    frame: total,
    admission: bytes(plan.admission),
    assignment: Object.fromEntries(
      Object.entries(plan.assignment).map(([key, value]) => [key, bytes(value)]),
    ),
    envelopeAndEscaping: total - bytes(plan),
    resourceFiles: plan.assignment.skillResources.skills.flatMap(({ name, files }) =>
      files.map((file) => ({
        skill: name,
        path: file.path,
        encoding: file.encoding ?? "utf8",
        bytes: bytes(file),
        decodedBytes: Buffer.byteLength(file.content, file.encoding ?? "utf8"),
      })),
    ),
  };
}
async function sample(resources, payload, adapter) {
  const start = performance.now();
  const cpuStart = process.cpuUsage();
  const tools = createWorkerPlacementTools({
    policy: {
      workspaceOnly: true,
      readOnly: false,
      applyPatchEnabled: true,
      applyPatchWorkspaceOnly: true,
      imageSanitization: {},
    },
    cwd: "/workspace/project",
    containmentRoot: "/workspace/project",
    execAuthority: { host: "gateway", security: "full", ask: "off" },
    agentId: "main",
    sessionKey: "agent:main:launch-frame-measure",
    sessionId: "launch-frame-measure",
    runId: operationalRunInstance.runId,
  });
  const toolNames = tools.map((tool) => tool.name);
  const toolAssemblyMs = performance.now() - start;
  const promptStart = performance.now();
  const systemPrompt = buildAgentSystemPrompt({
    workspaceDir: "/workspace/project",
    toolNames,
    contextFiles,
    skillsPrompt: snapshot.prompt,
    workerPlacement: true,
  });
  const promptMs = performance.now() - promptStart;
  const resourceStart = performance.now();
  const delivery = await resources.prepareSkillResourceDelivery(snapshot, () => {});
  const resourceMs = performance.now() - resourceStart;
  let builds = 0,
    measurements = 0;
  const fitStart = performance.now();
  const result = await payload.fitLaunchDescriptorWithRuntimeIdentity({
    runtimeIdentity: {
      agentId: "main",
      sessionKey: "agent:main:launch-frame-measure",
      operationalRunInstance,
    },
    messages: [],
    build: (token, initialMessages) => {
      builds++;
      const plan = testWorkerDescriptor(
        "/workspace/project",
        "Inspect the checkout and run the focused checks.",
        "00000000-0000-4000-8000-000000000001",
      );
      Object.assign(plan.assignment, {
        runId: operationalRunInstance.runId,
        operationalRunInstance,
        agentRuntimeIdentityToken: token,
        systemPrompt,
        initialMessages,
        skillResources: delivery,
        toolAuthority: {
          allowedToolNames: toolNames,
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      });
      return parseWorkerLaunchPlan(plan);
    },
    measure: (plan) => {
      measurements++;
      return adapter.measureNodeWorkerLaunchBytes("synthetic-node", input(plan));
    },
  });
  assert.equal(result.kind, "launch");
  const fitMs = performance.now() - fitStart;
  const serializeStart = performance.now();
  const wire = frame(result.plan);
  const serializeMs = performance.now() - serializeStart;
  const assemblyMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  // Inject a byte-clock sink: deterministic network service time, no timers/sleeps.
  let transitMs = latencyMs;
  const wireBytes = Buffer.from(wire);
  for (let offset = 0; offset < wireBytes.length; offset += 16384) {
    transitMs += (wireBytes.subarray(offset, offset + 16384).byteLength * 1000) / bandwidth;
  }
  return {
    plan: result.plan,
    toolAssemblyMs,
    promptMs,
    resourceMs,
    fitMs,
    serializeMs,
    assemblyMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    transitMs,
    frameBytes: Buffer.byteLength(wire),
    builds,
    measurements,
  };
}
function summary(samples) {
  return Object.fromEntries(
    [
      "toolAssemblyMs",
      "promptMs",
      "resourceMs",
      "fitMs",
      "serializeMs",
      "assemblyMs",
      "cpuMs",
      "transitMs",
      "frameBytes",
      "builds",
      "measurements",
    ].map((key) => {
      const sorted = samples.map((entry) => entry[key]).toSorted((a, b) => a - b);
      return [key, { median: sorted[2], p95: sorted[4], min: sorted[0] }];
    }),
  );
}
try {
  const firstUse = {
    baseline: await sample(baselineResources, baselinePayload, baselineAdapter),
    candidate: await sample(candidateResources, candidatePayload, candidateAdapter),
  };
  if (values["frame-output"]) {
    fs.writeFileSync(values["frame-output"], frame(firstUse.candidate.plan));
  }
  const sides = { baseline: [], candidate: [] };
  for (let index = 0; index < 5; index++) {
    for (const side of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      sides[side].push(
        await sample(
          side === "baseline" ? baselineResources : candidateResources,
          side === "baseline" ? baselinePayload : candidatePayload,
          side === "baseline" ? baselineAdapter : candidateAdapter,
        ),
      );
    }
  }
  const artifact = (plan) =>
    plan.assignment.skillResources.skills.map(({ files, ...skill }) => ({
      ...skill,
      bundle: prepareSkillBundle(files),
    }));
  assert.deepEqual(artifact(sides.baseline[0].plan), artifact(sides.candidate[0].plan));
  assert.equal(
    sides.baseline[0].plan.assignment.systemPrompt,
    sides.candidate[0].plan.assignment.systemPrompt,
  );
  const times = ({ plan: _plan, ...rest }) => rest;
  if (values["plan-output"]) {
    fs.writeFileSync(values["plan-output"], JSON.stringify(sides.candidate[0].plan));
  }
  console.log(
    JSON.stringify(
      {
        scope:
          "synthetic first turn with all shipped skills and real coding-tool constructors, prompt renderer, resource preparation, identity mint, fitting and serializers; injected byte-clock transit, no live Gateway/network",
        node: process.version,
        load: loadavg(),
        bandwidth,
        latencyMs,
        skills: skills.length,
        firstUse: Object.fromEntries(
          Object.entries(firstUse).map(([key, value]) => [key, times(value)]),
        ),
        baseline: summary(sides.baseline),
        candidate: summary(sides.candidate),
        samples: Object.fromEntries(
          Object.entries(sides).map(([side, samples]) => [side, samples.map(times)]),
        ),
        composition: {
          baseline: composition(sides.baseline[0].plan),
          candidate: composition(sides.candidate[0].plan),
        },
      },
      null,
      2,
    ),
  );
} finally {
  admission.close();
}
