import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import type { ReleaseRun, RowObservation, CapturedCall } from "./catalog-compare-released-diff.mts";

type Args = {
  releaseDir: string;
  bundle: string;
  comparedBundles: string[];
  sandbox: string;
  cert: string;
  key: string;
  out: string;
  filter?: string;
  refreshOnly?: boolean;
  readerEntries: Record<string, string>;
};

process.on("uncaughtException", (error) => {
  const report: unknown[] = [];
  let cause: unknown = error;
  while (cause) {
    report.push(cause instanceof Error ? cause.stack : cause);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  console.error(report.join("\n[cause] "));
  process.exit(1);
});

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
const configPath = assertSandboxed(args.sandbox);

const SYNTHETIC_KEY = "synthetic-catalog-compare";
const SESSION_ID = "catalog-compare";
const REQUEST_TIMEOUT_MS = 10_000;
const packageDir = path.join(args.releaseDir, "node_modules/openclaw");
const dist = path.join(packageDir, "dist");
const pluginScope = path.join(args.releaseDir, "node_modules/@openclaw");

function assertSandboxed(sandbox: string): string {
  const realHome = fs.realpathSync(os.userInfo().homedir);
  const root = fs.realpathSync(sandbox);
  if (
    root === realHome ||
    root.startsWith(realHome + path.sep) ||
    realHome.startsWith(root + path.sep)
  ) {
    throw new Error(`sandbox must not contain or sit inside the real home: ${root}`);
  }
  if (!process.cwd().startsWith(sandbox + path.sep)) {
    throw new Error(
      `working directory must be inside the sandbox ${sandbox}, got ${process.cwd()}`,
    );
  }
  const insideSandbox = (name: string): string => {
    const value = process.env[name];
    if (!value || !path.resolve(value).startsWith(sandbox + path.sep)) {
      throw new Error(
        `${name} must point inside the sandbox ${sandbox}, got ${value ?? "(unset)"}`,
      );
    }
    return value;
  };
  for (const name of ["HOME", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR"]) {
    insideSandbox(name);
  }
  return insideSandbox("OPENCLAW_CONFIG_PATH");
}

const chunks = fs
  .readdirSync(dist)
  .filter((file) => file.endsWith(".mjs"))
  .map((file) => path.join(dist, file));
async function releasedExport(name: string, marker?: string, optional = false): Promise<unknown> {
  const entry = args.readerEntries[name] && path.join(dist, `${args.readerEntries[name]}.js`);
  if (entry && fs.existsSync(entry)) {
    const value = (await import(pathToFileURL(entry).href))[name];
    if (typeof value !== "function") {
      throw new Error(`released reader entry point ${entry} does not export ${name}`);
    }
    return value;
  }
  const declaration = new RegExp(`(?<![\\w$.])function ${name}\\(`);
  const exported = new RegExp(`export\\s*\\{[^}]*(?<![\\w$])${name}(?: as ([\\w$]+))?\\s*[,}]`);
  for (const file of chunks) {
    const source = fs.readFileSync(file, "utf8");
    if (!declaration.test(source) || (marker && !source.includes(marker))) {
      continue;
    }
    const match = exported.exec(source);
    if (!match) {
      continue;
    }
    const value = (await import(pathToFileURL(file).href))[match[1] ?? name];
    if (typeof value === "function") {
      return value;
    }
  }
  if (optional) {
    return undefined;
  }
  throw new Error(
    `released reader entry point not found in ${dist}: ${name}${marker ? ` (chunk marker ${marker})` : ""}`,
  );
}

const captured: CapturedCall[] = [];
const ports = { http: 0, https: 0 };
type ConnectOptions = {
  host?: string;
  port?: number | string;
  path?: string;
  servername?: string;
  socket?: unknown;
};
const connectOptions = (input: unknown[]): ConnectOptions =>
  typeof input[0] === "object" && input[0] !== null
    ? (input[0] as ConnectOptions)
    : typeof input[0] === "string" && !(Number(input[0]) >= 0)
      ? { path: input[0] }
      : { port: input[0] as number, host: typeof input[1] === "string" ? input[1] : undefined };
const isFakeUpstream = ({ host, port }: ConnectOptions) =>
  host === "127.0.0.1" && (Number(port) === ports.http || Number(port) === ports.https);
const fakeUpstreamCert = fs.readFileSync(args.cert);
const fakeUpstreamFingerprint = new crypto.X509Certificate(fakeUpstreamCert).fingerprint256;
const realNetConnect = net.connect;
const realTlsConnect = tls.connect;
const redirectNet = (...input: unknown[]) => {
  const options = connectOptions(input);
  return options.path || isFakeUpstream(options)
    ? Reflect.apply(realNetConnect, net, input)
    : realNetConnect({ host: "127.0.0.1", port: ports.http });
};
net.connect = redirectNet as typeof net.connect;
net.createConnection = redirectNet as typeof net.createConnection;
tls.connect = ((...input: unknown[]) => {
  const options = connectOptions(input);
  if (isFakeUpstream(options)) {
    return Reflect.apply(realTlsConnect, tls, input);
  }
  const { socket: _socket, ...rest } = options;
  const callback = input.find((value) => typeof value === "function") as (() => void) | undefined;
  return realTlsConnect(
    {
      ...rest,
      host: "127.0.0.1",
      port: ports.https,
      servername: options.servername ?? options.host,
      ca: fakeUpstreamCert,
      checkServerIdentity: (_host: string, peer: tls.PeerCertificate) =>
        peer.fingerprint256 === fakeUpstreamFingerprint
          ? undefined
          : new Error("redirected TLS reached a server other than the fake upstream"),
      ALPNProtocols: ["http/1.1"],
    },
    callback,
  );
}) as typeof tls.connect;

let uuidSequence = 0;
const sequentialUuid = () =>
  `00000000-0000-4000-8000-${String(++uuidSequence).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
crypto.randomUUID = sequentialUuid;
globalThis.crypto.randomUUID = sequentialUuid;
syncBuiltinESMExports();

function sse(res: http.ServerResponse, events: Array<[string | undefined, unknown]>): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [event, data] of events) {
    res.write(
      `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    );
  }
  res.end();
}

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
const message = {
  type: "message",
  id: "msg_fake",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "ok", annotations: [] }],
};
function respond(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url ?? "/";
  if (url.includes("/chat/completions")) {
    const chunk = {
      id: "chatcmpl_fake",
      object: "chat.completion.chunk",
      created: 0,
      model: "fake",
    };
    return sse(res, [
      [
        undefined,
        {
          ...chunk,
          choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
        },
      ],
      [
        undefined,
        {
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      ],
      [undefined, "[DONE]"],
    ]);
  }
  if (url.includes("/responses")) {
    const response = { id: "resp_fake", object: "response", created_at: 0, model: "fake" };
    return sse(res, [
      [
        "response.created",
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      ],
      [
        "response.output_item.added",
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...message, status: "in_progress", content: [] },
        },
      ],
      [
        "response.content_part.added",
        {
          type: "response.content_part.added",
          item_id: message.id,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        },
      ],
      [
        "response.output_text.delta",
        {
          type: "response.output_text.delta",
          item_id: message.id,
          output_index: 0,
          content_index: 0,
          delta: "ok",
        },
      ],
      [
        "response.output_text.done",
        {
          type: "response.output_text.done",
          item_id: message.id,
          output_index: 0,
          content_index: 0,
          text: "ok",
        },
      ],
      [
        "response.output_item.done",
        { type: "response.output_item.done", output_index: 0, item: message },
      ],
      [
        "response.completed",
        {
          type: "response.completed",
          response: { ...response, status: "completed", output: [message], usage },
        },
      ],
    ]);
  }
  if (url.includes("/messages")) {
    return sse(res, [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "msg_fake",
            type: "message",
            role: "assistant",
            model: "fake",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ]);
  }
  if (url.includes(":streamGenerateContent")) {
    return sse(res, [
      [
        undefined,
        {
          candidates: [
            { index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        },
      ],
    ]);
  }
  if (url.includes("/api/chat")) {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write(
      `${JSON.stringify({ model: "fake", created_at: "1970-01-01T00:00:00Z", message: { role: "assistant", content: "ok" }, done: false })}\n`,
    );
    res.end(
      `${JSON.stringify({ model: "fake", created_at: "1970-01-01T00:00:00Z", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 })}\n`,
    );
    return;
  }
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [] }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      error: { message: `catalog-compare fake upstream has no fake for ${req.method} ${url}` },
    }),
  );
}

function upstream(scheme: "http" | "https") {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      if (req.url === "/catalog.json" && req.headers.host === `127.0.0.1:${ports.http}`) {
        res.writeHead(200, { "content-type": "application/json" });
        fs.createReadStream(args.bundle).pipe(res);
        return;
      }
      const { "content-length": _length, host, ...headers } = req.headers;
      const text = Buffer.concat(parts).toString("utf8");
      let body: unknown = text || undefined;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {}
      captured.push({
        method: req.method ?? "GET",
        url: `${scheme}://${host}${req.url}`,
        headers,
        body,
      });
      respond(req, res);
    });
  };
}

const plainServer = http.createServer(upstream("http"));
const tlsServer = https.createServer(
  { key: fs.readFileSync(args.key), cert: fs.readFileSync(args.cert) },
  upstream("https"),
);
for (const server of [plainServer, tlsServer]) {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
}
ports.http = (plainServer.address() as net.AddressInfo).port;
ports.https = (tlsServer.address() as net.AddressInfo).port;

type PluginManifest = {
  id: string;
  providers?: string[];
  setup?: { providers?: Array<{ envVars?: string[] }> };
};
const readManifests = (root: string) =>
  (fs.existsSync(root) ? fs.readdirSync(root) : []).flatMap((name) => {
    const file = path.join(root, name, "openclaw.plugin.json");
    return fs.existsSync(file)
      ? [
          {
            dir: path.join(root, name),
            ...(JSON.parse(fs.readFileSync(file, "utf8")) as PluginManifest),
          },
        ]
      : [];
  });
const externalManifests = readManifests(pluginScope);

for (const manifest of [...readManifests(path.join(dist, "extensions")), ...externalManifests]) {
  for (const provider of manifest.setup?.providers ?? []) {
    if (provider.envVars?.[0]) {
      process.env[provider.envVars[0]] = SYNTHETIC_KEY;
    }
  }
}

const catalogProviders = new Set(
  args.comparedBundles.flatMap((file) =>
    Object.keys(
      (JSON.parse(fs.readFileSync(file, "utf8")) as { providers?: object }).providers ?? {},
    ),
  ),
);
const externalPlugins = externalManifests.filter((manifest) =>
  manifest.providers?.some((provider) => catalogProviders.has(provider)),
);
const config = {
  models: { catalogRefresh: { url: `http://127.0.0.1:${ports.http}/catalog.json` } },
  plugins: {
    load: { paths: externalPlugins.map((plugin) => plugin.dir) },
    entries: Object.fromEntries(externalPlugins.map((plugin) => [plugin.id, { enabled: true }])),
  },
};

type Entry = {
  provider: string;
  id: string;
  cost?: unknown;
  inference?: { chat?: boolean };
  params?: Record<string, unknown>;
  compat?: { defaultThinkingLevel?: string };
};
type ThinkingParams = {
  provider: string;
  model: string;
  catalog: Entry[];
  agentRuntime: string;
  providerPolicySource: "active";
  preparedModelProfile?: unknown;
};
type StreamResult = { stopReason?: string; errorMessage?: string };
type StreamFn = (
  model: Entry,
  context: unknown,
  options: unknown,
) => { result(): Promise<StreamResult> } | Promise<{ result(): Promise<StreamResult> }>;
type EmbeddedThinking = {
  providerThinkingLevel: string | undefined;
  agentCoreThinkingLevel: string | undefined;
};
type Readers = {
  refreshRemoteModelCatalog(params: {
    config: object;
    force: true;
  }): Promise<Record<string, unknown>>;
  prepareRemoteModelCatalogStartupSnapshot(): Promise<unknown>;
  loadManifestModelCatalog(params: { config: object }): Entry[];
  hasProfileDefaultOrigin?(compat: Entry["compat"]): boolean;
  prepareProvisionalModelProfile?: (params: {
    config: object;
    provider: string;
    modelId: string;
    wireModelId: string;
    selectedModel: Entry;
    modelParams?: Entry["params"];
    runtime: "openclaw";
    policy: unknown;
  }) => unknown;
  resolveProviderModelProfilePolicy?: (params: { provider: string }) => unknown;
  ensurePluginRegistryLoaded(params: { config: object; scope: "all" }): Promise<void>;
  captureRuntimeConfigAsyncReader(): () => Promise<unknown>;
  normalizeThinkLevel?(level: string): string | undefined;
  resolveThinkingProfile(params: ThinkingParams): { levels: Array<{ id: string; label?: string }> };
  resolveThinkingSelectionForModel?: (params: ThinkingParams & { level?: string }) => {
    level: string;
    supported: boolean;
  };
  resolveThinkingDefaultForModel(params: ThinkingParams): string | undefined;
  resolveModelAsync(
    provider: string,
    modelId: string,
    agentDir: undefined,
    config: object,
    options: object,
  ): Promise<{ model?: Entry }>;
  registerProviderStreamForModel(params: object): StreamFn | undefined;
  applyExtraParamsToAgent(agent: { streamFn: StreamFn }, ...params: unknown[]): unknown;
} & (
  | {
      prepareEmbeddedThinking(level: string, model: Entry): EmbeddedThinking;
      mapThinkingLevelForProvider?: never;
      mapThinkingLevel?: never;
    }
  | {
      prepareEmbeddedThinking?: never;
      mapThinkingLevelForProvider(level: string, model: Entry): string | undefined;
      mapThinkingLevel(level: string | undefined): string | undefined;
    }
);
const READERS: Array<[keyof Readers, string?]> = [
  ["refreshRemoteModelCatalog"],
  ["prepareRemoteModelCatalogStartupSnapshot"],
  ["loadManifestModelCatalog"],
  ["ensurePluginRegistryLoaded"],
  ["captureRuntimeConfigAsyncReader"],
  ["resolveThinkingProfile", "function resolveModelThinkingProfile("],
  ["resolveThinkingDefaultForModel"],
  ["resolveModelAsync"],
  ["registerProviderStreamForModel"],
  ["applyExtraParamsToAgent"],
];
const found: Partial<Record<keyof Readers, unknown>> = {};
for (const [name, marker] of args.refreshOnly
  ? READERS.filter(([reader]) =>
      ["refreshRemoteModelCatalog", "captureRuntimeConfigAsyncReader"].includes(reader),
    )
  : READERS) {
  found[name] = await releasedExport(name, marker);
}
if (!args.refreshOnly) {
  found.prepareEmbeddedThinking = await releasedExport("prepareEmbeddedThinking", undefined, true);
  if (!found.prepareEmbeddedThinking) {
    for (const name of ["mapThinkingLevelForProvider", "mapThinkingLevel"] as const) {
      found[name] = await releasedExport(name);
    }
  }
  for (const name of [
    "resolveThinkingSelectionForModel",
    "normalizeThinkLevel",
    "hasProfileDefaultOrigin",
    "prepareProvisionalModelProfile",
    "resolveProviderModelProfilePolicy",
  ] as const) {
    found[name] = await releasedExport(name, undefined, true);
  }
}
// SAFETY: each entry is the release's own function of that source name; released dist ships no types.
const reader = found as Readers;
const llm = (await import(pathToFileURL(path.join(dist, "plugin-sdk/llm.js")).href)) as {
  streamSimple: StreamFn;
};

fs.writeFileSync(configPath, JSON.stringify(config));
await reader.captureRuntimeConfigAsyncReader()();
const refresh = await reader.refreshRemoteModelCatalog({ config, force: true });
const version = (
  JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as { version: string }
).version;
if (args.refreshOnly) {
  fs.writeFileSync(args.out, JSON.stringify({ version, refresh, rows: [] } satisfies ReleaseRun));
  process.exit(0);
}
await reader.prepareRemoteModelCatalogStartupSnapshot();
await reader.ensurePluginRegistryLoaded({ config, scope: "all" });
const [filterProvider, ...filterModel] = (args.filter ?? "").split("/");
const catalog = reader
  .loadManifestModelCatalog({ config })
  .filter(
    (entry) =>
      (!filterProvider || entry.provider === filterProvider) &&
      (filterModel.length === 0 || entry.id === filterModel.join("/")),
  );

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error("timed out")), REQUEST_TIMEOUT_MS).unref();
    }),
  ]);
}

async function runtimeModel(entry: Entry): Promise<{ source: string; model: Entry }> {
  const resolved = await reader.resolveModelAsync(entry.provider, entry.id, undefined, config, {
    skipAgentDiscovery: true,
    allowBundledStaticCatalogFallback: true,
  });
  return resolved.model
    ? { source: "resolver", model: resolved.model }
    : {
        source: "catalog-row",
        model: {
          ...entry,
          cost: entry.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      };
}

async function captureRequest(model: Entry, level: string) {
  let thinking: EmbeddedThinking;
  if (reader.prepareEmbeddedThinking) {
    thinking = reader.prepareEmbeddedThinking(level, model);
  } else {
    const providerThinkingLevel = reader.mapThinkingLevelForProvider(level, model);
    thinking = {
      providerThinkingLevel,
      agentCoreThinkingLevel: reader.mapThinkingLevel(providerThinkingLevel),
    };
  }
  const agent = {
    streamFn:
      reader.registerProviderStreamForModel({
        model,
        cfg: config,
        env: process.env,
        wrapProviderStream: true,
      }) ?? llm.streamSimple,
  };
  reader.applyExtraParamsToAgent(
    agent,
    config,
    model.provider,
    model.id,
    undefined,
    thinking.providerThinkingLevel,
    undefined,
    undefined,
    model,
    undefined,
    undefined,
    {},
  );
  uuidSequence = 0;
  const first = captured.length;
  let outcome: string;
  try {
    const stream = await agent.streamFn(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      {
        apiKey: SYNTHETIC_KEY,
        reasoning: thinking.agentCoreThinkingLevel,
        sessionId: SESSION_ID,
      },
    );
    const result = await withTimeout(stream.result());
    outcome = result.errorMessage
      ? `${result.stopReason}: ${result.errorMessage}`
      : String(result.stopReason);
  } catch (error) {
    outcome = `threw: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { calls: captured.slice(first), outcome };
}

const preferences = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "adaptive",
  ...["ultra", "persistent"].filter((level) => reader.normalizeThinkLevel?.(level) === level),
];
const { prepareProvisionalModelProfile, resolveProviderModelProfilePolicy } = reader;
const prepareProfile =
  prepareProvisionalModelProfile && resolveProviderModelProfilePolicy
    ? (entry: Entry) =>
        prepareProvisionalModelProfile({
          config,
          provider: entry.provider,
          modelId: entry.id,
          wireModelId: entry.id,
          selectedModel: entry,
          modelParams: entry.params,
          runtime: "openclaw",
          policy: resolveProviderModelProfilePolicy({ provider: entry.provider }),
        })
    : undefined;
const rows: RowObservation[] = [];
for (const entry of catalog) {
  const ref = `${entry.provider}/${entry.id}`;
  const profile = (runtime: "openclaw" | "codex") => {
    const params = {
      provider: entry.provider,
      model: entry.id,
      catalog: [entry],
      agentRuntime: runtime,
      providerPolicySource: "active" as const,
    };
    const { levels } = reader.resolveThinkingProfile(params);
    const select = runtime === "openclaw" ? reader.resolveThinkingSelectionForModel : undefined;
    const selectionParams = {
      ...params,
      preparedModelProfile: select && prepareProfile?.(entry),
    };
    return {
      offered: levels.map((level) => level.id),
      labels: Object.fromEntries(
        levels.flatMap(({ id, label }) => (label && label !== id ? [[id, label] as const] : [])),
      ),
      default: reader.resolveThinkingDefaultForModel(params) ?? null,
      catalogSelection: prepareProfile ? select?.(selectionParams).level : undefined,
      inherited:
        select &&
        Object.fromEntries(
          preferences.map((level) => {
            const selection = select({ ...selectionParams, level });
            return [level, { level: selection.level, supported: selection.supported }];
          }),
        ),
    };
  };
  const row: RowObservation = {
    model: ref,
    catalogDefault: entry.compat?.defaultThinkingLevel,
    catalogProfileDefault: reader.hasProfileDefaultOrigin?.(entry.compat)
      ? entry.compat?.defaultThinkingLevel
      : undefined,
    requests: {},
  };
  rows.push(row);
  if (entry.inference?.chat === false) {
    row.catalogEntry = entry;
    continue;
  }
  row.profiles = { openclaw: profile("openclaw"), codex: profile("codex") };
  try {
    const { source, model } = await runtimeModel(entry);
    row.source = source;
    row.runtimeModel = model;
    for (const level of row.profiles.openclaw.offered) {
      row.requests[level] = await captureRequest(model, level);
    }
  } catch (error) {
    row.error = error instanceof Error ? error.message : String(error);
  }
}

const run: ReleaseRun = {
  version,
  refresh,
  unavailable: [
    ...(reader.resolveThinkingSelectionForModel ? [] : ["inherited thinking selection"]),
    ...(reader.resolveThinkingSelectionForModel && !reader.normalizeThinkLevel
      ? ["host-only thinking preferences"]
      : []),
    ...(reader.resolveThinkingSelectionForModel && prepareProfile
      ? []
      : ["prepared catalog selection"]),
    ...(reader.hasProfileDefaultOrigin ? [] : ["catalog default origin"]),
  ],
  rows,
};
fs.writeFileSync(args.out, JSON.stringify(run));
plainServer.close();
tlsServer.close();
process.exit(0);
