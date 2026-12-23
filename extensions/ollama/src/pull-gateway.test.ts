import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { mutateConfigFile } from "openclaw/plugin-sdk/config-mutation";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOllamaPullGatewayMethods } from "./pull-gateway.js";

type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type HandlerOptions = Parameters<Handler>[0];

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function setup(config: OpenClawConfig, runtime?: OpenClawPluginApi["runtime"]) {
  const registerGatewayMethod = vi.fn<OpenClawPluginApi["registerGatewayMethod"]>();
  registerOllamaPullGatewayMethods(createTestPluginApi({ registerGatewayMethod, runtime }));
  const handlers = new Map(registerGatewayMethod.mock.calls.map(([name, run]) => [name, run]));
  const broadcastToConnIds = vi.fn();
  const call = (
    method: string,
    params: unknown,
    options: { connId?: string; signal?: AbortSignal } = {},
  ) => {
    const respond = vi.fn();
    const result = handlers.get(method)!({
      req: { type: "req", id: "1", method },
      params,
      respond,
      client: { connId: options.connId ?? "conn-1" } as HandlerOptions["client"],
      context: {
        getRuntimeConfig: () => config,
        broadcastToConnIds,
      } as unknown as HandlerOptions["context"],
      signal: options.signal,
      isWebchatConnect: () => false,
    } as HandlerOptions);
    return { respond, result: Promise.resolve(result) };
  };
  return { call, broadcastToConnIds, registerGatewayMethod };
}

function providerConfig(provider: string, baseUrl: string): OpenClawConfig {
  return { models: { providers: { [provider]: { baseUrl, models: [] } } } } as OpenClawConfig;
}

const lines = (...entries: unknown[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`);

describe("ollama.pull.start", () => {
  it.each([
    ["missing", {}],
    ["empty", providerConfig("ollama", "http://127.0.0.1:11434")],
  ] as const)("connects a %s local provider without switching the default", async (_, initial) => {
    await withOpenClawTestState({ layout: "home" }, async (state) => {
      const agents = { defaults: { model: "openai/existing" } };
      const config = { agents, ...initial };
      await state.writeConfig(config);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"status":"success"}\n')));
      const runtime = createPluginRuntimeMock({ config: { mutateConfigFile } });
      const { call } = setup(config, runtime);
      const { result } = call("ollama.pull.start", {
        pullId: "local",
        provider: "ollama",
        model: "qwen3:0.6b",
      });
      await expect(result).resolves.toMatchObject({ outcome: "succeeded" });
      expect(JSON.parse(await readFile(state.configPath, "utf8"))).toMatchObject({
        agents,
        models: {
          providers: {
            ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", apiKey: "ollama-local" },
          },
        },
      });
    });
  });

  it("streams progress to the requesting connection through the configured llmman root", async () => {
    let pulled: { url?: string; body?: unknown } = {};
    const root = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        pulled = { url: request.url, body: JSON.parse(body) };
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(
          lines(
            { status: "pulling manifest" },
            { status: "pulling aaaa", digest: "sha256:aaaa", total: 100, completed: 40 },
            { notice: "checked signature" },
            { status: "pulling aaaa", digest: "sha256:aaaa", total: 100, completed: 100 },
            { status: "success" },
          ).join(""),
        );
      });
    });
    const { call, broadcastToConnIds } = setup(providerConfig("llmman", `${root}/v1`));

    const { result } = call("ollama.pull.start", {
      pullId: "pull-1",
      provider: "llmman",
      model: "hf.co/org/model",
    });

    await expect(result).resolves.toEqual({
      outcome: "succeeded",
      provider: "llmman",
      model: "hf.co/org/model",
    });
    expect(pulled).toEqual({
      url: "/api/pull",
      body: { model: "hf.co/org/model", stream: true },
    });
    const events = broadcastToConnIds.mock.calls.map(([event, payload, connIds]) => [
      event,
      payload,
      [...connIds],
    ]);
    expect(events).toEqual([
      ["plugin.ollama.pull.progress", { pullId: "pull-1", status: "pulling manifest" }, ["conn-1"]],
      [
        "plugin.ollama.pull.progress",
        { pullId: "pull-1", status: "pulling aaaa", total: 100, completed: 40 },
        ["conn-1"],
      ],
      [
        "plugin.ollama.pull.progress",
        { pullId: "pull-1", notice: "checked signature" },
        ["conn-1"],
      ],
      [
        "plugin.ollama.pull.progress",
        { pullId: "pull-1", status: "pulling aaaa", total: 100, completed: 100 },
        ["conn-1"],
      ],
    ]);
  });

  it("reports the server's error line as a failed outcome", async () => {
    const root = await listen((_request, response) => {
      response.end(lines({ status: "pulling manifest" }, { error: "disk full" }).join(""));
    });
    const { call } = setup(providerConfig("ollama", root));

    const { result } = call("ollama.pull.start", {
      pullId: "pull-2",
      provider: "ollama",
      model: "gemma4:e4b",
    });

    await expect(result).resolves.toMatchObject({
      outcome: "failed",
      message: "Download failed: disk full",
    });
  });

  it("reports an unreachable server as a failed outcome", async () => {
    const root = await listen(() => undefined);
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    const { call } = setup(providerConfig("llmman", root));

    const { result } = call("ollama.pull.start", {
      pullId: "pull-3",
      provider: "llmman",
      model: "qwen3.8",
    });

    await expect(result).resolves.toMatchObject({
      outcome: "failed",
      message: expect.stringContaining("Failed to download qwen3.8"),
    });
  });

  const OUTCOMES = [
    { provider: "ollama", model: "gemma4:e4b", outcome: "cancelled" },
    { provider: "llmman", model: "qwen3.8", outcome: "detached" },
  ] as const;

  it.each(OUTCOMES)(
    "cancels a running $provider pull only for the connection that started it and reports $outcome",
    async ({ provider, model, outcome }) => {
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const root = await listen((_request, response) => {
        response.on("close", () => closed.resolve());
        response.write(lines({ status: "pulling aaaa", total: 100, completed: 10 }).join(""));
        started.resolve();
      });
      const { call } = setup(providerConfig(provider, root));
      const { result } = call("ollama.pull.start", { pullId: "pull-4", provider, model });
      await started.promise;

      await expect(
        call("ollama.pull.cancel", { pullId: "pull-4" }, { connId: "other" }).result,
      ).resolves.toEqual({ cancelled: false });
      await expect(call("ollama.pull.cancel", { pullId: "pull-4" }).result).resolves.toEqual({
        cancelled: true,
      });

      await expect(result).resolves.toEqual({ outcome, provider, model });
      await closed.promise;
      await expect(call("ollama.pull.cancel", { pullId: "pull-4" }).result).resolves.toEqual({
        cancelled: false,
      });
    },
  );

  it.each(OUTCOMES)(
    "closes the request of the $provider pull when the request is aborted and reports $outcome",
    async ({ provider, model, outcome }) => {
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const root = await listen((_request, response) => {
        response.on("close", () => closed.resolve());
        response.write(lines({ status: "pulling manifest" }).join(""));
        started.resolve();
      });
      const { call } = setup(providerConfig(provider, root));
      const abort = new AbortController();
      const { result } = call(
        "ollama.pull.start",
        { pullId: "pull-5", provider, model },
        { signal: abort.signal },
      );
      await started.promise;
      abort.abort();

      await expect(result).resolves.toMatchObject({ outcome });
      await closed.promise;
    },
  );

  it.each([
    ["an unknown provider", { pullId: "a", provider: "openai", model: "x" }],
    ["an empty model", { pullId: "a", provider: "ollama", model: "  " }],
    ["a model with spaces", { pullId: "a", provider: "ollama", model: "two words" }],
    ["a missing pull id", { provider: "ollama", model: "x" }],
    ["an extra field", { pullId: "a", provider: "ollama", model: "x", baseUrl: "http://evil" }],
  ])("rejects %s before contacting any server", async (_name, params) => {
    const { call } = setup({} as OpenClawConfig);

    const { respond, result } = call("ollama.pull.start", params);
    await result;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("registers every method as an administrator operation", () => {
    const { registerGatewayMethod } = setup({} as OpenClawConfig);

    expect(
      registerGatewayMethod.mock.calls.map(([name, , options]) => [name, options?.scope]),
    ).toEqual([
      ["ollama.pull.start", "operator.admin"],
      ["ollama.pull.cancel", "operator.admin"],
      ["ollama.pull.search", "operator.admin"],
    ]);
  });
});
