// Run from the checkout with an isolated OPENCLAW_STATE_DIR:
// node --import ./scripts/tsx.mjs scripts/perf/worker-launch-frame-measure.mjs
// --baseline-resources <base resources.ts> --baseline-payload <base worker-turn-payload.ts>
// Acceptance: same decoded artifacts and prompt, smaller frame and injected transit;
// no repeated first-fit preparation. Five warm AB/BA pairs after ordered first-use samples.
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
          source: stripTypeScriptTypes(text),
          shortCircuit: true,
        };
  },
});
const { loadSkillRootRecords } = await import(source("src/skills/loading/skill-root-loader.ts"));
const { formatSkillsForPromptCore } = await import(source("src/skills/loading/skill-contract.ts"));
const { prepareSkillBundle } = await import(source("src/skills/library/bundle.ts"));
const { parseWorkerLaunchPlan } = await import(source("src/worker/launch-descriptor.ts"));
const { testWorkerDescriptor } = await import(
  source("src/node-host/node-worker-supervisor.test-support.ts")
);
const { measureNodeWorkerLaunchBytes } = await import(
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
const skills = loadSkillRootRecords({
  dir: path.resolve("skills"),
  source: "openclaw-bundled",
  rejectHardlinks: false,
}).map(({ skill }) => skill);
const systemPrompt =
  fs.readFileSync("AGENTS.md", "utf8") + "\n\n" + formatSkillsForPromptCore(skills);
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
async function sample(resources, payload) {
  const start = performance.now();
  const delivery = await resources.prepareSkillResourceDelivery(snapshot, () => {});
  const resourceMs = performance.now() - start;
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
          allowedToolNames: ["read", "write", "edit", "exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      });
      return parseWorkerLaunchPlan(plan);
    },
    measure: (plan) => {
      measurements++;
      return measureNodeWorkerLaunchBytes("synthetic-node", input(plan));
    },
  });
  assert.equal(result.kind, "launch");
  const fitMs = performance.now() - fitStart;
  const serializeStart = performance.now();
  const wire = frame(result.plan);
  const serializeMs = performance.now() - serializeStart;
  // Inject a byte-clock sink: deterministic network service time, no timers/sleeps.
  let transitMs = latencyMs;
  const wireBytes = Buffer.from(wire);
  for (let offset = 0; offset < wireBytes.length; offset += 16384) {
    transitMs += (wireBytes.subarray(offset, offset + 16384).byteLength * 1000) / bandwidth;
  }
  return {
    plan: result.plan,
    resourceMs,
    fitMs,
    serializeMs,
    transitMs,
    frameBytes: Buffer.byteLength(wire),
    builds,
    measurements,
  };
}
function summary(samples) {
  return Object.fromEntries(
    ["resourceMs", "fitMs", "serializeMs", "transitMs", "frameBytes", "builds", "measurements"].map(
      (key) => {
        const sorted = samples.map((entry) => entry[key]).toSorted((a, b) => a - b);
        return [key, { median: sorted[2], p95: sorted[4], min: sorted[0] }];
      },
    ),
  );
}
try {
  const firstUse = {
    baseline: await sample(baselineResources, baselinePayload),
    candidate: await sample(candidateResources, candidatePayload),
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
  console.log(
    JSON.stringify(
      {
        scope:
          "synthetic first-turn descriptor with all shipped skills; real preparation, fitting, serializers; injected byte-clock transit, no live network",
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
