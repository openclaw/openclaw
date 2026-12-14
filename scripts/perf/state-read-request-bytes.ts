import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { compileFunction } from "node:vm";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { transformSync } from "esbuild";
import type { DatabaseEngineSelection } from "../../src/infra/database-engine/types.js";
import {
  freezeTrustedJsonSnapshot,
  isDeeplyFrozenPlainData,
} from "../../src/shared/immutable-data.ts";
import type { OpenClawStateReadRequest } from "../../src/state/openclaw-state-read.types.js";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    module: { type: "string" },
    environment: { type: "string", default: "captured" },
    engine: { type: "string", default: "sqlite" },
    shape: { type: "string", default: "mixed" },
    iterations: { type: "string" },
    group: { type: "string" },
    warmup: { type: "string", default: "0" },
    "transport-source": { type: "string" },
    "transport-mode": { type: "string", default: "capture" },
    frozen: { type: "boolean", default: false },
    "producer-copy": { type: "string" },
  },
});
assert(values.baseline, "--baseline must name the original request module");
assert(["captured", "full150"].includes(values.environment));
assert(["sqlite", "unconfigured"].includes(values.engine));
assert(["mixed", "session-list", "shared-facts", "payloads"].includes(values.shape));
const baseline: typeof import("../../src/state/openclaw-state-read-request.js") = await import(
  pathToFileURL(values.baseline).href
);
const candidate: typeof baseline = await import(
  values.module
    ? pathToFileURL(values.module).href
    : new URL("../../src/state/openclaw-state-read-request.ts", import.meta.url).href
);
let capture:
  | ((command: OpenClawStateReadRequest["command"]) => OpenClawStateReadRequest["command"])
  | undefined;
let transportSha256: string | undefined;
if (values["transport-source"]) {
  assert(["capture", "dispatch"].includes(values["transport-mode"]));
  const source = readFileSync(values["transport-source"], "utf8");
  const start = source.indexOf("class StateReadTransport {");
  assert(start >= 0, "StateReadTransport class is missing");
  transportSha256 = createHash("sha256").update(source).digest("hex");
  const Transport = compileFunction(
    `${transformSync(source.slice(start), { loader: "ts", target: "esnext" }).code}\nreturn StateReadTransport;`,
    ["isDeeplyFrozenPlainData"],
  )(isDeeplyFrozenPlainData) as new (
    command: OpenClawStateReadRequest["command"],
    source: object,
  ) => {
    capturedCommand: OpenClawStateReadRequest["command"];
  };
  capture = (command) => new Transport(command, {}).capturedCommand;
}
const sourceEnvironment = {
  OPENCLAW_STATE_DIR: "/synthetic/openclaw/state",
  OPENCLAW_SUPERVISOR_MODE: "external" as const,
  ...Object.fromEntries(
    Array.from({ length: 148 }, (_, index) => [
      `SYNTHETIC_ENV_${index}`,
      `/synthetic/service/${index}/` + "x".repeat(64),
    ]),
  ),
};
const environment =
  values.environment === "full150"
    ? sourceEnvironment
    : {
        OPENCLAW_STATE_DIR: sourceEnvironment.OPENCLAW_STATE_DIR,
        OPENCLAW_SUPERVISOR_MODE: sourceEnvironment.OPENCLAW_SUPERVISOR_MODE,
      };
const selection: DatabaseEngineSelection = Object.freeze({
  effectiveEngines: Object.freeze({
    state: "sqlite",
    agent: "sqlite",
    workboard: "sqlite",
    logbook: "sqlite",
    "team-reports": "sqlite",
    quarantine: "sqlite",
    "managed-update": "sqlite",
    "package-activation": "sqlite",
  }),
});
let commands: OpenClawStateReadRequest["command"][] = [
  { type: "machineState.read", input: { key: "synthetic/key/中🦞" } },
  { type: "backup.runs" },
  { type: "operatorApprovals.pendingSnapshot", input: { cursor: "synthetic/cursor" } },
  {
    type: "workers.placementProjection",
    sessionIds: ["session-1", "session-2"],
    conflictBindings: [],
  },
];
if (values.shape === "session-list") {
  commands = [
    { type: "admit" },
    { type: "subagents.sessionList" },
    { type: "sessionGroups.snapshot" },
    { type: "userProfiles.catalog" },
  ];
} else if (values.shape === "shared-facts" || values.shape === "payloads") {
  commands = [
    {
      type: "sessionRows.sharedFacts",
      entries: Array.from({ length: 5000 }, (_, index) => ({
        acp: {
          keys: [`agent:synthetic:session-${index}`],
          entry: {
            sessionId: `session-${index}`,
            lifecycleRevision: "00000000-0000-4000-8000-000000000001",
            sessionStartedAt: 1,
          },
        },
        repositoryWorkspace: {
          agentId: "synthetic",
          sessionKey: `agent:synthetic:session-${index}`,
          workspaceId: `workspace-${index}`,
        },
      })),
    },
  ];
}
if (values.shape === "payloads") {
  const ids = Array.from(
    { length: 5000 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );
  const keys = ids.map((id) => `agent:synthetic:subagent:${id}`);
  commands.push(
    {
      type: "subagents.runs",
      scope: {
        kind: "descendants",
        sessionKeys: ["agent:synthetic:main"],
        liveTopology: keys.map((childSessionKey, index) => ({
          childSessionKey,
          requesterSessionKey: keys[Math.floor(index / 4)]!,
        })),
      },
    },
    { type: "subagents.runs", scope: { kind: "ids", runIds: ids } },
    { type: "cron.jobNames", jobIds: ids, storePath: "/synthetic/cron/jobs.json" },
    { type: "workers.placementProjection", sessionIds: ids, conflictBindings: [] },
    {
      type: "sessionState.versions",
      input: keys.map((sessionKey) => ({ sessionKey, agentId: "synthetic" })),
    },
    {
      type: "pluginState.lookupMany",
      input: { pluginId: "synthetic", namespace: "fixture", keys },
    },
    {
      type: "sessionGroups.members",
      cfg: {
        agents: {
          entries: Object.fromEntries(
            ids
              .slice(0, 1000)
              .map((id) => [
                id,
                { name: `Synthetic ${id}`, workspace: `/synthetic/workspaces/${id}` },
              ]),
          ),
        },
      },
    },
    {
      type: "localWorkspace.manifest",
      input: {
        id: "synthetic",
        revision: 1,
        action: {
          kind: "scan",
          target: "canonical",
          canonicalRoot: "/synthetic/workspace",
          preparedEntries: Array.from({ length: 62000 }, (_, index) => ({
            entry: {
              path: `src/fixture/file-${index}.ts`,
              type: "file",
              mode: 0o644,
              size: 18000,
              sha256: "a".repeat(64),
            },
            identity: `${index}:1`,
            objectId: "b".repeat(64),
          })),
        },
      },
    },
    {
      type: "localWorkspace.manifest",
      input: {
        id: "synthetic",
        revision: 1,
        action: {
          kind: "archive",
          canonicalRoot: "/synthetic/workspace",
          archiveRoot: "/synthetic/archive",
          snapshotCommit: "a".repeat(40),
        },
      },
    },
    {
      type: "meetingTranscripts.export",
      format: "library",
      selector: "synthetic",
      includeNotes: true,
    },
    { type: "subagents.sessionList" },
    { type: "subagents.runs", scope: { kind: "maintenance" } },
    { type: "machineState.read", input: { key: "中🦞".repeat(20000) } },
    { type: "machineState.read", input: { key: '"\\\n\u0000\ud800'.repeat(20000) } },
  );
}
function request(index: number): OpenClawStateReadRequest {
  return {
    context: {
      databaseEngineSelection: values.engine === "sqlite" ? selection : undefined,
      environment: { ...environment },
      existingSchemaPath: "/synthetic/openclaw/state/openclaw.db",
    },
    databasePath: "/synthetic/openclaw/state/openclaw.db",
    location: "/synthetic/snapshots/read/openclaw.db",
    expectedIdentity: "file:123:456",
    snapshotRoot: "/synthetic/snapshots/read",
    checkFreshAdmission: true,
    command: commands[index % commands.length]!,
  };
}
const requestedIterations = values.iterations
  ? Number(values.iterations)
  : values.shape === "shared-facts"
    ? 2000
    : values.shape === "payloads"
      ? 100
      : 100_000;
assert(Number.isSafeInteger(requestedIterations) && requestedIterations > 0);
const warmup = Number(values.warmup);
assert(Number.isSafeInteger(warmup) && warmup >= 0);
const selectedGroup = values.group === undefined ? undefined : Number(values.group);
assert(
  selectedGroup === undefined ||
    (values.shape === "payloads" &&
      Number.isSafeInteger(selectedGroup) &&
      selectedGroup >= 0 &&
      selectedGroup < commands.length),
);
const groups =
  selectedGroup === undefined
    ? values.shape === "payloads"
      ? commands.map((_, index) => index)
      : [-1]
    : [selectedGroup];
for (const group of groups) {
  if (values.frozen) {
    commands.forEach(freezeTrustedJsonSnapshot);
  }
  const inputAt = (index: number) => request(group < 0 ? index : group);
  const iterations =
    group < 0
      ? requestedIterations
      : Math.max(requestedIterations, Math.ceil(20_000_000 / baseline.requestBytes(inputAt(0))));
  const byteExactRequests = capture ? Math.min(iterations, 10) : iterations;
  for (let index = 0; index < byteExactRequests; index++) {
    const input = inputAt(index);
    assert.equal(candidate.requestBytes(input), baseline.requestBytes(input));
  }
  const channel =
    capture && values["transport-mode"] === "dispatch" ? new MessageChannel() : undefined;
  const measure = (input: OpenClawStateReadRequest) => {
    if (!capture) {
      return candidate.requestBytes(input);
    }
    const command = input.command;
    if (values["producer-copy"] === "refs" && command.type === "sessionState.versions") {
      input.command = { ...command, input: command.input.map((ref) => ({ ...ref })) };
    } else if (values["producer-copy"] === "keys" && command.type === "pluginState.lookupMany") {
      input.command = { ...command, input: { ...command.input, keys: [...command.input.keys] } };
    } else if (values["producer-copy"] === "config" && command.type === "sessionGroups.members") {
      input.command = { ...command, cfg: structuredClone(command.cfg) };
    } else {
      assert(!values["producer-copy"], "--producer-copy does not match this command");
    }
    input.command = capture(input.command);
    if (!channel) {
      return input.command.type.length;
    }
    const bytes = candidate.requestBytes(input);
    channel.port1.postMessage(input);
    const received = receiveMessageOnPort(channel.port2);
    assert(received, "MessagePort did not receive the captured request");
    return bytes;
  };
  if (capture) {
    assert.deepEqual(capture(inputAt(0).command), inputAt(0).command);
  }
  for (let index = 0; index < warmup; index++) {
    measure(inputAt(index));
  }
  const loadBefore = loadavg();
  const allocatedBefore: unknown = Reflect.get(getHeapStatistics(), "total_allocated_bytes");
  const cpuBefore = process.threadCpuUsage();
  const start = performance.now();
  let bytes = 0;
  for (let index = 0; index < iterations; index++) {
    bytes += measure(inputAt(index));
  }
  const elapsedMs = performance.now() - start;
  const cpu = process.threadCpuUsage(cpuBefore);
  const allocatedAfter: unknown = Reflect.get(getHeapStatistics(), "total_allocated_bytes");
  channel?.port1.close();
  channel?.port2.close();
  console.log(
    JSON.stringify({
      environment: values.environment,
      engine: values.engine,
      shape: values.shape,
      group,
      commandType: group < 0 ? undefined : commands[group]!.type,
      serializedCommandBytes:
        group < 0 ? undefined : Buffer.byteLength(JSON.stringify(commands[group])),
      iterations,
      warmup,
      transportSha256,
      transportMode: capture ? values["transport-mode"] : undefined,
      frozen: values.frozen,
      producerCopy: values["producer-copy"],
      operationsPerSecond: (iterations * 1000) / elapsedMs,
      byteExactRequests,
      bytes,
      elapsedMs,
      mainCpuMs: (cpu.user + cpu.system) / 1000,
      allocatedBytes:
        typeof allocatedBefore === "number" && typeof allocatedAfter === "number"
          ? allocatedAfter - allocatedBefore
          : undefined,
      loadBefore,
      loadAfter: loadavg(),
    }),
  );
}
