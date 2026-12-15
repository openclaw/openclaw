import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerLlmmanSearchGatewayMethod } from "./search-gateway.js";

const credentialStores = vi.hoisted(() => ({
  keys: new Map<string, string>(),
  defaultAgentDir: "",
}));

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>();
  return {
    ...original,
    resolveApiKeyForProvider: (params: Parameters<typeof original.resolveApiKeyForProvider>[0]) => {
      const key = credentialStores.keys.get(params.agentDir ?? credentialStores.defaultAgentDir);
      return key
        ? Promise.resolve({
            apiKey: key,
            source: "profile:llmman:manual",
            mode: "api-key" as const,
          })
        : original.resolveApiKeyForProvider(params);
    },
  };
});

type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type HandlerOptions = Parameters<Handler>[0];

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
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

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

function setup(config: OpenClawConfig) {
  const registerGatewayMethod = vi.fn<OpenClawPluginApi["registerGatewayMethod"]>();
  registerLlmmanSearchGatewayMethod(createTestPluginApi({ registerGatewayMethod }));
  const handlers = Object.fromEntries(
    registerGatewayMethod.mock.calls.map(([name, handler]) => [name, handler]),
  ) as Record<string, Handler>;
  const invoke = (
    method: string,
    params: unknown,
    options: { signal?: AbortSignal; connId?: string; connectionSignal?: AbortSignal } = {},
  ) => {
    const respond = vi.fn();
    const result = handlers[method]!({
      req: { type: "req", id: "1", method },
      params,
      respond,
      client: {
        connId: options.connId ?? "conn-1",
        connectionSignal: options.connectionSignal,
      } as HandlerOptions["client"],
      context: { getRuntimeConfig: () => config } as unknown as HandlerOptions["context"],
      signal: options.signal,
      isWebchatConnect: () => false,
    } as HandlerOptions);
    return { respond, result: Promise.resolve(result) };
  };
  const call = (params: unknown, options: Parameters<typeof invoke>[2] = {}) =>
    invoke("llmman.search", params, options);
  const cancel = (params: unknown, options: Parameters<typeof invoke>[2] = {}) =>
    invoke("llmman.search.cancel", params, options);
  return { call, cancel, registerGatewayMethod };
}

function llmmanConfig(baseUrl: string, extra: Record<string, unknown> = {}): OpenClawConfig {
  return {
    models: { providers: { llmman: { baseUrl, models: [], ...extra } } },
  } as OpenClawConfig;
}

describe("llmman.search", () => {
  it("searches the configured llmman root with fit and returns normalized rows", async () => {
    const seen: Array<{ url?: string; headers: IncomingMessage["headers"] }> = [];
    const root = await listen((request, response) => {
      seen.push({ url: request.url, headers: request.headers });
      json(response, {
        models: [
          {
            name: "docker.io/ai/qwen3",
            pulls: 1200.9,
            likes: 7,
            updated: "2026-11-02T10:00:00Z",
            size: 5_000_000_000,
            fit: 42,
          },
          { name: "hf.co/Qwen/Qwen3-14B", pulls: 99, likes: 3, size: 9_000_000_000, fit: null },
          { name: "other.example/model", pulls: -4, likes: "many", updated: "not a date" },
        ],
      });
    });
    const { call } = setup(llmmanConfig(`${root}/v1`, { apiKey: "secret-key" }));

    const { result } = call({ query: "qwen", limit: 3 });

    await expect(result).resolves.toEqual({
      status: "ok",
      models: [
        {
          name: "docker.io/ai/qwen3",
          registry: "docker",
          pulls: 1200,
          likes: 7,
          updated: "2026-11-02T10:00:00Z",
          size: 5_000_000_000,
          fit: 42,
        },
        {
          name: "hf.co/Qwen/Qwen3-14B",
          registry: "huggingface",
          pulls: 99,
          likes: 3,
          size: 9_000_000_000,
        },
        { name: "other.example/model" },
      ],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/llmman/search?q=qwen&fit=1&limit=3");
    expect(seen[0]!.headers.authorization).toBe("Bearer secret-key");
  });

  it("asks for the popular models when the query is empty", async () => {
    const urls: Array<string | undefined> = [];
    const root = await listen((request, response) => {
      urls.push(request.url);
      json(response, { models: [{ name: "docker.io/ai/smollm2" }] });
    });
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "   " }).result).resolves.toEqual({
      status: "ok",
      models: [{ name: "docker.io/ai/smollm2", registry: "docker" }],
    });
    expect(urls).toEqual(["/llmman/search/popular?fit=1"]);
  });

  it("encodes the query so it cannot add parameters or change the path", async () => {
    const urls: Array<string | undefined> = [];
    const root = await listen((request, response) => {
      urls.push(request.url);
      json(response, { models: [] });
    });
    const { call } = setup(llmmanConfig(root));
    const query = "c++ & q=x #frag/../é ?fit=0";

    await expect(call({ query }).result).resolves.toEqual({ status: "ok", models: [] });

    const received = new URL(urls[0]!, "http://llmman.test");
    expect(received.pathname).toBe("/llmman/search");
    expect([...received.searchParams.keys()]).toEqual(["q", "fit"]);
    expect(received.searchParams.get("q")).toBe(query);
    expect(received.searchParams.get("fit")).toBe("1");
  });

  it("keeps a URL typed into the query out of the host", async () => {
    const hits = { configured: 0, other: 0 };
    const other = await listen((_request, response) => {
      hits.other += 1;
      json(response, { models: [] });
    });
    const root = await listen((_request, response) => {
      hits.configured += 1;
      json(response, { models: [] });
    });
    const { call } = setup(llmmanConfig(root));

    await call({ query: `${other}/llmman/search@${other}` }).result;
    const refused = call({ query: "qwen", baseUrl: other });
    await refused.result;

    expect(hits).toEqual({ configured: 1, other: 0 });
    expect(refused.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it.each([
    ["a missing query", {}],
    ["a non-text query", { query: 7 }],
    ["a query with a control character", { query: "qw\u0000en" }],
    ["a query with a newline", { query: "qwen\nx" }],
    ["an over-long query", { query: "q".repeat(201) }],
    ["a zero limit", { query: "q", limit: 0 }],
    ["a limit above the maximum", { query: "q", limit: 65 }],
    ["a fractional limit", { query: "q", limit: 1.5 }],
    ["a text limit", { query: "q", limit: "5" }],
    ["an extra field", { query: "q", registry: "hf" }],
    ["an empty searchId", { query: "q", searchId: "" }],
    ["a non-text searchId", { query: "q", searchId: 7 }],
    ["an over-long searchId", { query: "q", searchId: "s".repeat(129) }],
    ["a searchId with a space", { query: "q", searchId: "a b" }],
    ["a non-object", "qwen"],
  ])("rejects %s before contacting any server", async (_name, params) => {
    let contacted = 0;
    const root = await listen((_request, response) => {
      contacted += 1;
      json(response, { models: [] });
    });
    const { call } = setup(llmmanConfig(root));

    const { respond, result } = call(params);

    await expect(result).resolves.toBeUndefined();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(contacted).toBe(0);
  });

  it("accepts a query at the length limit", async () => {
    const root = await listen((_request, response) => json(response, { models: [] }));
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "q".repeat(200) }).result).resolves.toEqual({
      status: "ok",
      models: [],
    });
  });

  it("tells the person to update llmman when the server has no search route", async () => {
    const root = await listen((_request, response) => json(response, "not found", 404));
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toEqual({
      status: "failed",
      reason: "unsupported",
      message: expect.stringContaining("Update llmman"),
    });
  });

  it("reports a registry failure from llmman", async () => {
    const root = await listen((_request, response) => json(response, { error: "down" }, 502));
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toMatchObject({
      status: "failed",
      reason: "registry",
    });
  });

  it("reports any other HTTP failure with its status", async () => {
    const root = await listen((_request, response) => json(response, "boom", 500));
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toEqual({
      status: "failed",
      reason: "failed",
      message: expect.stringContaining("HTTP 500"),
    });
  });

  it("reports an unreachable server", async () => {
    const root = await listen(() => undefined);
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toMatchObject({
      status: "failed",
      reason: "unreachable",
    });
  });

  it("reports a server that does not answer in time", async () => {
    const started = Promise.withResolvers<void>();
    const root = await listen(() => started.resolve());
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const { call } = setup(llmmanConfig(root));

    const { result } = call({ query: "qwen" });
    await started.promise;
    timeout.abort(new DOMException("timed out", "TimeoutError"));

    await expect(result).resolves.toMatchObject({ status: "failed", reason: "timeout" });
  });

  it("stops and says so when the request is cancelled", async () => {
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const root = await listen((_request, response) => {
      response.on("close", () => closed.resolve());
      started.resolve();
    });
    const { call } = setup(llmmanConfig(root));
    const abort = new AbortController();

    const { result } = call({ query: "qwen" }, { signal: abort.signal });
    await started.promise;
    abort.abort();

    await expect(result).resolves.toMatchObject({ status: "failed", reason: "cancelled" });
    await closed.promise;
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["a reply without models", { rows: [] }],
    ["a models field that is not a list", { models: "qwen" }],
    ["a reply that is not an object", ["docker.io/ai/qwen3"]],
  ])("reports %s as unreadable", async (_name, body) => {
    const root = await listen((_request, response) => json(response, body));
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toMatchObject({
      status: "failed",
      reason: "unreadable",
    });
  });

  it("refuses a reply larger than the size cap", async () => {
    const root = await listen((_request, response) =>
      json(response, JSON.stringify({ models: [], padding: "x".repeat(600 * 1024) })),
    );
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "qwen" }).result).resolves.toMatchObject({
      status: "failed",
      reason: "unreadable",
    });
  });

  it("drops malformed rows and keeps only well-typed fields", async () => {
    const root = await listen((_request, response) =>
      json(response, {
        models: [
          null,
          "docker.io/ai/x",
          {},
          { name: 5 },
          { name: "" },
          { name: "two words" },
          { name: "tab\there" },
          { name: "a".repeat(513) },
          { name: "docker.io/ai/ok", pulls: Number.NaN, likes: -2, size: -1, fit: "50" },
          { name: "docker.io/ai/ok", pulls: 5 },
          { name: "hf.co/o/r", updated: "x".repeat(41) },
          { name: " hf.co/o/trimmed ", fit: 90.4 },
        ],
      }),
    );
    const { call } = setup(llmmanConfig(root));

    await expect(call({ query: "x" }).result).resolves.toEqual({
      status: "ok",
      models: [
        { name: "docker.io/ai/ok", registry: "docker" },
        { name: "hf.co/o/r", registry: "huggingface" },
        { name: "hf.co/o/trimmed", registry: "huggingface", fit: 90 },
      ],
    });
  });

  it("caps the number of rows", async () => {
    const models = Array.from({ length: 500 }, (_, index) => ({ name: `docker.io/ai/m${index}` }));
    const root = await listen((_request, response) => json(response, { models }));
    const { call } = setup(llmmanConfig(root));

    const reply = (await call({ query: "m" }).result) as { models: unknown[] };

    expect(reply.models).toHaveLength(128);
  });

  describe("provider key", () => {
    async function authorizationSeen(config: (root: string) => OpenClawConfig) {
      const seen: Array<string | undefined> = [];
      const root = await listen((request, response) => {
        seen.push(request.headers.authorization);
        json(response, { models: [] });
      });
      const { call } = setup(config(root));
      await call({ query: "qwen" }).result;
      await call({ query: "" }).result;
      return seen;
    }

    it("sends the configured key to both the typed and the popular search", async () => {
      await expect(
        authorizationSeen((root) => llmmanConfig(root, { apiKey: "key-one" })),
      ).resolves.toEqual(["Bearer key-one", "Bearer key-one"]);
    });

    it("resolves an environment SecretRef the way the provider does", async () => {
      vi.stubEnv("LLMMAN_SEARCH_TEST_KEY", "env-key");
      try {
        await expect(
          authorizationSeen((root) =>
            llmmanConfig(root, {
              apiKey: { source: "env", provider: "default", id: "LLMMAN_SEARCH_TEST_KEY" },
            }),
          ),
        ).resolves.toEqual(["Bearer env-key", "Bearer env-key"]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ["no key configured", {}],
      ["the local placeholder key", { apiKey: "llmman-local" }],
    ])("sends no Authorization header with %s", async (_name, extra) => {
      await expect(authorizationSeen((root) => llmmanConfig(root, extra))).resolves.toEqual([
        undefined,
        undefined,
      ]);
    });

    it("does not hand the key to another host after a redirect", async () => {
      const other: Array<string | undefined> = [];
      const elsewhere = await listen((request, response) => {
        other.push(request.headers.authorization);
        json(response, { models: [] });
      });
      const root = await listen((_request, response) => {
        response.writeHead(302, { location: `${elsewhere}/llmman/search` });
        response.end();
      });
      const { call } = setup(llmmanConfig(root, { apiKey: "key-one" }));

      const reply = await call({ query: "qwen" }).result;

      expect(other.filter((value) => value !== undefined)).toEqual([]);
      expect(JSON.stringify(reply)).not.toContain("key-one");
    });

    it.each([401, 403])(
      "says a key is required when HTTP %i arrives without one",
      async (status) => {
        const root = await listen((_request, response) => json(response, "no", status));
        const { call } = setup(llmmanConfig(root));

        await expect(call({ query: "qwen" }).result).resolves.toEqual({
          status: "failed",
          reason: "keyRequired",
          message: expect.stringContaining("models.providers.llmman.apiKey"),
        });
      },
    );

    it.each([401, 403])(
      "says the key was rejected when HTTP %i arrives with one",
      async (status) => {
        const root = await listen((_request, response) => json(response, "no", status));
        const { call } = setup(llmmanConfig(root, { apiKey: "wrong-key-value" }));

        const reply = await call({ query: "qwen" }).result;

        expect(reply).toEqual({
          status: "failed",
          reason: "keyRejected",
          message: expect.stringContaining("rejected the configured API key"),
        });
        expect(JSON.stringify(reply)).not.toContain("wrong-key-value");
      },
    );
  });

  describe("cancellation", () => {
    async function holdingServer() {
      const opened: string[] = [];
      const closed: string[] = [];
      const waiters: Array<() => void> = [];
      const root = await listen((request, response) => {
        opened.push(request.url ?? "");
        request.socket.on("close", () => {
          closed.push(request.url ?? "");
          for (const waiter of waiters.splice(0)) {
            waiter();
          }
        });
        for (const waiter of waiters.splice(0)) {
          waiter();
        }
        response.writeHead(200, { "content-type": "application/json" });
      });
      const until = async (condition: () => boolean) => {
        while (!condition()) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
      };
      return { root, opened, closed, until };
    }

    it("closes the upstream request when the owning connection cancels by searchId", async () => {
      const server = await holdingServer();
      const { call, cancel } = setup(llmmanConfig(server.root));

      const search = call({ query: "qw", searchId: "s1" });
      await server.until(() => server.opened.length === 1);
      const wrongId = await cancel({ searchId: "other" }).result;
      const stranger = await cancel({ searchId: "s1" }, { connId: "conn-2" }).result;
      expect([wrongId, stranger]).toEqual([{ cancelled: false }, { cancelled: false }]);
      expect(server.closed).toEqual([]);

      await expect(cancel({ searchId: "s1" }).result).resolves.toEqual({ cancelled: true });

      await expect(search.result).resolves.toMatchObject({ status: "failed", reason: "cancelled" });
      await server.until(() => server.closed.length === 1);
      await expect(cancel({ searchId: "s1" }).result).resolves.toEqual({ cancelled: false });
    });

    it("closes the upstream request when the client connection goes away", async () => {
      const server = await holdingServer();
      const { call } = setup(llmmanConfig(server.root));
      const connection = new AbortController();

      const search = call({ query: "qw", searchId: "s1" }, { connectionSignal: connection.signal });
      await server.until(() => server.opened.length === 1);
      connection.abort();

      await expect(search.result).resolves.toMatchObject({ status: "failed", reason: "cancelled" });
      await server.until(() => server.closed.length === 1);
    });

    it("keeps one search per connection by cancelling the previous one", async () => {
      const server = await holdingServer();
      const { call } = setup(llmmanConfig(server.root));

      const first = call({ query: "qw" });
      await server.until(() => server.opened.length === 1);
      const second = call({ query: "qwen" });
      await server.until(() => server.opened.length === 2);

      await expect(first.result).resolves.toMatchObject({ status: "failed", reason: "cancelled" });
      await server.until(() => server.closed.length === 1);
      expect(server.closed[0]).toContain("q=qw&");
      const other = call({ query: "llama" }, { connId: "conn-2" });
      await server.until(() => server.opened.length === 3);
      expect(server.closed).toHaveLength(1);
      void second.result;
      void other.result;
    });
  });

  describe("agent scope", () => {
    const stateDir = path.join(path.sep, "agent-scope-test-state");

    function agentKeys(keys: Record<string, string | undefined>) {
      credentialStores.keys.clear();
      const agentDirs = Object.fromEntries(
        Object.keys(keys).map((id) => [id, path.join(stateDir, "agents", id, "agent")]),
      );
      credentialStores.defaultAgentDir = agentDirs.main!;
      for (const [id, key] of Object.entries(keys)) {
        if (key) {
          credentialStores.keys.set(agentDirs[id]!, key);
        }
      }
      return (root: string) =>
        ({
          agents: {
            list: Object.keys(keys).map((id) =>
              id === "main"
                ? { id, default: true, agentDir: agentDirs[id] }
                : { id, agentDir: agentDirs[id] },
            ),
          },
          models: { providers: { llmman: { baseUrl: root, models: [] } } },
        }) as OpenClawConfig;
    }

    afterEach(() => {
      credentialStores.keys.clear();
    });

    async function searchAs(
      params: Record<string, unknown>,
      config: (root: string) => OpenClawConfig,
    ) {
      const seen: Array<string | undefined> = [];
      const root = await listen((request, response) => {
        seen.push(request.headers.authorization);
        json(response, { models: [] });
      });
      const { call } = setup(config(root));
      const { result, respond } = call({ query: "qwen", ...params });
      const reply = await result;
      return { seen, reply, respond };
    }

    it("sends the key saved for the selected agent and not the default agent's", async () => {
      const config = agentKeys({ main: "main-key", writer: "writer-key" });

      const { seen, reply } = await searchAs({ agentId: "writer" }, config);

      expect(reply).toEqual({ status: "ok", models: [] });
      expect(seen).toEqual(["Bearer writer-key"]);
    });

    it("sends the writer key to the popular search too", async () => {
      const config = agentKeys({ main: "main-key", writer: "writer-key" });

      const { seen } = await searchAs({ agentId: "writer", query: "" }, config);

      expect(seen).toEqual(["Bearer writer-key"]);
    });

    it.each([
      ["no agent id", {}],
      ["an empty agent id", { agentId: "" }],
      ["the default agent's id", { agentId: "main" }],
    ])("uses the default agent's key with %s", async (_name, params) => {
      const config = agentKeys({ main: "main-key", writer: "writer-key" });

      const { seen } = await searchAs(params, config);

      expect(seen).toEqual(["Bearer main-key"]);
    });

    it("normalizes the agent id the way the key editor does", async () => {
      const config = agentKeys({ main: "main-key", writer: "writer-key" });

      const { seen } = await searchAs({ agentId: " Writer " }, config);

      expect(seen).toEqual(["Bearer writer-key"]);
    });

    it("sends no key for an agent without one instead of borrowing the default agent's", async () => {
      const config = agentKeys({ main: "main-key", writer: undefined });

      const { seen } = await searchAs({ agentId: "writer" }, config);

      expect(seen).toEqual([undefined]);
    });

    it.each([
      ["an unknown agent", "ghost"],
      ["a blank agent id", "  "],
      ["a path traversal", "../../etc"],
      ["a path separator", "writer/../main"],
      ["an absolute path", "/etc/passwd"],
      ["an over-long id", "a".repeat(129)],
      ["a non-string id", 7],
    ])("rejects %s without contacting the server or building a path", async (_name, agentId) => {
      const config = agentKeys({ main: "main-key", writer: "writer-key" });
      let requests = 0;
      const root = await listen((_request, response) => {
        requests += 1;
        json(response, { models: [] });
      });
      const { call } = setup(config(root));
      const { respond, result } = call({ query: "qwen", agentId });

      await result;

      expect(requests).toBe(0);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "INVALID_REQUEST" }),
      );
      expect(JSON.stringify(respond.mock.calls)).not.toContain("etc");
    });
  });

  it("registers as an administrator operation", () => {
    const { registerGatewayMethod } = setup({} as OpenClawConfig);

    expect(
      registerGatewayMethod.mock.calls.map(([name, , options]) => [name, options?.scope]),
    ).toEqual([
      ["llmman.search", "operator.admin"],
      ["llmman.search.cancel", "operator.admin"],
    ]);
  });
});
