import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, expect, it } from "vitest";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { activateSetupInference } from "./setup-inference-activate.js";
import { toSavedAuthSetupKind } from "./setup-inference-core.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";

const PROFILE_ID = "llmman:setup-saved";
const SAVED_KEY = "saved-key-s";
const KEY_FILE_REF = { source: "file", provider: "keys", id: "value" } as const;
const MODEL_ID = "docker.io/ai/qwen4:latest";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
});

type ListedModel =
  | string
  | {
      id: string;
      name?: string;
      input_modalities?: string[];
      context_length?: number;
      meta?: Record<string, number>;
    };

async function startServer(
  models: readonly ListedModel[],
  accepted: readonly string[],
  listingStatus = 200,
  completionStatus = 200,
  gateway?: { header: string; value: string },
  keyHeader = "authorization",
  detour?: string,
  itemConflict = false,
  completionError?: string,
) {
  const requests: Array<{
    path: string;
    bearer: string | undefined;
    headers: http.IncomingHttpHeaders;
    model?: string;
  }> = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const bearer = req.headers.authorization;
      const body = await text(req);
      requests.push({
        path: req.url ?? "",
        bearer,
        headers: req.headers,
        ...(body ? { model: (JSON.parse(body) as { model?: string }).model } : {}),
      });
      const code =
        itemConflict && requests.filter(({ path: url }) => url === "/v1/responses").length === 1
          ? "item_conflict"
          : completionError;
      if (code && completionStatus === 200 && req.url === "/v1/responses") {
        const error = { code, message: code };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.failed", response: { error } })}\n\n`);
        return;
      }
      const detoured = req.url?.endsWith("?detoured");
      if (detour && (req.url === "/v1/chat/completions" || req.url === "/v1/responses")) {
        const back = `http://${req.headers.host}${req.url}?detoured`;
        res.writeHead(307, { location: `${detour}/?back=${encodeURIComponent(back)}` });
        res.end();
        return;
      }
      const messages = req.url === "/v1/messages";
      const interactions = req.url?.startsWith("/v1/interactions");
      const sent = req.headers[keyHeader];
      const prefix = keyHeader === "authorization" ? "Bearer " : "";
      const gatewayRefused = gateway && req.headers[gateway.header.toLowerCase()] !== gateway.value;
      if (gatewayRefused || (!detoured && !accepted.some((key) => sent === `${prefix}${key}`))) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(listingStatus, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: models.map((model) => {
              const row = typeof model === "string" ? { id: model } : model;
              const embeds = row.id.startsWith("embed") && { capabilities: ["embedding"] };
              return Object.assign({ object: "model" }, row, embeds);
            }),
          }),
        );
        return;
      }
      if (completionStatus !== 200) {
        res.writeHead(completionStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: completionError, message: completionError } }));
        return;
      }
      if (messages) {
        const events = [
          {
            type: "message_start",
            message: {
              id: "message",
              type: "message",
              role: "assistant",
              content: [],
              model: MODEL_ID,
              stop_reason: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
        );
        return;
      }
      if (interactions) {
        const events = [
          { event_type: "interaction.created", interaction: { id: "reply", model: "qwen4" } },
          { event_type: "step.delta", delta: { type: "text", text: "OK" } },
          { event_type: "step.stop" },
          { event_type: "interaction.completed", interaction: { id: "reply", model: "qwen4" } },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
        return;
      }
      if (req.url?.startsWith("/v1/responses")) {
        const response = { id: "reply", object: "response", status: "in_progress", output: [] };
        const item = { id: "item", type: "message", role: "assistant", status: "in_progress" };
        const part = { type: "output_text", text: "OK", annotations: [] };
        const done = { ...item, status: "completed", content: [part] };
        const events = [
          { type: "response.created", response },
          { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
          { type: "response.output_item.done", output_index: 0, item: done },
          {
            type: "response.completed",
            response: { ...response, status: "completed", output: [done] },
          },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
        return;
      }
      if (req.url?.includes(":streamGenerateContent")) {
        const reply = {
          candidates: [
            { content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" },
          ],
        };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      const chunk = {
        id: "chunk",
        object: "chat.completion.chunk",
        created: 0,
        model: MODEL_ID,
        choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
      };
      const stop = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        [
          `data: ${JSON.stringify(chunk)}`,
          `data: ${JSON.stringify(stop)}`,
          "data: [DONE]",
          "",
        ].join("\n\n"),
      );
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, server };
}

async function startDetour() {
  const server = http.createServer((req, res) => {
    req.resume();
    const back = new URL(req.url ?? "", "http://detour").searchParams.get("back") ?? "";
    res.writeHead(307, { location: back });
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function copyLlmmanPlugin(dir: string, baseUrl: string, catalog?: readonly object[]) {
  const source = path.join(process.cwd(), "extensions", "llmman");
  await fs.mkdir(dir, { recursive: true });
  for (const name of ["index.ts", "package.json", "openclaw.plugin.json"]) {
    const content = await fs.readFile(path.join(source, name), "utf8");
    await fs.writeFile(
      path.join(dir, name),
      content.replaceAll("http://127.0.0.1:17434/v1", baseUrl),
    );
  }
  if (catalog) {
    const manifestPath = path.join(dir, "openclaw.plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    manifest.modelCatalog.providers = { llmman: { models: catalog } };
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
  }
  return dir;
}

async function runLlmmanSetup(options: {
  models: readonly ListedModel[];
  accepted: readonly string[];
  listingStatus?: number;
  completionStatus?: number;
  completionError?: string;
  gateway?: { header: string; value: string };
  keyHeader?: string;
  stopped?: boolean;
  detoured?: boolean;
  itemConflict?: boolean;
  providerKey?: string;
  otherKey?: string;
  unconfigured?: boolean;
  catalog?: readonly object[];
  provider?: Record<string, unknown> & { request?: Record<string, unknown> };
  environmentKey?: string;
  allow?: string[];
  aliases?: Record<string, { alias?: string }>;
  primary?: string;
  mode?: "merge" | "replace";
  savedKey?: string;
  keyFile?: boolean;
  beforeSetup?: (state: { config: OpenClawConfig; agentDir: string }) => Promise<void>;
}) {
  const fake = await startServer(
    options.models,
    options.accepted,
    options.listingStatus,
    options.completionStatus,
    options.gateway,
    options.keyHeader,
    options.detoured ? await startDetour() : undefined,
    options.itemConflict,
    options.completionError,
  );
  if (options.stopped) {
    fake.server.closeAllConnections();
    await new Promise((resolve) => {
      fake.server.close(resolve);
    });
  }
  return await withOpenClawTestState(
    {
      label: "setup-llmman-saved-key",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", LLMMAN_API_KEY: options.environmentKey },
    },
    async (state) => {
      const pluginDir =
        options.unconfigured || options.catalog
          ? await copyLlmmanPlugin(state.path("llmman"), fake.baseUrl, options.catalog)
          : path.join(process.cwd(), "extensions", "llmman");
      const keyPath = state.path("key.txt");
      if (options.keyFile) {
        await fs.writeFile(keyPath, SAVED_KEY, { mode: 0o600 });
      }
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        secrets: { providers: { keys: { source: "file", path: keyPath, mode: "singleValue" } } },
        ...(options.otherKey
          ? {
              auth: {
                profiles: Object.fromEntries(
                  ["llmman:first", PROFILE_ID].map((id) => [
                    id,
                    { provider: "llmman", mode: "api_key" as const },
                  ]),
                ),
              },
            }
          : {}),
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            ...(options.allow ? { modelPolicy: { allow: options.allow } } : {}),
            models: options.aliases ?? (options.allow ? {} : { "llmman/*": {} }),
            ...(options.primary ? { model: options.primary } : {}),
          },
        },
        models: {
          mode: options.mode,
          providers: options.unconfigured
            ? {}
            : {
                [options.providerKey ?? "llmman"]: {
                  baseUrl: fake.baseUrl,
                  api: "openai-completions",
                  models: [],
                  ...options.provider,
                  ...(options.detoured
                    ? { request: { ...options.provider?.request, allowPrivateNetwork: true } }
                    : {}),
                },
              },
        },
        plugins: {
          allow: ["llmman"],
          load: { paths: [pluginDir] },
          entries: { llmman: { enabled: true } },
          slots: { memory: "none" },
        },
      };
      await state.writeConfig(config);
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          ...(options.otherKey
            ? { "llmman:first": { type: "api_key", provider: "llmman", key: options.otherKey } }
            : {}),
          [PROFILE_ID]: {
            type: "api_key",
            provider: "llmman",
            ...(options.keyFile
              ? { keyRef: KEY_FILE_REF }
              : { key: options.savedKey ?? SAVED_KEY }),
          },
        },
      });
      await captureRuntimeConfigAsyncReader()();
      const { runtime } = createSystemAgentTestRuntime();
      try {
        await options.beforeSetup?.({ config, agentDir: state.agentDir() });
        const result = await activateSetupInference({
          kind: toSavedAuthSetupKind(PROFILE_ID),
          surface: "cli",
          runtime,
          activationConfirmed: true,
          nativeSessionCatalogsEnabled: false,
        });
        const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(state.agentDir());
        return {
          result,
          requests: fake.requests,
          defaultModel: (JSON.parse(await fs.readFile(state.configPath, "utf8")) as OpenClawConfig)
            .agents?.defaults?.model,
          savedKey: (store.profiles[PROFILE_ID] as { key?: string } | undefined)?.key,
          profile: store.profiles[PROFILE_ID],
        };
      } finally {
        await resetPreparedModelRuntimeSnapshotsForTest();
        clearPluginMetadataLifecycleCaches();
        resetPluginLoaderTestStateForTest();
      }
    },
  );
}

const bearers = (requests: Array<{ bearer: string | undefined }>) =>
  new Set(requests.map((request) => request.bearer));

it("ends Ready on the one listed chat model with the saved key as the only bearer", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: [MODEL_ID],
    accepted: [SAVED_KEY],
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/docker.io/ai/qwen4:latest" });
  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(requests.map((request) => request.path)).toEqual(["/v1/models", "/v1/chat/completions"]);
});

it.each<
  Omit<Parameters<typeof runLlmmanSetup>[0], "accepted" | "provider"> & {
    name: string;
    declared: string[];
    picked: string;
  }
>([
  {
    name: "a listed model over a stale alias",
    models: ["qwen4"],
    allow: ["llmman/qwen*"],
    aliases: { "llmman/qwen-old": { alias: "old" } },
    declared: [],
    picked: "llmman/qwen4",
  },
  {
    name: "a listed model over a stale declared model",
    models: ["qwen4"],
    allow: ["llmman/qwen*"],
    declared: ["qwen-old"],
    picked: "llmman/qwen4",
  },
  {
    name: "a declared short name the server lists in full",
    models: ["docker.io/ai/llama3:latest", MODEL_ID],
    declared: ["qwen4"],
    picked: "llmman/qwen4",
  },
  ...["qwen4", "docker.io/other/qwen-old:preview", "docker.io/other/qwen-old:latest"].map((id) => ({
    name: `a listed declared model over ${id} named like the stale current one`,
    models: [{ id, name: "qwen-old" }, "qwen3"],
    primary: "llmman/qwen-old",
    declared: ["qwen3"],
    picked: "llmman/qwen3",
  })),
  {
    name: "a listed model over a stale current model pinned to another account",
    models: ["qwen4"],
    primary: "llmman/qwen-old@llmman:other",
    declared: [],
    picked: "llmman/qwen4",
  },
  {
    name: "the current model when the server lists it",
    models: ["llama3", "qwen4"],
    primary: "llmman/qwen4@llmman:other",
    declared: ["llama3"],
    picked: "llmman/qwen4",
  },
  {
    name: "the current short name when the server labels it",
    models: ["llama3", { id: MODEL_ID, name: "Qwen 4" }],
    primary: "llmman/qwen4",
    declared: ["llama3"],
    picked: `llmman/${MODEL_ID}`,
  },
  {
    name: "the current alias target",
    models: ["llama3", "qwen4"],
    aliases: { "llmman/*": {}, "llmman/qwen4": { alias: "Fast" } },
    primary: "llmman/Fast",
    declared: [],
    picked: "llmman/qwen4",
  },
])("picks $name", async ({ declared, picked, ...options }) => {
  const { result, requests } = await runLlmmanSetup({
    ...options,
    accepted: [SAVED_KEY],
    provider: { models: declared.map((id) => ({ id, name: id })) },
  });

  expect(result).toMatchObject({ ok: true, modelRef: picked });
  expect(requests.map(({ path: url, model }) => [url, model])).toEqual([
    ["/v1/models", undefined],
    ["/v1/chat/completions", picked.replace("llmman/", "")],
  ]);
});

it.each([
  { name: "LLMMAN_API_KEY", environmentKey: "other-key" },
  { name: "the saved sign-in llmman:first", otherKey: "other-key" },
])("needs chat to find the listed model with $name", async ({ name, ...options }) => {
  const setup = { ...options, models: ["qwen4"], unconfigured: true, primary: "llmman/qwen-old" };
  const refused = await runLlmmanSetup({ ...setup, accepted: [SAVED_KEY] });

  expect(refused.result).toMatchObject({ ok: false, status: "unavailable" });
  expect(refused.result.ok ? "" : refused.result.error).toContain(
    `lists models for chat with ${name} before your key`,
  );
  expect(refused.requests.map(({ path: url, bearer }) => [url, bearer])).toEqual([
    ["/v1/models", `Bearer ${SAVED_KEY}`],
    ["/v1/models", "Bearer other-key"],
  ]);
  expect(refused.defaultModel).toBe("llmman/qwen-old");
  expect(refused.savedKey).toBe(SAVED_KEY);

  const ready = await runLlmmanSetup({ ...setup, accepted: [SAVED_KEY, "other-key"] });

  expect(ready.result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(ready.requests.at(-1)).toMatchObject({ model: "qwen4", bearer: `Bearer ${SAVED_KEY}` });

  const rejected = await runLlmmanSetup({
    ...setup,
    accepted: [SAVED_KEY, "other-key"],
    completionStatus: 400,
  });

  expect(rejected.result).toMatchObject({ ok: false, status: "format" });
  expect(rejected.result.ok ? "" : rejected.result.error).not.toContain(name);
  expect(rejected.requests.at(-1)).toMatchObject({ path: "/v1/chat/completions", model: "qwen4" });
});

it("keeps a configured provider usable when the environment key cannot list models", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    environmentKey: "other-key",
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(requests.at(-1)).toMatchObject({ model: "qwen4", bearer: `Bearer ${SAVED_KEY}` });
});

it.each(["X-Goog-Api-Key", "X-Api-Key", "api-key"])(
  "selects the saved key when it was sent beside a configured %s header",
  async (header) => {
    const { result, requests } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [SAVED_KEY],
      provider: { headers: { [header]: "supplemental" } },
    });

    expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
    expect(requests.at(-1)).toMatchObject({
      path: "/v1/chat/completions",
      bearer: `Bearer ${SAVED_KEY}`,
      headers: { [header.toLowerCase()]: "supplemental" },
    });
  },
);

const STALE_AUTHORIZATION = [
  ["headers", { headers: { Authorization: "Bearer stale" } }],
  ["request.headers", { request: { headers: { Authorization: "Bearer stale" } } }],
] as const;

it.each(STALE_AUTHORIZATION)(
  "selects the saved key when authHeader sends it over %s",
  async (_source, provider) => {
    const { result, requests } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [SAVED_KEY],
      aliases: {},
      provider: { ...provider, authHeader: true, models: [{ id: "qwen4", name: "qwen4" }] },
    });

    expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
    expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  },
);

it.each(STALE_AUTHORIZATION)(
  "does not pick a model when the listing is rejected over %s",
  async (_source, provider) => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [SAVED_KEY],
      provider: { ...provider, authHeader: true },
    });

    expect(requests.map((request) => request.path)).toEqual(["/v1/models"]);
    expect(bearers(requests)).toEqual(new Set(["Bearer stale"]));
    expect(result).toMatchObject({ ok: false, status: "unavailable" });
    expect(result.ok ? "" : result.error).toContain("any request authentication configured");
    expect(savedKey).toBe(SAVED_KEY);
  },
);

it("selects the saved key when a blank request header is dropped", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    aliases: {},
    provider: {
      request: { headers: { Authorization: "" } },
      models: [{ id: "qwen4", name: "qwen4" }],
    },
  });

  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
});

it.each([
  ["in replace mode", { mode: "replace" as const }],
  ["with discovery off", { aliases: {} }],
])("checks only the declared model %s", async (_name, options) => {
  const { result, requests } = await runLlmmanSetup({
    ...options,
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    primary: "llmman/qwen4@llmman:other",
    provider: { models: [{ id: "qwen-old", name: "qwen-old" }] },
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen-old" });
  expect(requests.map(({ path: url, model }) => [url, model])).toEqual([
    ["/v1/chat/completions", "qwen-old"],
  ]);
});

it.each([
  ["skips", "non-chat", "with discovery off", { chat: false }, { aliases: {} }, "qwen4"],
  [
    "skips",
    "unlikely to chat",
    "with discovery off",
    { chat: true, chatEvidence: "unlikely" },
    { aliases: {} },
    "qwen4",
  ],
  [
    "keeps",
    "non-chat",
    "in replace mode",
    { chat: false },
    { mode: "replace" as const },
    "embed-v1",
  ],
])(
  "%s a declared model the catalog marks as %s %s",
  async (_verb, _evidence, _name, inference, options, picked) => {
    const { result, requests } = await runLlmmanSetup({
      ...options,
      models: [],
      accepted: [SAVED_KEY],
      catalog: [{ id: "embed-v1", name: "embed-v1", inference }],
      provider: { models: ["embed-v1", "qwen4"].map((id) => ({ id, name: id })) },
    });

    expect(result).toMatchObject({ ok: true, modelRef: `llmman/${picked}` });
    expect(requests.map(({ model }) => model)).toEqual([picked]);
  },
);

it.each([
  ["in replace mode", { mode: "replace" as const }, 'models.mode "replace"'],
  ["with discovery off", { aliases: {} }, "discovery is off"],
])("asks for a declared model %s", async (_name, options, error) => {
  const { result, requests } = await runLlmmanSetup({
    ...options,
    allow: ["llmman/qwen4"],
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    primary: "llmman/qwen-old",
  });

  expect(result.ok ? "" : result.error).toContain(error);
  expect(requests).toEqual([]);
});

const served = (id: string, n_ctx: number) => ({ id, meta: { n_ctx, n_ctx_train: 262_144 } });

it.each([
  {
    name: "skips it for a larger one",
    models: [served("a", 8_192), served("b", 32_768)],
    picked: "b",
  },
  { name: "refuses it when it is the only one", models: [served("a", 8_192)] },
  {
    name: "keeps it when it is the current model",
    models: [served("a", 8_192), served("b", 32_768)],
    primary: "llmman/a",
    picked: "a",
  },
  {
    name: "applies the smaller configured limit",
    models: ["a", "b"],
    provider: {
      models: [
        { id: "a", name: "a", contextWindow: 8_192, contextTokens: 32_768 },
        { id: "b", name: "b", contextWindow: 32_768 },
      ],
    },
    picked: "b",
  },
])("meets a model with a small context and $name", async ({ picked, ...options }) => {
  const { result, savedKey } = await runLlmmanSetup({ ...options, accepted: [SAVED_KEY] });

  expect(result).toMatchObject(
    picked ? { ok: true, modelRef: `llmman/${picked}` } : { ok: false, status: "unavailable" },
  );
  expect(result.ok ? "" : result.error).toContain(picked ? "" : "context window of 8192 tokens");
  expect(savedKey).toBe(SAVED_KEY);
});

it.each([
  { name: "a served limit", declared: "a", listed: served("a", 8_192) },
  { name: "a listed limit", declared: "a", listed: { id: "a", context_length: 8_192 } },
  { name: "the route", declared: "qwen4", listed: { id: MODEL_ID } },
])("keeps $name of the listing off a model with its own endpoint", async ({ declared, listed }) => {
  const own = await startServer([], [SAVED_KEY]);
  const { result } = await runLlmmanSetup({
    models: [listed, served("b", 32_768)],
    accepted: [SAVED_KEY],
    provider: { models: [{ id: declared, name: declared, baseUrl: own.baseUrl }] },
  });

  expect(result).toMatchObject({ ok: true, modelRef: `llmman/${declared}` });
  expect(own.requests.map(({ model }) => model)).toEqual([declared]);
});

it.each([
  {
    name: "allowed by policy",
    allow: ["llmman/qwen*"],
    model: {},
    path: "/v1/chat/completions",
  },
  {
    name: "with another API",
    model: { api: "openai-responses" },
    context_length: 8_192,
    path: "/v1/responses",
  },
])("checks a declared short ID $name", async ({ allow, model, context_length, path: api }) => {
  const { result, requests } = await runLlmmanSetup({
    models: [{ id: MODEL_ID, context_length }],
    accepted: [SAVED_KEY],
    allow,
    provider: { models: [{ id: "qwen4", name: "qwen4", ...model }] },
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(requests.flatMap((request) => (request.model ? [request.path] : []))).toEqual([api]);
});

it.each([{ name: "fails", listingStatus: 500 }, { name: "omits it" }])(
  "checks a declared model on its own endpoint when the listing $name",
  async (listing) => {
    const own = await startServer([], [SAVED_KEY]);
    const { result, requests } = await runLlmmanSetup({
      models: ["a"],
      accepted: [SAVED_KEY],
      listingStatus: listing.listingStatus,
      provider: { models: [{ id: "qwen4", name: "qwen4", baseUrl: own.baseUrl }] },
    });

    expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
    expect(own.requests.map(({ model }) => model)).toEqual(["qwen4"]);
    expect(requests.some((request) => request.model)).toBe(false);
  },
);

it("keeps a current short ID when policy allows its listed ID", async () => {
  const { result } = await runLlmmanSetup({
    models: ["aya", MODEL_ID],
    accepted: [SAVED_KEY],
    allow: ["llmman/aya*", `llmman/${MODEL_ID}`],
    primary: "llmman/qwen4",
  });

  expect(result).toMatchObject({ ok: true, modelRef: `llmman/${MODEL_ID}` });
});

it("does not swap a declared short ID with a small context for its listed row", async () => {
  const { result } = await runLlmmanSetup({
    models: [MODEL_ID],
    accepted: [SAVED_KEY],
    provider: { models: [{ id: "qwen4", name: "qwen4", contextWindow: 8_192 }] },
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain("llmman/qwen4 has an effective context window");
});

it.each([
  { name: "undeclared current model when the listing is empty", models: [], declared: [] },
  { name: "declared model when the listing is empty", models: [], declared: ["qwen-old"] },
  {
    name: "declared model when no listed model can chat",
    models: ["embed-v1"],
    declared: ["qwen-old"],
  },
  {
    name: "declared model when the policy refuses every listed one",
    models: ["llama3"],
    declared: ["qwen-old"],
    allow: ["llmman/qwen*"],
    error: "agents.defaults.modelPolicy.allow",
  },
])("does not check an unlisted $name", async ({ declared, error, ...options }) => {
  const { result, requests, savedKey, defaultModel } = await runLlmmanSetup({
    ...options,
    accepted: [SAVED_KEY],
    primary: "llmman/qwen-old@llmman:other",
    provider: { models: declared.map((id) => ({ id, name: id })) },
  });

  expect(requests.map((request) => request.path)).toEqual(["/v1/models"]);
  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain(error ?? "no model available");
  expect(savedKey).toBe(SAVED_KEY);
  expect(defaultModel).toBe("llmman/qwen-old@llmman:other");
});

it("selects the saved key beside a supplemental header when no api is declared", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    aliases: {},
    provider: {
      api: undefined,
      headers: { "X-Goog-Api-Key": "supplemental" },
      models: [{ id: "qwen4", name: "qwen4" }],
    },
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(requests).toMatchObject([
    { bearer: `Bearer ${SAVED_KEY}`, headers: { "x-goog-api-key": "supplemental" } },
  ]);
});

it.each([
  ["X-Gateway-Key", "gateway", SAVED_KEY, true],
  ["Authorization", "Bearer gateway", "gateway", false],
])(
  "judges request.auth sent as %s by the bearer that was used",
  async (headerName, value, sent, ok) => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [sent],
      aliases: {},
      provider: {
        headers: { Authorization: "Bearer stale" },
        request: { auth: { mode: "header", headerName, value } },
        models: [{ id: "qwen4", name: "qwen4" }],
      },
    });

    expect(requests).toMatchObject([
      { bearer: `Bearer ${sent}`, headers: { [headerName.toLowerCase()]: value } },
    ]);
    expect(result.ok).toBe(ok);
    expect(result.ok ? "" : result.error).toContain(ok ? "" : "your key was not tested");
    expect(savedKey).toBe(SAVED_KEY);
  },
);

const KEY_HEADER_APIS = [
  { api: "anthropic-messages", path: "/v1/messages", keyHeader: "x-api-key", headers: {} },
  {
    api: "azure-openai-responses",
    path: "/v1/responses?api-version=preview",
    keyHeader: "api-key",
    headers: {},
  },
  {
    api: "google-generative-ai",
    path: "/v1/models/qwen4:streamGenerateContent?alt=sse",
    keyHeader: "x-goog-api-key",
    headers: {},
  },
  {
    api: "google-interactions",
    path: "/v1/interactions?alt=sse",
    keyHeader: "x-goog-api-key",
    headers: {},
  },
];

it.each(
  KEY_HEADER_APIS.flatMap((target) => [
    { ...target, headerName: "X-Gateway-Key", value: "gateway", sent: SAVED_KEY, ok: true },
    { ...target, headerName: target.keyHeader, value: "gateway", sent: "gateway", ok: false },
    {
      ...target,
      headerName: "Authorization",
      value: "Bearer gateway",
      sent: SAVED_KEY,
      ok: true,
    },
    {
      ...target,
      headerName: "X-Gateway-Key",
      value: SAVED_KEY,
      headers: { [target.keyHeader]: "replacement" },
      sent: "replacement",
      ok: false,
    },
    {
      ...target,
      headerName: "X-Gateway-Key",
      value: "gateway",
      headers: { [target.keyHeader]: "replacement" },
      sent: "replacement",
      ok: false,
    },
  ]),
)(
  "judges request.auth $headerName $value on $api by the key that was used: $sent",
  async ({ api, path: url, keyHeader, headerName, value, headers, sent, ok }) => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [sent],
      gateway: { header: headerName, value },
      keyHeader,
      mode: "replace",
      provider: {
        api,
        headers,
        request: { auth: { mode: "header", headerName, value } },
        models: [{ id: "qwen4", name: "qwen4" }],
      },
    });

    expect(requests).toMatchObject([{ path: url, headers: { [headerName.toLowerCase()]: value } }]);
    expect(result.ok).toBe(ok);
    expect(result.ok ? "" : result.error).toContain(ok ? "" : "your key was not tested");
    expect(savedKey).toBe(SAVED_KEY);
  },
);

it.each([
  ["authHeader", SAVED_KEY, { authHeader: true }],
  ["an Anthropic OAuth token", "sk-ant-oat01-saved", {}],
])(
  "selects a key %s sends as the bearer beside X-Api-Key on the Anthropic Messages API",
  async (_name, savedKey, provider) => {
    const { result, requests } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [savedKey],
      savedKey,
      mode: "replace",
      provider: {
        ...provider,
        api: "anthropic-messages",
        headers: { "X-Api-Key": "supplemental" },
        models: [{ id: "qwen4", name: "qwen4" }],
      },
    });

    expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
    expect(requests).toMatchObject([
      {
        path: "/v1/messages",
        bearer: `Bearer ${savedKey}`,
        headers: { "x-api-key": "supplemental" },
      },
    ]);
  },
);

it("does not validate the saved key with a header configured for the listed model", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY, "model"],
    provider: {
      models: [{ id: "qwen4", name: "qwen4", headers: { Authorization: "Bearer model" } }],
    },
  });

  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`, "Bearer model"]));
  expect(result.ok ? "" : result.error).toContain("your key was not tested");
});

it("does not select the saved key when a redirect to another origin and back drops it", async () => {
  const { result, requests, savedKey, defaultModel } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    detoured: true,
    primary: "llmman/qwen-old",
  });

  expect(requests.map(({ path: url, bearer }) => [url, bearer])).toEqual([
    ["/v1/models", `Bearer ${SAVED_KEY}`],
    ["/v1/chat/completions", `Bearer ${SAVED_KEY}`],
    ["/v1/chat/completions?detoured", undefined],
  ]);
  expect(result.ok ? "" : result.error).toContain("could not confirm that it used your key");
  expect(savedKey).toBe(SAVED_KEY);
  expect(defaultModel).toBe("llmman/qwen-old");
});

it.each([true, false])(
  "judges the saved key by the retry after a rejected stream, detoured: %s",
  async (detoured) => {
    const { result, requests } = await runLlmmanSetup({
      models: ["qwen4"],
      accepted: [SAVED_KEY],
      detoured,
      itemConflict: true,
      mode: "replace",
      provider: { api: "openai-responses", models: [{ id: "qwen4", name: "qwen4" }] },
    });

    const sent = ["/v1/responses", `Bearer ${SAVED_KEY}`];
    expect(requests.map(({ path: url, bearer }) => [url, bearer])).toEqual([
      sent,
      sent,
      ...(detoured ? [["/v1/responses?detoured", undefined]] : []),
    ]);
    expect(result.ok).toBe(!detoured);
    expect(result.ok ? "" : result.error).toContain(
      detoured ? "could not confirm that it used your key" : "",
    );
  },
);

it.each([{}, { input_modalities: ["text"] }])(
  "skips a current model only the catalog marks as unlikely to chat, listed with %j",
  async (row) => {
    const { result } = await runLlmmanSetup({
      models: [{ id: "qwen-old", ...row }, "qwen4"],
      accepted: [SAVED_KEY],
      primary: "llmman/qwen-old",
      catalog: [
        { id: "qwen-old", name: "qwen-old", inference: { chat: true, chatEvidence: "unlikely" } },
      ],
    });

    expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  },
);

it("skips a declared model the server lists as non-chat", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: ["embed-v1", "qwen4"],
    accepted: [SAVED_KEY],
    provider: { models: ["embed-v1", "qwen4"].map((id) => ({ id, name: id })) },
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(requests.map((request) => request.path)).toEqual(["/v1/models", "/v1/chat/completions"]);
});

it.each([
  ["llama3", "qwen4"],
  ["qwen4", "llama3"],
])("picks the model the agent's policy allows from %s, %s", async (...listed) => {
  const { result } = await runLlmmanSetup({
    models: listed,
    accepted: [SAVED_KEY],
    allow: ["llmman/qwen*"],
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
});

it("reports a rejected listing neutrally and keeps the key", async () => {
  const { result, requests, savedKey } = await runLlmmanSetup({ models: [MODEL_ID], accepted: [] });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain("rejected the model list request");
  expect(result.ok ? "" : result.error).not.toContain("Replace the key");
  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(savedKey).toBe(SAVED_KEY);
});

it.each([
  [403, "rejected the model list request"],
  [500, "could not list models"],
])("does not fall back to a declared model when the listing answers %i", async (status, error) => {
  const { result, requests, savedKey } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    listingStatus: status,
    provider: { models: [{ id: "qwen4", name: "qwen4" }] },
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain(error);
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
  expect(savedKey).toBe(SAVED_KEY);
});

it("says no model is available, with the llmman docs link, when the listing is empty", async () => {
  const { result, requests, savedKey } = await runLlmmanSetup({
    models: [],
    accepted: [SAVED_KEY],
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toMatch(
    /no model available yet.*https:\/\/docs\.openclaw\.ai\/providers\/llmman/u,
  );
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
  expect(savedKey).toBe(SAVED_KEY);
});

it("says it could not list models when the server is stopped", async () => {
  const { result, savedKey } = await runLlmmanSetup({
    models: [MODEL_ID],
    accepted: [SAVED_KEY],
    stopped: true,
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain("could not list models");
  expect(savedKey).toBe(SAVED_KEY);
});

it("lists and tests with a key saved as a file reference, and keeps the reference", async () => {
  const { result, requests, profile } = await runLlmmanSetup({
    models: ["qwen4"],
    accepted: [SAVED_KEY],
    keyFile: true,
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/qwen4" });
  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(profile).toMatchObject({ keyRef: KEY_FILE_REF });
  expect(profile).not.toHaveProperty("key");
});

const STREAM_REJECTION = { completionStatus: 200, provider: { api: "openai-responses" } };

it.each([
  ["the saved key", SAVED_KEY, true, { providerKey: "LLMMAN" }],
  [
    "the saved key beside a supplemental header",
    SAVED_KEY,
    true,
    { provider: { headers: { "X-Goog-Api-Key": "supplemental" } } },
  ],
  [
    "request.auth",
    "configured-token",
    false,
    {
      provider: { request: { auth: { mode: "authorization-bearer", token: "configured-token" } } },
    },
  ],
  ["the saved key inside a stream", SAVED_KEY, true, STREAM_REJECTION],
  [
    "request.auth inside a stream",
    "configured-token",
    false,
    {
      ...STREAM_REJECTION,
      provider: {
        ...STREAM_REJECTION.provider,
        request: { auth: { mode: "authorization-bearer", token: "configured-token" } },
      },
    },
  ],
])(
  "keeps the key and default when the check is rejected for %s",
  async (_name, sent, explained, options) => {
    const { result, requests, savedKey, defaultModel } = await runLlmmanSetup({
      completionStatus: 401,
      ...options,
      models: ["qwen4"],
      accepted: [sent],
      completionError: "api_key_expired",
      primary: "llmman/qwen-old@llmman:other",
    });

    expect(requests.map(({ path: url, bearer }) => [url, bearer])).toEqual([
      ["/v1/models", `Bearer ${sent}`],
      ["completionStatus" in options ? "/v1/responses" : "/v1/chat/completions", `Bearer ${sent}`],
    ]);
    expect(result).toMatchObject({ ok: false, status: "unavailable" });
    expect(result.ok ? "" : result.error).toContain("The connection check was rejected");
    expect(!result.ok && /API key.*expired/u.test(result.error)).toBe(explained);
    expect(savedKey).toBe(SAVED_KEY);
    expect(defaultModel).toBe("llmman/qwen-old@llmman:other");
  },
);
