import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAiTransportHost,
  getDefaultAiTransportHost,
  runWithAiTransportHost,
  type Context,
} from "@openclaw/ai";
import { registerSessionResourceCleanup } from "@openclaw/ai/internal/runtime";
import { createAnthropicMessagesTransportStreamFn } from "@openclaw/ai/transports";
import { build } from "esbuild";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerModelEvent } from "../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { sealSecretSentinel } from "../secrets/sentinel.js";
import { createNativeInferenceStreamGuard } from "./native-inference-stream.js";
import {
  createNativeModelObservation,
  observeNativeModelFetch,
} from "./native-model-observation.js";
import { NativeRuntimeConfigSchema, type NativeRuntimeConfig } from "./native-runtime-config.js";
import { buildNativeRuntimeFetch } from "./native-runtime-transport.js";
import {
  createNativeRuntime,
  type NativeRuntime,
  type NativeRuntimeResolved,
} from "./native-runtime.js";
import {
  closeNativeServers,
  listenNativeServer,
  nativeProviderFixture,
} from "./native-worker.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runtimes: NativeRuntime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    runtime.close();
  }
  await closeNativeServers(servers);
});
const binding = {
  workspacePath: undefined,
  sessionId: "session",
};
const selection = { provider: "openai", modelId: "local-model" };
const turn = { binding, selection };
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };

function configFor(
  workspace = tempDirs.make("native-runtime-"),
  baseUrl = "http://127.0.0.1:1/v1",
): NativeRuntimeConfig {
  return {
    models: [
      {
        provider: "openai",
        id: "local-model",
        api: "openai-completions",
        baseUrl,
        contextWindow: 8192,
        maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        headers: { "x-startup": "startup" },
      },
    ],
    workspace,
  };
}
async function start(config = configFor(), credential = "fixture-key") {
  const runtime = await createNativeRuntime(config, {
    "openai/local-model": credential,
    "openai/other-model": credential,
    "openai/second-model": credential,
  });
  runtimes.push(runtime);
  return runtime;
}
const providerServer = () =>
  nativeProviderFixture(servers, "local-model", () => "native response", "native response");
const bundles = useAutoCleanupTempDirTracker(afterAll);
let probeEntry: string;
beforeAll(async () => {
  probeEntry = path.join(bundles.make("native-owner-probe-"), "probe.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./native-runtime.test-support.ts", import.meta.url))],
    outfile: probeEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire as createNativeProbeRequire } from "node:module"; const require = createNativeProbeRequire(import.meta.url);',
    },
  });
});
async function probe(config: NativeRuntimeConfig, env: NodeJS.ProcessEnv) {
  const root = tempDirs.make("native-probe-startup-");
  const file = path.join(root, "runtime.json");
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, [probeEntry, file], {
    cwd: root,
    env,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let result: Record<string, unknown> | undefined;
  child.on("message", (message) => {
    result = message as Record<string, unknown>;
  });
  const [code] = await once(child, "exit");
  if (code !== 0 || !result) {
    throw new Error("Native owner probe failed: " + code);
  }
  return result;
}

describe("native runtime startup authority", () => {
  it("guards configured headers and HTTP-normalized credential values", async () => {
    const config = configFor();
    config.models[0]!.headers = {
      "x-route": "synthetic-route",
      "x-session": "synthetic-custom-auth",
      "x-short": "abcdefghi",
      "x-api-key": "  synthetic-header-secret  ",
    };
    const runtime = await start(config, "synthetic-http-secret  ");
    await runtime.withTurn(turn, async (resolved) => {
      expect(() => resolved.assertProtocolSafe({ role: "assistant" })).not.toThrow();
      expect(
        ["ordinaryz", "synthetic-custom-", "a", "abcdefg"].map(resolved.hasCredentialPrefix),
      ).toEqual([false, true, true, true]);
      const headers = new Headers({
        Authorization: "Bearer synthetic-http-secret  ",
        ...config.models[0]!.headers,
      });
      expect(headers.get("authorization")).toBe("Bearer synthetic-http-secret");
      expect(headers.get("x-api-key")).toBe("synthetic-header-secret");
      for (const secret of [
        "synthetic-custom-auth",
        headers.get("authorization")!.slice("Bearer ".length),
        headers.get("x-api-key")!,
      ]) {
        expect(() => resolved.assertProtocolSafe({ text: secret })).toThrow(
          "Native credential appeared",
        );
        expect(resolved.hasCredentialPrefix(secret.slice(0, -1))).toBe(true);
      }
    });
  });
  it("preserves and freezes explicit local pricing and thinking mappings", async () => {
    const config = configFor();
    const cost = { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 };
    const thinkingLevelMap = { xhigh: "xhigh", max: "max", low: null };
    const input = { ...config, models: [{ ...config.models[0]!, cost, thinkingLevelMap }] };
    const pending = start(input);
    cost.input = 999;
    thinkingLevelMap.xhigh = "high";
    const runtime = await pending;
    await runtime.withTurn(turn, async ({ model: selected }) => {
      expect(selected.cost).toEqual({ input: 2, output: 4, cacheRead: 1, cacheWrite: 3 });
      expect(selected.thinkingLevelMap).toEqual({ xhigh: "xhigh", max: "max", low: null });
      expect(Object.isFrozen(selected.cost)).toBe(true);
      expect(Object.isFrozen(selected.thinkingLevelMap)).toBe(true);
    });
  });
  it("settles its own resources and revokes escaped streams on success, failure, and close", async () => {
    const runtime = await start();
    const cleaned: Array<string | undefined> = [];
    const unregister = registerSessionResourceCleanup((id) => cleaned.push(id));
    try {
      for (const failure of [false, true]) {
        let saved: NativeRuntimeResolved | undefined;
        const pending = runtime.withTurn(turn, async (resolved) => {
          saved = resolved;
          expect(cleaned).toHaveLength(failure ? 1 : 0);
          if (failure) {
            throw new Error("native failure");
          }
        });
        if (failure) {
          await expect(pending).rejects.toThrow("native failure");
        } else {
          await pending;
        }
        await expect(saved!.streamFn(saved!.model, context)).rejects.toThrow("turn is closed");
      }
      expect(cleaned).toHaveLength(2);
      expect(new Set(cleaned).size).toBe(2);
      for (const id of cleaned) {
        expect(typeof id).toBe("string");
        expect(id).not.toBe(binding.sessionId);
      }
      await expect(
        runtime.withTurn(turn, async (resolved) => {
          runtime.close();
          await expect(resolved.streamFn(resolved.model, context)).rejects.toThrow(
            "runtime is closed",
          );
        }),
      ).rejects.toThrow("runtime is closed");
      await expect(runtime.withTurn(turn, async () => {})).rejects.toThrow("runtime is closed");
      runtime.close();
    } finally {
      unregister();
    }
  });
  const expectSingleAttempt = (
    records: WorkerModelEvent[],
    httpStatus: number,
    stage: "succeeded" | "failed" = "failed",
  ) => {
    const modelCallId = records[0]?.modelCallId;
    expect(records).toEqual([
      { modelCallId, stage: "started" },
      { modelCallId, stage: "attempt", attempt: 1, httpStatus },
      { modelCallId, stage },
    ]);
  };
  it.each([
    ["google-interactions", "sdk", "/v1beta/", "/v1beta/interactions"],
    ["anthropic-messages", "sdk", "/proxy", "/proxy/v1/messages"],
    ["anthropic-messages", "sdk", "/proxy/v1", "/proxy/v1/v1/messages"],
    ["anthropic-messages", "transport", "/proxy", "/proxy/v1/messages"],
    ["anthropic-messages", "transport", "/proxy/v1", "/proxy/v1/messages"],
    ["anthropic-messages", "transport", "/proxy/v1/", "/proxy/v1/messages"],
  ] as const)(
    "counts %s %s attempts with the configured base %s",
    async (api, route, base, expectedPath) => {
      const requests: string[] = [];
      const port = await listenNativeServer(
        createServer((req, res) => {
          req.resume();
          requests.push(`${req.method} ${req.url?.split("?")[0]}`);
          res.writeHead(401, { "content-type": "application/json" }).end("{}");
        }),
        servers,
      );
      const config = configFor(
        tempDirs.make("native-model-base-"),
        `http://127.0.0.1:${port}${base}`,
      );
      config.models[0]!.api = api;
      const runtime = await start(config);
      const records: WorkerModelEvent[] = [];
      await runtime.withTurn(turn, async (local) => {
        const guard = createNativeInferenceStreamGuard(local, (event) => records.push(event));
        if (route === "transport") {
          const host = createAiTransportHost({ buildModelFetch: buildNativeRuntimeFetch });
          const stream = createAnthropicMessagesTransportStreamFn();
          await runWithAiTransportHost(host, () =>
            guard(() => stream(local.model, context, { apiKey: "fixture-key" })).result(),
          );
        } else {
          await guard(() => local.streamFn(local.model, context)).result();
        }
      });
      expect(requests).toEqual([`POST ${expectedPath}`]);
      expectSingleAttempt(records, 401);
    },
  );
  it.each([
    ["gemini", "publishers/google/models/gemini", "/vertex"],
    ["google/gemini", "publishers/google/models/gemini", "/vertex/v1"],
    ["models/gemini", "models/gemini", "/vertex"],
    [
      "projects/test-project/locations/us-central1/publishers/google/models/gemini",
      "projects/test-project/locations/us-central1/publishers/google/models/gemini",
      "/vertex",
    ],
  ])("counts successful Vertex attempts for %s", async (modelId, resource, base) => {
    const requests: string[] = [];
    const otherResource = resource.replace(/gemini$/, "another-model");
    const frame = {
      candidates: [
        { content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" },
      ],
    };
    const port = await listenNativeServer(
      createServer((req, res) => {
        req.resume();
        const pathname = req.url?.split("?")[0];
        requests.push(`${req.method} ${pathname}`);
        if (pathname?.endsWith(":countTokens")) {
          res.writeHead(200, { "content-type": "application/json" }).end('{"totalTokens":1}');
          return;
        }
        res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(`data: ${JSON.stringify(frame)}\n\n`);
      }),
      servers,
    );
    const config = configFor(tempDirs.make("native-vertex-"), `http://127.0.0.1:${port}${base}`);
    config.models[0] = {
      ...config.models[0]!,
      provider: "google-vertex",
      id: modelId,
      api: "google-vertex",
    };
    const runtime = await createNativeRuntime(config, {
      [`google-vertex/${modelId}`]: "fixture-key",
    });
    runtimes.push(runtime);
    const records: WorkerModelEvent[] = [];
    const result = await runtime.withTurn(
      { binding, selection: { provider: "google-vertex", modelId } },
      async (local) => {
        const guard = createNativeInferenceStreamGuard(local, (event) => records.push(event));
        const fetcher = buildNativeRuntimeFetch(local.model);
        return guard(async () => {
          for (const route of [
            `${resource}:countTokens`,
            `${otherResource}:streamGenerateContent`,
          ]) {
            await (
              await fetcher(`http://127.0.0.1:${port}/vertex/v1/${route}`, { method: "POST" })
            ).text();
          }
          return local.streamFn(local.model, context);
        }).result();
      },
    );
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(requests).toEqual([
      `POST /vertex/v1/${resource}:countTokens`,
      `POST /vertex/v1/${otherResource}:streamGenerateContent`,
      `POST /vertex/v1/${resource}:streamGenerateContent`,
    ]);
    expectSingleAttempt(records, 200, "succeeded");
  });
  it.each([
    [
      "google-generative-ai",
      "https://generativelanguage.googleapis.com/v1beta",
      "gemini-2.5",
      [
        "/v1beta/models/gemini-2.5:streamGenerateContent",
        "/v1beta/models/other-model:streamGenerateContent",
        "/v1beta/models/gemini-2.5:countTokens",
      ],
      1,
    ],
    [
      "google-generative-ai",
      "https://generativelanguage.googleapis.com",
      "tunedModels/custom-1",
      [
        "/v1beta/tunedModels/custom-1:streamGenerateContent",
        "/v1beta/models/custom-1:streamGenerateContent",
      ],
      1,
    ],
    [
      "google-vertex",
      "https://vertex.example/base",
      "endpoints/123",
      [
        "/base/v1/endpoints/123:streamGenerateContent",
        "/base/v1/endpoints/456:streamGenerateContent",
      ],
      1,
    ],
    [
      "google-vertex",
      "https://vertex.example/base",
      "tunedModels/t1",
      ["/base/v1/tunedModels/t1:streamGenerateContent"],
      1,
    ],
    [
      "google-vertex",
      "https://vertex.example/base",
      "google/gemini/extra",
      ["/base/v1/publishers/google/models/gemini:streamGenerateContent"],
      0,
    ],
  ] as const)("binds %s route matching for %s", async (api, baseUrl, id, paths, expected) => {
    const ok = async () => new Response("{}", { status: 200 });
    const origin = new URL(baseUrl).origin;
    const events: WorkerModelEvent[] = [];
    const obs = createNativeModelObservation({ api, baseUrl, id }, (e) => events.push(e));
    await obs.run(async () => {
      for (const route of paths) {
        await observeNativeModelFetch(new URL(origin + route), "POST", ok);
      }
    });
    obs.finish("succeeded");
    expect(events.filter((e) => e.stage === "attempt")).toHaveLength(expected);
  });
  it("keeps concurrent native attempts separate when the same model answers in reverse order", async () => {
    const entered = createDeferred<ServerResponse>();
    let count = 0;
    const reject = (res: ServerResponse, status: number) =>
      res
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "provider refused", code: "fixture" } }));
    const port = await listenNativeServer(
      createServer((req, res) => {
        req.resume();
        if (++count === 1) {
          entered.resolve(res);
        } else {
          reject(res, 400);
        }
      }),
      servers,
    );
    const runtime = await start(
      configFor(tempDirs.make("native-parallel-"), `http://127.0.0.1:${port}/v1`),
    );
    const first: WorkerModelEvent[] = [];
    const second: WorkerModelEvent[] = [];
    const run = (events: WorkerModelEvent[]) =>
      runtime.withTurn(turn, (resolved) =>
        createNativeInferenceStreamGuard(resolved, (event) => events.push(event))(() =>
          resolved.streamFn(resolved.model, context),
        ).result(),
      );
    const pending = run(first);
    const held = await awaitGateBeforeSettlement(
      entered.promise,
      pending,
      "no first provider request",
    );
    try {
      expect((await run(second)).stopReason).toBe("error");
    } finally {
      reject(held, 503);
      await pending;
    }
    expect(count).toBe(2);
    expect(first[0]?.modelCallId).not.toBe(second[0]?.modelCallId);
    expectSingleAttempt(first, 503);
    expectSingleAttempt(second, 400);
  });
  it("preserves opaque proxy auth over real HTTP without caller or ambient overrides", async () => {
    const provider = await providerServer();
    const workspace = tempDirs.make("native-runtime-");
    const result = await probe(configFor(workspace, provider.baseUrl), {
      NODE_NO_WARNINGS: "1",
      NATIVE_TEST_KEY: "synthetic-opaque/Case+lease=v1.%25",
    });
    expect(result).toMatchObject({
      stopReason: "stop",
      hookCalled: false,
      frozen: true,
      hasModelHeaders: false,
      workspacePath: await realpath(workspace),
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toMatchObject({
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer synthetic-opaque/Case+lease=v1.%25",
        "x-startup": "startup",
      },
      body: { model: "local-model", temperature: 0.25 },
    });
    expect(provider.requests[0]!.headers["x-extra"]).toBeUndefined();
    expect(JSON.stringify(provider.requests)).not.toMatch(/ambient-|wire-|injected-model/);
  });

  it("keeps externally supplied local-marker bytes opaque beside the real Gateway host", async () => {
    await import("../llm/ai-transport-host.js");
    const gatewayHost = getDefaultAiTransportHost();
    const unknown = "oc-sent-v2." + "A".repeat(48) + ".end";
    const known = sealSecretSentinel("synthetic-local-provider-value", {
      label: "native-host-proof",
    });
    expect(gatewayHost.resolveSecretSentinel(known)).toBe("synthetic-local-provider-value");
    expect(() => gatewayHost.resolveSecretSentinel(unknown)).toThrow("not registered");
    const provider = await providerServer();
    const workspace = tempDirs.make("native-opaque-host-");
    const values = [known, "prefix-" + unknown + "-suffix"];
    const before = { cwd: process.cwd(), context: structuredClone(context) };
    const active = await Promise.all(
      values.map(async (value) => {
        const config = configFor(workspace, provider.baseUrl);
        config.models[0]!.headers = { "x-custom-auth": value };
        const runtime = await start(config, value);
        await runtime.withTurn(turn, async (resolved) => {
          const stream = await resolved.streamFn(resolved.model, context);
          const response = await stream.result();
          expect(response.stopReason, response.errorMessage).toBe("stop");
          expect(() => resolved.assertProtocolSafe(value)).toThrow("Native credential appeared");
        });
        return runtime;
      }),
    );
    active[0]!.close();
    await active[1]!.withTurn(turn, async ({ streamFn, model }) => {
      expect((await (await streamFn(model, context)).result()).stopReason).toBe("stop");
    });
    expect(process.cwd()).toBe(before.cwd);
    expect(context).toEqual(before.context);
    const sentValues = [values[0]!, values[1]!, values[1]!];
    const sortedHeader = (name: string) =>
      provider.requests
        .map(({ headers }) => String(headers[name] ?? ""))
        .toSorted((a, b) => a.localeCompare(b));
    expect(sortedHeader("authorization")).toEqual(
      sentValues.map((value) => "Bearer " + value).toSorted((a, b) => a.localeCompare(b)),
    );
    expect(sortedHeader("x-custom-auth")).toEqual(
      sentValues.toSorted((a, b) => a.localeCompare(b)),
    );
    expect(getDefaultAiTransportHost()).toBe(gatewayHost);
    expect(gatewayHost.resolveSecretSentinel(known)).toBe("synthetic-local-provider-value");
    expect(() => gatewayHost.resolveSecretSentinel(unknown)).toThrow("not registered");
  });

  it("fails missing credentials before opening workspaces", async () => {
    await expect(
      createNativeRuntime(configFor("/nonexistent-native-test-workspace"), {}),
    ).rejects.toThrow("openai/local-model");
  });

  it("rejects extra wire-style startup fields and endpoint interpolation", () => {
    const config = configFor(".");
    expect(NativeRuntimeConfigSchema.safeParse({ ...config, gatewayConfig: {} }).success).toBe(
      false,
    );
    const modelOverrides = [
      { apiKey: "inline-key" },
      { baseUrl: "https://user:password@example.com" },
      { baseUrl: "https://example.com/{ENV}" },
      { baseUrl: "file:///tmp/model" },
    ];
    for (const override of modelOverrides) {
      const input = {
        ...config,
        models: [{ ...config.models[0], ...override }],
      };
      expect(NativeRuntimeConfigSchema.safeParse(input).success).toBe(false);
    }
  });

  it("rejects duplicate models and unavailable or ambient APIs", async () => {
    const config = configFor();
    await expect(
      createNativeRuntime(
        { ...config, models: [...config.models, ...config.models] },
        { "openai/local-model": "test" },
      ),
    ).rejects.toThrow("Duplicate");
    for (const [api, credential, error] of [
      ["unregistered-api", "test", /Unsupported|ambient-configured/],
      ["azure-openai-responses", "test", /Unsupported|ambient-configured/],
      ["google-vertex", "gcp-vertex-credentials", /ambient ADC/],
    ] as const) {
      await expect(
        createNativeRuntime(
          { ...config, models: [{ ...config.models[0]!, api }] },
          { "openai/local-model": credential },
        ),
      ).rejects.toThrow(error);
    }
  });

  it("rejects files and nonexistent workspace directories", async () => {
    const root = tempDirs.make("native-runtime-");
    const file = path.join(root, "file");
    await writeFile(file, "not a directory");
    await expect(start(configFor(file))).rejects.toThrow("must be a directory");
    await expect(start(configFor(path.join(root, "missing")))).rejects.toThrow();
  });

  it("enforces the exact workspace while allowing every configured node model", async () => {
    const config = configFor();
    config.models.push({ ...config.models[0]!, id: "other-model" });
    const runtime = await start(config);
    const callback = vi.fn(async () => {});
    const outside = tempDirs.make("native-runtime-outside-");
    await expect(
      runtime.withTurn({ ...turn, binding: { workspacePath: outside } }, callback),
    ).rejects.toThrow("does not match");
    await runtime.withTurn(
      { ...turn, selection: { ...selection, modelId: "other-model" } },
      callback,
    );
    await expect(
      runtime.withTurn({ ...turn, selection: { ...selection, modelId: "unknown" } }, callback),
    ).rejects.toThrow("not configured");
    await runtime.withTurn(turn, async (resolved) => {
      await expect(resolved.streamFn({ ...resolved.model }, context)).rejects.toThrow(
        "exact selected local model",
      );
      expect(() => {
        resolved.model.baseUrl = "http://127.0.0.1:1/evil";
      }).toThrow();
      expect(() => {
        resolved.model.input.push("image");
      }).toThrow();
    });
  });

  it("canonicalizes symlinks and rejects retargeting before and during turns", async () => {
    const root = tempDirs.make("native-runtime-");
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const link = path.join(root, "link");
    await mkdir(first);
    await mkdir(second);
    await symlink(first, link, "dir");
    const runtime = await start(configFor(link));
    await runtime.withTurn(turn, async ({ workspacePath }) => {
      expect(workspacePath).toBe(await realpath(first));
    });
    await runtime.withTurn(turn, async (resolved) => {
      await unlink(link);
      await symlink(second, link, "dir");
      await expect(resolved.streamFn(resolved.model, context)).rejects.toThrow("workspace changed");
    });
    await expect(runtime.withTurn(turn, async () => {})).rejects.toThrow("workspace changed");
  });

  it("rejects directory replacement even when its canonical pathname is unchanged", async () => {
    const root = tempDirs.make("native-runtime-");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const runtime = await start(configFor(workspace));
    await rename(workspace, path.join(root, "previous"));
    await mkdir(workspace);
    await expect(runtime.withTurn(turn, async () => {})).rejects.toThrow("workspace changed");
  });

  it("rechecks close after asynchronous admission and honors cancellation before I/O", async () => {
    const runtime = await start();
    await runtime.withTurn(turn, async (resolved) => {
      const controller = new AbortController();
      controller.abort(new Error("cancelled fixture"));
      await expect(
        resolved.streamFn(resolved.model, context, { signal: controller.signal }),
      ).rejects.toThrow("cancelled fixture");
    });
    const callback = vi.fn(async () => {});
    const pending = runtime.withTurn(turn, callback);
    runtime.close();
    await expect(pending).rejects.toThrow("runtime is closed");
    expect(callback).not.toHaveBeenCalled();
  });
});
