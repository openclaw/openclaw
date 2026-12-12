import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
  .object({ commit: z.string() })
  .passthrough()
  .parse(JSON.parse(readFileSync(path.join(repo, "dist/build-info.json"), "utf8")));
assert.equal(build.commit, values.head, "Selected build is stale");
const root = path.resolve(values.output);
await fs.mkdir(root);
const workspace = path.join(root, "workspace");
await fs.mkdir(workspace);
const bytes = Buffer.alloc(32 * 1024 * 1024, 65);
const sha256 = createHash("sha256").update(bytes).digest("hex");
await fs.writeFile(path.join(workspace, "large.txt"), bytes);
const port = await getFreePort();
const model = "openai/gpt-4.1-mini";
const scopes: ("operator.read" | "operator.write")[] = ["operator.read", "operator.write"];
const identities = {
  owner: "knowledge-owner@example.test",
  member: "knowledge-member@example.test",
};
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
  roles: {
    default: "maintainer",
    definitions: {
      maintainer: {
        scopes: ["operator.admin", ...scopes],
        agents: "*",
        sessions: { others: "write" },
      },
      invited: { scopes, agents: "*", sessions: { others: "invited", maxInvitedAccess: "send" } },
    },
  },
  trustedProxies: ["127.0.0.1"],
  auth: {
    mode: "trusted-proxy",
    identityScopes: {
      [identities.owner]: ["operator.admin", ...scopes],
      [identities.member]: scopes,
    },
    trustedProxy: {
      userHeader: "x-forwarded-user",
      requiredHeaders: ["x-forwarded-proto", "x-forwarded-host"],
      allowUsers: Object.values(identities),
      allowLoopback: true,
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
const log = createWriteStream(path.join(root, "gateway.log"));
assert(child.stdout && child.stderr);
child.stdout.on("data", (chunk) => log.write(chunk));
child.stderr.on("data", (chunk) => log.write(chunk));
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
async function connect(person: keyof typeof identities) {
  const client = createGatewayWsClient({
    url: `ws://127.0.0.1:${port}`,
    headers: {
      "x-forwarded-user": identities[person],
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
  await rpc(
    client,
    "connect",
    {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { id: "gateway-client", version: "1", platform: process.platform, mode: "backend" },
      role: "operator",
      scopes: person === "owner" ? ["operator.admin", ...scopes] : scopes,
      caps: [],
    },
    z.unknown(),
  );
  return client;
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
        const timingValid =
          firstObservedBytes === 48 * 1024 &&
          first !== undefined &&
          complete !== undefined &&
          first <= complete &&
          complete <= completedAt;
        return {
          first,
          complete,
          firstObservedBytes,
          timingValid,
          ...(timingValid ? { hotMs: complete - first } : {}),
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
      sessionId,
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
  const messages = history.messages.filter((message) => message["__openclaw"]?.runId === runId);
  const assistants = messages.filter((message) => message.role === "assistant");
  assert(
    assistants.length > 0 &&
      assistants.every(
        (message) => message.provider === "openai" && message.model === "gpt-4.1-mini",
      ),
    "Effective model differs from requested model",
  );
  const blocks = messages
    .flatMap((message) =>
      message.role === "toolResult"
        ? [{ ...message, type: "toolResult" }]
        : Array.isArray(message.content)
          ? message.content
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
    isDone: () => child.exitCode !== null || child.signalCode !== null,
  });
  assert.equal(ready.status, 200, "Gateway did not become ready");
  const owner = await connect("owner");
  let member = await connect("member");
  const { profile } = await rpc(
    member,
    "users.self",
    {},
    z.object({ profile: z.object({ id: z.string() }) }),
  );
  await rpc(owner, "users.setRole", { profileId: profile.id, role: "invited" }, z.unknown());
  member.close();
  member = await connect("member");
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
    catalog.models.some((entry) => entry.provider === "openai" && entry.id === "gpt-4.1-mini"),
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
  report.error = redactLiveBenchmarkText(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exitCode = 1;
} finally {
  for (const client of clients) {
    client.close();
  }
  report.cleanup = {
    gateway: await stopChild(child, { teardownGraceMs: 90000 }),
    credentials: "environment SecretRef only; no saved profile",
  };
  await save();
  log.end();
  console.log(JSON.stringify(report));
}
