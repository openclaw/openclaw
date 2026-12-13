import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync, watch } from "node:fs";
import fs from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { createRedactingStreamWriter } from "../../src/logging/redacting-stream.js";
import { stopChild } from "../lib/gateway-bench-child.ts";
import {
  configureLiveGatewayBenchmark,
  redactLiveBenchmarkText,
} from "../lib/gateway-bench-live.ts";
import { getFreePort, readGatewayBenchHostCounters } from "../lib/gateway-bench-probes.ts";
import {
  controlGatewayProfile,
  measureGatewayCpuUsage,
  readGatewayCpuUsage,
} from "../lib/gateway-bench-profile.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { inspectManagedProcessGroup } from "../lib/managed-child-process.mts";

const { values } = parseArgs({
  options: {
    root: { type: "string", default: process.cwd() },
    head: { type: "string" },
    output: { type: "string" },
    profile: { type: "boolean", default: false },
  },
});
assert(
  values.head && values.output && process.env.OPENAI_API_KEY,
  "Provide --head, new --output, and authorized OPENAI_API_KEY",
);
const repo = await fs.realpath(values.root);
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
assert.equal(git("rev-parse", "HEAD"), values.head);
assert.equal(
  git("status", "--porcelain=v1", "--untracked-files=no"),
  "",
  "Selected source must be clean",
);
const build = z
  .object({ commit: z.string(), buildId: z.string().min(1) })
  .passthrough()
  .parse(JSON.parse(readFileSync(path.join(repo, "dist/build-info.json"), "utf8")));
assert.equal(build.commit, values.head, "Selected build is stale");
const root = path.resolve(values.output);
await fs.mkdir(root, { mode: 0o700 });
assert.equal((await fs.stat(root)).mode & 0o777, 0o700, "Benchmark state must be private");
const workspace = path.join(root, "workspace");
await fs.mkdir(workspace);
const bytes = Buffer.alloc(32 * 1024 * 1024, 65);
const sha256 = createHash("sha256").update(bytes).digest("hex");
await fs.writeFile(path.join(workspace, "large.txt"), bytes);
const port = await getFreePort();
const origin = `http://127.0.0.1:${port}`;
const model = "openai/gpt-4.1-mini";
const memberScope = "operator.sessions.write";
const identities = {
  owner: `oce:v1:${randomBytes(32).toString("hex")}`,
  member: `oce:v1:${randomBytes(32).toString("hex")}`,
};
const delegationKey = randomBytes(32).toString("hex");
const delegationKeyFile = path.join(root, "browser-delegation-key");
const config: OpenClawConfig = structuredClone(BASE_GATEWAY_BENCH_CONFIG);
configureLiveGatewayBenchmark(config, root, 1);
assert(config.models?.providers?.openai && config.agents?.defaults);
config.models.providers.openai.models = [];
config.agents.defaults.model = { primary: model };
config.agents.defaults.utilityModel = model;
config.agents.defaults.models = {};
config.plugins = { ...config.plugins, slots: { memory: "knowledge" } };
config.tools = {
  profile: "coding",
  alsoAllow: ["knowledge_attach_file"],
  web: { search: { enabled: false } },
};
config.gateway = {
  ...config.gateway,
  controlUi: { ...config.gateway?.controlUi, allowedOrigins: [origin] },
  roles: {
    default: "maintainer",
    definitions: {
      maintainer: {
        scopes: ["operator.admin"],
        agents: "*",
        sessions: { others: "write" },
      },
      invited: {
        scopes: [memberScope],
        agents: "*",
        sessions: { others: "invited", maxInvitedAccess: "send" },
      },
    },
  },
  trustedProxies: ["127.0.0.1"],
  auth: {
    mode: "trusted-proxy",
    trustedProxy: {
      userHeader: "x-occ-identity",
      requiredHeaders: ["x-forwarded-proto", "x-forwarded-host"],
      allowUsers: Object.values(identities),
      allowLoopback: true,
      delegation: { credentialFile: delegationKeyFile },
    },
  },
};
const proxyUrl = process.env.HTTPS_PROXY ?? process.env.OPENCLAW_PROXY_URL;
if (proxyUrl) {
  config.proxy = { proxyUrl: "${OPENCLAW_PROXY_URL}" };
}
const configPath = writeGatewayBenchConfig(root, config, {});
const env = createGatewayBenchEnv(root, configPath, {
  startupTrace: false,
  caseEnv: {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENCLAW_VITEST_RUNTIME: "node",
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, OPENCLAW_PROXY_URL: proxyUrl } : {}),
    ...(process.env.NODE_EXTRA_CA_CERTS
      ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }
      : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
  },
});
const entry = path.join(repo, "dist/index.js");
const nodeArgs = values.profile
  ? [
      "--import",
      path.join(repo, "scripts/tsx.mjs"),
      "--import",
      path.join(repo, "scripts/lib/gateway-bench-profile-preload.ts"),
    ]
  : [];
await using lifetime = new AsyncDisposableStack();
let keyMayBeRemoved = true;
await fs.writeFile(delegationKeyFile, delegationKey, { mode: 0o600, flag: "wx" });
lifetime.defer(async () => {
  if (keyMayBeRemoved) {
    await fs.rm(delegationKeyFile, { force: true });
  }
});
const delegationKeyMode = (await fs.stat(delegationKeyFile)).mode & 0o777;
assert.equal(delegationKeyMode, 0o600);
const child = spawn(
  process.execPath,
  buildGatewayBenchChildArgs(entry, port, nodeArgs, "trusted-proxy"),
  {
    cwd: repo,
    env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  },
);
keyMayBeRemoved = false;
let stopped: ReturnType<typeof stopChild> | undefined;
const stop = () => (stopped ??= stopChild(child, { teardownGraceMs: 90000 }));
lifetime.defer(async () => {
  await stop();
  keyMayBeRemoved = inspectManagedProcessGroup(child, { errorPolicy: "alive-on-eperm" }) === "dead";
});
let launchError: Error | undefined;
child.once("error", (error) => {
  launchError = error;
});
const log = createWriteStream(path.join(root, "gateway.log"));
assert(child.stdout && child.stderr);
const redactValues = [delegationKey, process.env.OPENAI_API_KEY, proxyUrl].filter(
  (value): value is string => Boolean(value),
);
const stdout = createRedactingStreamWriter(log, redactValues);
const stderr = createRedactingStreamWriter(log, redactValues);
child.stdout.on("data", stdout.write);
child.stderr.on("data", stderr.write);
const clients: ReturnType<typeof createGatewayWsClient>[] = [];
const report: Record<string, unknown> = {
  source: values.head,
  tree: git("rev-parse", "HEAD^{tree}"),
  build,
  node: process.version,
  root,
  port,
  input: { bytes: bytes.length, sha256 },
  filesystem: { device: (await fs.stat(root)).dev, type: (await fs.statfs(root)).type },
  samples: [],
  cleanup: {},
};
const save = () =>
  fs.writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2) + "\n");
type Client = ReturnType<typeof createGatewayWsClient>;
async function rpc<T>(
  client: Client,
  method: string,
  params: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  const res = await client.request(method, params, 180000);
  assert(res.ok, method + ": " + JSON.stringify(res.error));
  return schema.parse(res.payload);
}
const grant = z.object({ outcome: z.literal("applied") });
async function action<T>(
  client: Client,
  actionId: string,
  payload: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  return (
    await rpc(
      client,
      "plugins.sessionAction",
      { pluginId: "knowledge", actionId, payload },
      z.object({ ok: z.literal(true), result: schema }),
    )
  ).result;
}
async function handshake(subject: string, scope: string, credential?: string) {
  const client = createGatewayWsClient({
    url: `ws://127.0.0.1:${port}`,
    origin,
    headers: {
      "x-occ-identity": subject,
      "x-openclaw-scopes": scope,
      ...(credential ? { "x-occ-browser-key": credential } : {}),
      "x-forwarded-for": "198.51.100.8",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "knowledge-benchmark.invalid",
    },
  });
  clients.push(client);
  await client.waitOpen();
  const { PROTOCOL_VERSION } = await import(
    pathToFileURL(path.join(repo, "dist/gateway/protocol/index.js")).href
  );
  const response = await client.request(
    "connect",
    {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: "openclaw-control-ui",
        version: "1",
        buildId: build.buildId,
        platform: process.platform,
        mode: "webchat",
      },
      role: "operator",
      scopes: [scope],
      caps: [],
    },
    180000,
  );
  return { client, response };
}
async function connect(person: keyof typeof identities) {
  const scope = person === "owner" ? "operator.admin" : memberScope;
  const { client, response } = await handshake(identities[person], scope, delegationKey);
  assert(response.ok, "Authenticated benchmark connection was refused");
  const hello = z
    .object({
      auth: z.object({ scopes: z.array(z.string()), deviceToken: z.undefined().optional() }),
    })
    .parse(response.payload);
  assert.deepEqual(hello.auth.scopes, [scope]);
  return client;
}
async function verifyIngress() {
  for (const [name, subject, credential, reason] of [
    ["missing-key", identities.owner, undefined, "trusted_proxy_delegation_denied"],
    [
      "wrong-key",
      identities.owner,
      randomBytes(32).toString("hex"),
      "trusted_proxy_delegation_denied",
    ],
    [
      "ordinary-header",
      "benchmark-untrusted@example.test",
      undefined,
      "trusted_proxy_user_not_allowed",
    ],
  ] as const) {
    const { client, response } = await handshake(subject, "operator.admin", credential);
    client.close();
    assert.equal(response.ok, false, `Benchmark ingress admitted ${name}`);
    z.object({
      code: z.literal("INVALID_REQUEST"),
      details: z.object({ authReason: z.literal(reason) }),
    }).parse(response.error);
  }
  report.ingress = { missingKey: "refused", wrongKey: "refused", ordinaryHeader: "refused" };
}
const receiptSchema = z.object({
  state: z.literal("complete"),
  receivedBytes: z.literal(bytes.length),
  evidence: z.object({ sha256: z.literal(sha256) }),
});
const upload = z.object({ scope: z.literal("private"), received: z.number(), receipt: z.string() });
async function databasePath() {
  const dir = path.join(root, "state/knowledge/stores");
  const entries = await fs.readdir(dir);
  assert.equal(entries.length, 1, "Expected one Knowledge store");
  return path.join(dir, entries[0]!, "state.sqlite");
}
function observe(database: string, requestId: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  let first: number | undefined,
    complete: number | undefined,
    firstObservedBytes: number | undefined;
  const select = db.prepare(
    "SELECT scope,received,receipt FROM attachment_uploads WHERE request=?",
  );
  let observationError: Error | undefined;
  const check = () => {
    try {
      const row = select.get(requestId);
      if (first === undefined && Number(row?.received) > 0 && !row?.receipt) {
        firstObservedBytes = Number(row?.received);
        first = performance.now();
      }
      if (row?.receipt) {
        complete ??= performance.now();
      }
    } catch (error) {
      observationError ??= error instanceof Error ? error : new Error(String(error));
    }
  };
  const watcher = watch(path.dirname(database), check);
  watcher.on("error", (error) => {
    observationError ??= error;
  });
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      watcher.close();
      db.close();
    }
  };
  return {
    freeze: () => watcher.close(),
    finish(completedAt: number) {
      try {
        if (observationError) {
          throw observationError;
        }
        const row = upload.parse(select.get(requestId));
        const counts = db
          .prepare(
            "SELECT count(*) AS chunks,sum(size) AS bytes,sum(final) AS finalizations FROM attachment_chunks WHERE request=? AND scope=?",
          )
          .get(requestId, row.scope);
        const receipt = receiptSchema.parse(JSON.parse(row.receipt));
        assert.equal(row.received, bytes.length);
        assert.equal(Number(counts?.chunks), 684);
        assert.equal(Number(counts?.bytes), bytes.length);
        assert.equal(Number(counts?.finalizations), 1);
        const timing =
          firstObservedBytes === 48 * 1024 &&
          first !== undefined &&
          complete !== undefined &&
          first <= complete &&
          complete <= completedAt
            ? { timingValid: true, hotMs: complete - first }
            : { timingValid: false };
        return {
          first,
          complete,
          firstObservedBytes,
          ...timing,
          counts,
          receipt,
        };
      } finally {
        close();
      }
    },
    close,
  };
}
const started = z.object({ runId: z.string() });
async function importTurn(
  client: Client,
  owner: Client,
  key: string,
  sessionId: string,
  requestId: string,
  onCompleted?: () => void,
) {
  const args = {
    requestId,
    filePath: "large.txt",
    filename: "large.txt",
    sha256,
    attribution: "Synthetic hot-import benchmark",
  };
  const message =
    "Call dispatch_action exactly once with " +
    JSON.stringify({ id: "knowledge_attach_file", args }) +
    ". Discover the tool if necessary. Copy the request ID and checksum exactly. Do not retry, substitute a tool, or invent a receipt.";
  const { runId } = await rpc(
    client,
    "chat.send",
    { sessionKey: key, message, idempotencyKey: randomUUID(), deliver: false, timeoutMs: 180000 },
    started,
  );
  const result = await rpc(
    owner,
    "agent.wait",
    { runId, timeoutMs: 180000 },
    z.object({
      status: z.literal("ok"),
      runId: z.literal(runId),
      terminalReceipt: z.object({
        runId: z.literal(runId),
        sessionId: z.literal(sessionId),
        requested: z.object({ provider: z.literal("openai"), model: z.literal("gpt-4.1-mini") }),
        effective: z.object({
          provider: z.literal("openai"),
          model: z.literal("gpt-4.1-mini"),
          responseModel: z.string().min(1),
        }),
        rerouted: z.literal(false),
        successfulToolNames: z.array(z.string()),
      }),
    }),
  );
  assert(result.terminalReceipt.successfulToolNames.includes("knowledge_attach_file"));
  const completedAt = performance.now();
  onCompleted?.();
  const history = await rpc(
    owner,
    "chat.history",
    {
      sessionKey: key,
      limit: 200,
      maxBytes: 1000000,
      toolResultMaxChars: 100000,
    },
    z.object({
      sessionId: z.literal(sessionId),
      hasMore: z.literal(false),
      olderCursor: z.undefined().optional(),
      newerCursor: z.undefined().optional(),
      nextOffset: z.undefined().optional(),
      windowReset: z.literal(false).optional(),
      completeSnapshot: z.literal(true).optional(),
      truncated: z.literal(false).optional(),
      contentTruncated: z.literal(false).optional(),
      droppedMessages: z.literal(false).optional(),
      messages: z.array(
        z
          .object({
            role: z.string(),
            provider: z.string().optional(),
            model: z.string().optional(),
            content: z.unknown(),
            __openclaw: z
              .object({ runId: z.string().optional(), truncated: z.literal(false).optional() })
              .optional(),
          })
          .passthrough(),
      ),
    }),
  );
  const messages = history.messages.filter((row) => row["__openclaw"]?.runId === runId);
  const assistants = messages.filter((row) => row.role === "assistant");
  assert(
    assistants.length > 0 &&
      assistants.every((row) => row.provider === "openai" && row.model === "gpt-4.1-mini"),
    "Effective model differs from requested model",
  );
  const blocks = messages
    .flatMap((row) =>
      row.role === "toolResult"
        ? [{ ...row, type: "toolResult" }]
        : Array.isArray(row.content)
          ? row.content
          : [],
    )
    .filter(isRecord);
  const calls = blocks.filter(
    (block) => block.type === "toolCall" && block.name === "knowledge_attach_file",
  );
  assert.equal(calls.length, 1, "Expected exactly one actual attachment call");
  const call = z.object({ id: z.string(), arguments: z.unknown() }).parse(calls[0]);
  assert.deepEqual(call.arguments, args, "Attachment call changed the requested input");
  const results = blocks.filter(
    (block) => block.type === "toolResult" && block.toolCallId === call.id,
  );
  assert.equal(results.length, 1, "Expected exactly one attachment result");
  const receipt = z
    .object({
      isError: z.literal(false),
      content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
    })
    .parse(results[0]);
  assert.equal(receipt.content.length, 1);
  receiptSchema
    .extend({ requestId: z.literal(requestId) })
    .parse(JSON.parse(receipt.content[0]!.text));
  return {
    runId,
    status: result.status,
    completedAt,
    verification: {
      model,
      terminalReceipt: result.terminalReceipt,
      toolCallId: call.id,
      attachmentCalls: calls.length,
      attachmentResults: results.length,
    },
  };
}
try {
  const ready = await waitForInitialProbe({
    port,
    path: "/readyz",
    startAt: performance.now(),
    deadlineAt: performance.now() + 240000,
    isDone: () => launchError !== undefined || child.exitCode !== null || child.signalCode !== null,
  });
  if (launchError) {
    throw launchError;
  }
  assert.equal(ready.status, 200, "Gateway did not become ready");
  const owner = await connect("owner");
  await verifyIngress();
  let member = await connect("member");
  const ownerSelf = await rpc(
    owner,
    "users.self",
    {},
    z.object({ profile: z.object({ id: z.string() }) }),
  );
  const { profile } = await rpc(
    member,
    "users.self",
    {},
    z.object({ profile: z.object({ id: z.string() }) }),
  );
  assert.notEqual(profile.id, ownerSelf.profile.id);
  await rpc(owner, "users.setRole", { profileId: profile.id, role: "invited" }, z.unknown());
  member.close();
  member = await connect("member");
  const administrative = await member.request("exec.approvals.get", {});
  assert.equal(administrative.ok, false, "Member acquired administrative access");
  assert(
    z.object({ message: z.string() }).parse(administrative.error).message.includes("missing scope"),
  );
  report.authentication = { distinctProfiles: true, memberScope, administration: "refused" };
  const key = "agent:main:knowledge-hot-import-" + randomUUID();
  const created = await rpc(
    member,
    "sessions.create",
    { key, label: "Knowledge hot import" },
    z.object({ sessionId: z.string() }),
  );
  const catalog = await rpc(
    owner,
    "models.list",
    { sessionKey: key, provider: "openai", view: "all" },
    z.object({ models: z.array(z.object({ id: z.string(), provider: z.string() })) }),
  );
  assert(
    catalog.models.some((row) => row.provider === "openai" && row.id === "gpt-4.1-mini"),
    "Requested model is not listed",
  );
  const selection = await rpc(
    owner,
    "sessions.patch",
    { key, model, agentRuntime: "openclaw" },
    z.object({
      resolved: z.object({
        modelProvider: z.literal("openai"),
        model: z.literal("gpt-4.1-mini"),
        agentRuntime: z.object({ id: z.literal("openclaw") }),
      }),
    }),
  );
  report.model = { requested: model, resolved: selection.resolved };
  const snap = await action(
    owner,
    "stores_snapshot",
    {},
    z.object({ grants: z.object({ revision: z.string() }) }),
  );
  await action(
    owner,
    "stores_grant",
    { expectedRevision: snap.grants.revision, sessionKey: key, access: "read-write" },
    grant,
  );
  report.session = { key, sessionId: created.sessionId, memberProfile: profile.id };
  const warmupId = randomUUID();
  report.warmup = {
    requestId: warmupId,
    ...(await importTurn(member, owner, key, created.sessionId, warmupId)),
  };
  const database = await databasePath();
  const warm = new DatabaseSync(database, { readOnly: true });
  try {
    const row = upload.parse(
      warm
        .prepare("SELECT scope,received,receipt FROM attachment_uploads WHERE request=?")
        .get(warmupId),
    );
    receiptSchema.parse(JSON.parse(row.receipt));
  } finally {
    warm.close();
  }
  const profilePath = path.join(root, "import.cpuprofile");
  const beforeCpu = values.profile
    ? await readGatewayCpuUsage(child, { includeWorkers: true })
    : undefined;
  if (values.profile) {
    await controlGatewayProfile(child, "cpu", "start", profilePath, { includeWorkers: true });
  }
  const hostBefore = readGatewayBenchHostCounters(),
    loadBefore = loadavg(),
    requestId = randomUUID(),
    observation = observe(database, requestId),
    begin = performance.now();
  let measured;
  try {
    const turn = await importTurn(
      member,
      owner,
      key,
      created.sessionId,
      requestId,
      observation.freeze,
    );
    const totalMs = turn.completedAt - begin;
    const durable = observation.finish(turn.completedAt);
    measured = {
      requestId,
      ...turn,
      ...durable,
      ...(durable.first === undefined ? {} : { firstByteMs: durable.first - begin }),
      ...(durable.complete === undefined ? {} : { durableMs: durable.complete - begin }),
      totalMs,
      loadBefore,
      loadAfter: loadavg(),
    };
  } catch (error) {
    observation.close();
    throw error;
  }
  report.samples = [measured];
  report.host = { before: hostBefore, after: readGatewayBenchHostCounters() };
  if (values.profile) {
    await controlGatewayProfile(child, "cpu", "stop", profilePath, { includeWorkers: true });
    report.cpu = measureGatewayCpuUsage(
      beforeCpu!,
      await readGatewayCpuUsage(child, { includeWorkers: true }),
    );
    report.profile = profilePath;
  }
  assert(
    measured.timingValid,
    "Invalid timing sample: first chunk or ordered durable completion was not observed",
  );
} catch (error) {
  let message = redactLiveBenchmarkText(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  for (const value of redactValues) {
    message = message.replaceAll(value, "<redacted>");
  }
  report.error = message;
  process.exitCode = 1;
} finally {
  for (const client of clients) {
    client.close();
  }
  const gateway = await stop();
  const processGroup = inspectManagedProcessGroup(child, { errorPolicy: "alive-on-eperm" });
  keyMayBeRemoved = processGroup === "dead";
  if (keyMayBeRemoved) {
    await fs.rm(delegationKeyFile, { force: true });
  }
  report.cleanup = {
    gateway,
    processGroup,
    credentials: keyMayBeRemoved
      ? "environment SecretRef; delegation key removed"
      : "delegation key retained until Gateway cleanup is confirmed",
  };
  if (processGroup !== "dead") {
    report.error ??= "Owned Gateway cleanup is unconfirmed";
    process.exitCode = 1;
  }
  stdout.flush();
  stderr.flush();
  await new Promise<void>((resolve) => {
    log.end(resolve);
  });
  const keyAbsentFromArtifacts = [
    await fs.readFile(configPath, "utf8"),
    JSON.stringify(child.spawnargs),
    JSON.stringify(report),
    await fs.readFile(path.join(root, "gateway.log"), "utf8"),
  ].every((value) => !value.includes(delegationKey));
  report.keyCustody = {
    rootMode: (await fs.stat(root)).mode & 0o777,
    keyMode: delegationKeyMode,
    keyRemovedAfterProcessGroupDeath: keyMayBeRemoved,
    keyAbsentFromArtifacts,
  };
  if (!keyAbsentFromArtifacts) {
    report.error ??= "Delegation key appeared in a retained benchmark artifact";
    process.exitCode = 1;
  }
  await save();
  console.log(JSON.stringify(report));
}
