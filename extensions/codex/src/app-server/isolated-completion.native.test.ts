import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { Model } from "openclaw/plugin-sdk/llm";
import { getChildLogger, resetLogger, setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { type ClientOptions, WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { runCodexIsolatedCompletion } from "./isolated-completion.js";
import { isolatedParams } from "./isolated-completion.params-test-support.js";
import { setManagedCodexPluginRoot } from "./managed-binary.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { clearSharedCodexAppServerClientAndWait } from "./shared-client.js";
import * as stdio from "./stdio-worker.js";

const transport = vi.hoisted(() => ({
  upstream: "",
  models: [] as string[],
  paths: [] as string[],
  prompts: [] as string[],
}));
vi.unmock("node:child_process");
vi.mock("openclaw/plugin-sdk/websocket-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...actual,
    WebSocket: class extends actual.WebSocket {
      constructor(url: string | URL, options?: ClientOptions) {
        const target = String(url);
        if (target.startsWith("wss:")) {
          transport.paths.push(target);
        }
        super(target.startsWith("wss:") ? transport.upstream : url, options);
      }
    },
  };
});
vi.mock("openclaw/plugin-sdk/fetch-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/fetch-runtime")>()),
  createNodeProxyAgent: () => undefined,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    resolvePinnedHostnameWithPolicy: async () => ({ lookup: undefined }),
    fetchWithSsrFGuard: async (params: {
      beforeRequest?: () => void;
      init: RequestInit;
      url: string;
    }) => {
      params.beforeRequest?.();
      const body = JSON.parse(await new Response(params.init.body).text());
      transport.prompts.push(JSON.stringify(body.input));
      transport.models.push(body.model);
      transport.paths.push(params.url);
      return {
        response: new Response(
          events()
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(""),
          {
            headers: { "content-type": "text/event-stream" },
          },
        ),
        release: async () => {},
      };
    },
  };
});
function events() {
  return [
    { type: "response.created", response: { id: "synthetic-native" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: "answer",
        content: [{ type: "output_text", text: "NATIVE_BOUNDARY_OK" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "synthetic-native",
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];
}
afterEach(async () => {
  await clearSharedCodexAppServerClientAndWait();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setManagedCodexPluginRoot(undefined);
});

it.skipIf(process.platform === "win32")(
  "reuses one pinned app-server across bounded turns and isolates authority, credentials and state",
  { timeout: 90_000 },
  async (context) => {
    const dirs = useAutoCleanupTempDirTracker((cleanup) =>
      context.onTestFinished(async () => {
        await closeOpenClawStateDatabaseAsync();
        cleanup();
      }),
    );
    const root = await fs.realpath(dirs.make("codex-isolated-native-"));
    const logFile = path.join(root, "gateway.log");
    await fs.writeFile(logFile, "");
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile });
    getChildLogger();
    context.onTestFinished(() => {
      setLoggerOverride(null);
      resetLogger();
    });
    const native = await createCodexNativeTestState(root);
    const catalogPath = path.join(root, "models.json");
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4",
            display_name: "Synthetic isolated inference model",
            supported_reasoning_levels: [],
            shell_type: "local",
            visibility: "list",
            supported_in_api: true,
            priority: 1,
            support_verbosity: false,
            truncation_policy: { mode: "bytes", limit: 10000 },
            experimental_supported_tools: [],
            context_window: 200000,
            model_messages: {
              instructions_template: "You are a test assistant.",
              collaboration_modes: { default: "Synthetic model-owned default policy." },
            },
          },
        ],
      }),
    );
    for (const [key, value] of Object.entries(native.env)) {
      vi.stubEnv(key, value);
    }
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    await fs.symlink(process.execPath, path.join(bin, "node"));
    vi.stubEnv("PATH", bin);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("CODEX_API_KEY", undefined);
    vi.stubEnv("OPENCLAW_CODEX_APP_SERVER_BIN", undefined);
    setManagedCodexPluginRoot(path.resolve("extensions/codex"));
    transport.models = [];
    transport.paths = [];
    transport.prompts = [];
    const upstream = createServer();
    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (socket, req) => {
      socket.on("message", (data) => {
        const bytes = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        const body = JSON.parse(bytes.toString("utf8"));
        const input = JSON.stringify(body.input);
        const credential = input.includes("ROTATED_CREDENTIAL")
          ? "synthetic-other-key"
          : "synthetic-native-key";
        expect(req.headers.authorization).toBe(`Bearer ${credential}`);
        transport.prompts.push(input);
        transport.models.push(body.model);
        expect(body.tool_choice).toBe("none");
        if (transport.prompts.at(-1)?.includes("WITHHOLD_RESPONSE")) {
          return;
        }
        for (const event of events()) {
          socket.send(JSON.stringify(event));
        }
      });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string") {
      throw new Error("fixture listener");
    }
    transport.upstream = `ws://127.0.0.1:${address.port}`;
    context.onTestFinished(() => {
      for (const socket of wss.clients) {
        socket.terminate();
      }
      wss.close();
      upstream.close();
    });
    const params = isolatedParams({ version: 1, profiles: {} }, "unused", root, native.cwd);
    params.timeoutMs = 45_000;
    params.authorization = {
      owner: "host",
      model: {
        provider: "openai",
        id: "gpt-5.4",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      } as Model,
      auth: {
        mode: "api-key",
        apiKey: "synthetic-native-key",
        profileId: "openai:synthetic",
        source: "fixture",
      },
    };
    const spawn = stdio.spawnCodexStdio;
    const children: ReturnType<typeof spawn>[] = [];
    vi.spyOn(stdio, "spawnCodexStdio").mockImplementation((...args) => {
      const child = spawn(...args);
      children.push(child);
      return child;
    });
    const options = {
      pluginConfig: {
        appServer: {
          args: ["-c", `model_catalog_json=${JSON.stringify(catalogPath)}`, "app-server"],
          transport: "stdio" as const,
          homeScope: "agent" as const,
        },
      },
    };
    const request = {
      ...params,
      purpose: "session-activity-summary",
      allowProcessReuse: true,
    } as const;
    for (let index = 0; index < 5; index++) {
      let finished = false;
      const result = await runCodexIsolatedCompletion(
        {
          ...request,
          prompt: `BOUNDED_INPUT_${index}`,
          assertCurrent: () => {
            if (finished) {
              throw new Error("Fixture request has finished");
            }
          },
        },
        options,
      );
      finished = true;
      expect(result.assistant).toMatchObject({
        provider: "openai",
        model: "gpt-5.4",
        api: "openai-responses",
        content: [{ type: "text", text: "NATIVE_BOUNDARY_OK" }],
      });
    }
    expect(children).toHaveLength(1);
    expect(transport.models).toHaveLength(5);
    for (const [index, input] of transport.prompts.entries()) {
      expect(input.match(/BOUNDED_INPUT_\d/gu)).toEqual([`BOUNDED_INPUT_${index}`]);
    }
    const cancellation = new AbortController();
    const cancelled = runCodexIsolatedCompletion(
      {
        ...request,
        prompt: "WITHHOLD_RESPONSE",
        abortSignal: cancellation.signal,
      },
      options,
    ).catch((error: unknown) => error);
    await vi.waitFor(
      () => {
        expect(transport.prompts.at(-1)).toContain("WITHHOLD_RESPONSE");
      },
      { timeout: 15_000 },
    );
    const starting = children.length;
    const peer = runCodexIsolatedCompletion(request, options);
    cancellation.abort(new Error("cancel only this request"));
    expect(await cancelled).toMatchObject({
      message: "codex app-server isolated completion turn aborted",
    });
    await expect(peer).resolves.toMatchObject({ assistant: { stopReason: "stop" } });
    await expect(runCodexIsolatedCompletion(request, options)).resolves.toMatchObject({
      assistant: { stopReason: "stop" },
    });
    expect(children).toHaveLength(starting);
    for (let index = 0; index < 2; index++) {
      await expect(
        runCodexIsolatedCompletion({ ...request, allowProcessReuse: false }, options),
      ).resolves.toMatchObject({ assistant: { stopReason: "stop" } });
      expect(children).toHaveLength(starting + index + 1);
      const child = children[starting + index];
      expect(child && (child.exitCode !== null || child.signalCode !== null)).toBe(true);
    }
    for (const variant of [
      { ...request, agentDir: path.join(root, "different-agent") },
      {
        ...request,
        prompt: "ROTATED_CREDENTIAL",
        authorization: {
          ...params.authorization,
          auth: { ...params.authorization.auth, apiKey: "synthetic-other-key" },
        },
      },
    ]) {
      await expect(runCodexIsolatedCompletion(variant, options)).resolves.toMatchObject({
        assistant: { stopReason: "stop" },
      });
    }
    expect(children).toHaveLength(starting + 4);
    await fs.appendFile(catalogPath, "\n");
    await runCodexIsolatedCompletion(request, options);
    expect(children).toHaveLength(starting + 5);
    await expect
      .poll(async () =>
        (await fs.readFile(logFile, "utf8"))
          .split("\n")
          .map((line) =>
            line
              .match(/Codex bounded app-server started purpose=([\w-]+) admission=([\w-]+)/u)
              ?.slice(1),
          )
          .filter(Boolean),
      )
      .toEqual([
        ["session-activity-summary", "no-operator-authority"],
        ["session-activity-summary", "operator"],
        ["session-activity-summary", "operator"],
        ["session-activity-summary", "no-operator-authority"],
        ["session-activity-summary", "no-operator-authority"],
        ["session-activity-summary", "no-operator-authority"],
      ]);
    expect(transport.paths.length).toBeGreaterThan(0);
    for (const target of transport.paths) {
      expect(target).toMatch(/^(?:wss|https):\/\/api\.openai\.com\/v1\/responses$/);
    }
  },
);
