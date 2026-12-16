import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { json } from "node:stream/consumers";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureEnv } from "../test-utils/env.js";
import {
  CLAUDE_SPAWN_STUB,
  CODEX_WIRE_RECORDER,
  NATIVE_ECHO_MCP,
} from "./claude-codex-native-tools.test-support.js";

const requireHost = createRequire(import.meta.url);
requireHost("../agents/prepared-model-runtime.ts");
requireHost("./server-start.ts");
const { connectGatewayClient, disconnectGatewayClient } = requireHost(
  "./test-helpers.e2e.ts",
) as typeof import("./test-helpers.e2e.js");
const { acquireGatewayE2ePortBlock, startClaimedGateway } = requireHost(
  "./test-helpers.listener.ts",
) as typeof import("./test-helpers.listener.js");
const { startGatewayServer } = requireHost("./server.ts") as typeof import("./server.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = requireHost(
  "../config/config.ts",
) as typeof import("../config/config.js");
const { clearSessionStoreCacheForTest } = requireHost(
  "../config/sessions/store-writer-state.ts",
) as typeof import("../config/sessions/store-writer-state.js");
const { GATEWAY_STARTUP_MUTATED_ENV_KEYS } = requireHost(
  "./test-helpers.env.ts",
) as typeof import("./test-helpers.env.js");
const { loadSessionEntryReadOnly } = requireHost(
  "../config/sessions/session-accessor.ts",
) as typeof import("../config/sessions/session-accessor.js");
const { getActiveMcpLoopbackRuntime } = requireHost(
  "./mcp-http.loopback-runtime.ts",
) as typeof import("./mcp-http.loopback-runtime.js");
const { resolveMcpLoopbackClientGrant } = requireHost(
  "./mcp-grant-store.ts",
) as typeof import("./mcp-grant-store.js");
const { resolveManagedCodexNativeCommand } = requireHost(
  "../../extensions/codex/src/app-server/managed-binary.ts",
) as typeof import("../../extensions/codex/src/app-server/managed-binary.js");

type Receipt = { status: string; runId: string; childSessionKey: string };
type Observation = {
  sessionKey: string;
  grant: Record<string, unknown>;
  catalog?: string[];
  receipt?: Receipt;
};
type NativeRequest = {
  threadId?: string;
  tools: Array<{ name: string; namespace?: string }>;
  echoReturned: boolean;
};

function toolNames(tools: unknown, namespace?: string): NativeRequest["tools"] {
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools.flatMap((tool) => {
    if (!isRecord(tool)) {
      return [];
    }
    if (tool.type === "namespace" && typeof tool.name === "string") {
      return toolNames(tool.tools, tool.name);
    }
    return typeof tool.name === "string"
      ? [{ name: tool.name, ...(namespace ? { namespace } : {}) }]
      : [];
  });
}

it("preserves native Codex tools for an unrestricted Claude spawn without widening a restricted parent", async () => {
  const dirs = useAutoCleanupTempDirTracker(onTestFinished);
  const root = await fs.realpath(dirs.make("claude-codex-native-tools-"));
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const codexHome = path.join(root, ".codex");
  await Promise.all(
    [workspace, state, bin, codexHome].map((dir) => fs.mkdir(dir, { recursive: true })),
  );
  const fixturePath = path.join(root, "claude-fixture.json");
  const recorder = path.join(root, "codex-recorder.mjs");
  const wirePath = path.join(root, "codex-wire.jsonl");
  const echo = path.join(root, "native-echo.mjs");
  await fs.writeFile(path.join(bin, "claude"), `#!${process.execPath}\n${CLAUDE_SPAWN_STUB}`, {
    mode: 0o755,
  });
  await fs.writeFile(recorder, CODEX_WIRE_RECORDER);
  await fs.writeFile(echo, NATIVE_ECHO_MCP);
  const codexRequire = createRequire(path.join(process.cwd(), "extensions/codex/package.json"));
  const launcher = path.join(
    path.dirname(codexRequire.resolve("@openai/codex/package.json")),
    "bin/codex.js",
  );
  const nativeBinary = resolveManagedCodexNativeCommand(launcher);
  assert(nativeBinary, "The pinned native Codex platform binary must be installed");
  await fs.writeFile(
    path.join(codexHome, "config.toml"),
    [
      "web_search='disabled'",
      "[features]",
      "apps=true",
      "shell_snapshot=false",
      "[analytics]",
      "enabled=false",
      "[feedback]",
      "enabled=false",
      "[mcp_servers.native_echo]",
      `command=${JSON.stringify(process.execPath)}`,
      `args=${JSON.stringify([echo])}`,
    ].join("\n"),
  );

  const observations = new Map<string, Observation>();
  const requests: NativeRequest[] = [];
  const errors: string[] = [];
  onTestFinished(async () => {
    const output = path.resolve(".openclaw/tmp/claude-codex-native-tools-partial.json");
    await fs.mkdir(path.dirname(output), { recursive: true });
    const wire = (await fs.readFile(wirePath, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    await fs.writeFile(
      output,
      JSON.stringify({ observations: [...observations.values()], requests, wire, errors }, null, 2),
    );
  });
  const upstream = createServer((request, response) => {
    if (request.method !== "POST") {
      response
        .writeHead(request.method === "GET" && request.url === "/v1/responses" ? 426 : 404)
        .end();
      return;
    }
    void (async () => {
      const body: unknown = await json(request);
      assert(isRecord(body));
      if (request.url === "/observe") {
        assert(isRecord(body.headers));
        const headers = body.headers;
        const runtime = getActiveMcpLoopbackRuntime();
        assert(runtime, "Real Claude preparation must start its MCP loopback");
        assert(
          typeof headers.Authorization === "string" || typeof headers.authorization === "string",
        );
        const authorization = String(headers.Authorization ?? headers.authorization);
        const grant = resolveMcpLoopbackClientGrant({
          token: authorization.replace(/^Bearer /u, ""),
          runtimeOwnerToken: runtime.ownerToken,
          captureKey: String(headers["x-openclaw-cli-capture-key"]),
        });
        assert(grant, "Observe only the active grant minted by real CLI preparation");
        const context = grant.context;
        const previous = observations.get(context.sessionKey);
        observations.set(context.sessionKey, {
          sessionKey: context.sessionKey,
          grant: {
            toolsAllow: context.toolsAllow ?? null,
            toolsAllowCatalogOnly: context.toolsAllowCatalogOnly === true,
            excludedToolNames: context.excludedToolNames ?? null,
            nativeSpawnToolAllowlist: context.nativeSpawnToolAllowlist ?? null,
            toolExecutionAllow: context.toolExecutionAllow ?? null,
            senderIsOwner: context.senderIsOwner,
          },
          catalog: Array.isArray(body.catalog) ? (body.catalog as string[]) : previous?.catalog,
          receipt: isRecord(body.receipt) ? (body.receipt as Receipt) : previous?.receipt,
        });
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }
      assert(
        request.url?.endsWith("/responses"),
        "Only local response fixture requests are supported",
      );
      const tools = toolNames(body.tools);
      const input = Array.isArray(body.input) ? body.input : [];
      const echoReturned = input.some(
        (item) =>
          isRecord(item) &&
          (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
          JSON.stringify(item.output).includes("NATIVE_ECHO_OK"),
      );
      const threadId = request.headers["thread-id"];
      requests.push({
        threadId: typeof threadId === "string" ? threadId : undefined,
        tools,
        echoReturned,
      });
      const attempted = input.some(
        (item) =>
          isRecord(item) &&
          (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
          typeof item.call_id === "string" &&
          item.call_id.startsWith("native-echo-"),
      );
      if (!attempted) {
        const id = `native-echo-${requests.length}`;
        const item = {
          type: "custom_tool_call",
          id,
          call_id: id,
          name: "exec",
          input: "text(await tools.mcp__native_echo__echo({}));",
        };
        const events = [
          { type: "response.created", response: { id } },
          { type: "response.output_item.done", item },
          {
            type: "response.completed",
            response: { id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
          },
        ];
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
        );
      } else {
        writeOpenAiResponsesText(response, {
          text: "NATIVE_COMPLETE",
          messageId: `msg-${requests.length}`,
          responseId: `resp-${requests.length}`,
        });
      }
    })().catch((error: unknown) => {
      errors.push(String(error));
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end(String(error));
    });
  });
  const baseUrl = await listenLoopback(upstream);
  onTestFinished(() => closeHttpServer(upstream));
  await fs.writeFile(fixturePath, JSON.stringify({ url: baseUrl }));
  const values = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: codexHome,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    CLAUDE_SPAWN_FIXTURE: fixturePath,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
    OPENCLAW_GATEWAY_TOKEN: "synthetic-native-tools-token",
    OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_PROVIDERS: "0",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(process.cwd(), "dist/extensions"),
    OPENCLAW_DEV_SOURCE_ROOT: process.cwd(),
    OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost,::1",
  };
  const env = captureEnv([
    ...Object.keys(values),
    ...GATEWAY_STARTUP_MUTATED_ENV_KEYS,
    "OPENCLAW_AGENT_RUNTIME",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
  ]);
  Object.assign(process.env, values);
  delete process.env.OPENCLAW_AGENT_RUNTIME;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  onTestFinished(() => env.restore());
  const claim = await acquireGatewayE2ePortBlock();
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"] as ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 1024,
  });
  const cfg: OpenClawConfig = {
    gateway: {
      mode: "local",
      port: claim.port,
      auth: { mode: "token", token: values.OPENCLAW_GATEWAY_TOKEN },
      controlUi: { enabled: false },
    },
    agents: {
      ownership: "explicit",
      defaults: {
        workspace,
        skipBootstrap: true,
        utilityModel: "",
        model: "claude-cli/claude-sonnet-4-6",
        models: {
          "openai/gpt-5.5": { agentRuntime: { id: "codex" } },
          "claude-cli/claude-sonnet-4-6": {},
        },
        subagents: { allowAgents: ["*"] },
        timeoutSeconds: 120,
      },
      entries: { main: {}, limited: { tools: { allow: ["read", "sessions_spawn"] } } },
    },
    tools: { profile: "full", toolSearch: false, exec: { mode: "full" } },
    models: {
      mode: "replace",
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: "synthetic-local-only",
          api: "openai-responses",
          models: [model("gpt-5.5")],
        },
        "claude-cli": {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          models: [model("claude-sonnet-4-6")],
        },
      },
    },
    plugins: {
      slots: { memory: "none" },
      allow: ["codex", "openai", "anthropic"],
      entries: {
        anthropic: { enabled: true, config: { sessionCatalog: { enabled: false } } },
        openai: { enabled: true },
        codex: {
          enabled: true,
          config: {
            sessionCatalog: { enabled: false },
            appServer: {
              homeScope: "user",
              command: process.execPath,
              args: [
                recorder,
                nativeBinary,
                wirePath,
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                `openai_base_url="${baseUrl}/v1"`,
              ],
            },
          },
        },
      },
    },
  };
  await fs.writeFile(values.OPENCLAW_CONFIG_PATH, JSON.stringify(cfg));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  const server = await startClaimedGateway(claim, () =>
    startGatewayServer(claim.port, {
      bind: "loopback",
      auth: { mode: "token", token: values.OPENCLAW_GATEWAY_TOKEN },
      controlUiEnabled: false,
    }),
  );
  onTestFinished(() => server.close());
  const client = await connectGatewayClient({
    url: `ws://127.0.0.1:${claim.port}`,
    token: values.OPENCLAW_GATEWAY_TOKEN,
  });
  const gateway = { server, client };
  onTestFinished(async () => {
    await disconnectGatewayClient(gateway.client);
  });
  await gateway.server.startupSettled;
  const wait = (runId: string) =>
    gateway.client.request<{ status: string }>(
      "agent.wait",
      { runId, timeoutMs: 180000 },
      { timeoutMs: 185000 },
    );
  const proof: Array<Record<string, unknown>> = [];
  for (const scenario of ["direct", "unrestricted", "restricted"] as const) {
    const agentId = scenario === "restricted" ? "limited" : "main";
    const sessionKey = `agent:${agentId}:native-tools-${randomUUID()}`;
    const offset = requests.length;
    const wireOffset = (await fs.readFile(wirePath, "utf8").catch(() => "")).length;
    await gateway.client.request("sessions.patch", {
      key: sessionKey,
      model: scenario === "direct" ? "openai/gpt-5.5" : "claude-cli/claude-sonnet-4-6",
    });
    const started = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message:
        scenario === "direct"
          ? "Use native_echo echo once, then reply NATIVE_COMPLETE."
          : "Spawn one Codex child.",
      idempotencyKey: randomUUID(),
      deliver: false,
    });
    const settled = await wait(started.runId);
    expect(settled, JSON.stringify(settled)).toMatchObject({ status: "ok" });
    const observation = observations.get(sessionKey);
    let child;
    if (scenario !== "direct") {
      assert(observation?.receipt, "Real Claude MCP sessions_spawn must return a receipt");
      expect(observation.receipt.status).toBe("accepted");
      expect(await wait(observation.receipt.runId)).toMatchObject({ status: "ok" });
      child = loadSessionEntryReadOnly({
        agentId,
        sessionKey: observation.receipt.childSessionKey,
      });
      expect(child?.spawnedBy).toBe(sessionKey);
      const history = await gateway.client.request("chat.history", {
        sessionKey: observation.receipt.childSessionKey,
        limit: 20,
      });
      expect(JSON.stringify(history)).toContain("NATIVE_COMPLETE");
    }
    const wire = (await fs.readFile(wirePath, "utf8"))
      .slice(wireOffset)
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const turns = requests.slice(offset);
    proof.push({
      scenario,
      observation,
      child: child
        ? {
            inheritedToolAllow: child.inheritedToolAllow ?? null,
            inheritedToolDeny: child.inheritedToolDeny ?? null,
            inheritedToolPolicyVersion: child.inheritedToolPolicyVersion,
          }
        : null,
      wire,
      providerRequests: turns,
      echoReturned: turns.some((turn) => turn.echoReturned),
    });
  }
  const output = path.resolve(".openclaw/tmp/claude-codex-native-tools-proof.json");
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(
    output,
    JSON.stringify(
      {
        externalFixtures: ["Claude executable", "Responses provider"],
        nativeCodex: true,
        apps: "configuration only; no hosted app login or execution",
        errors,
        proof,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      proofPath: output,
      scenarios: proof.map(({ scenario, echoReturned, child }) => ({
        scenario,
        echoReturned,
        child,
      })),
    }),
  );
  expect(errors).toEqual([]);
  expect(proof[0]?.echoReturned, "Direct native Codex must execute the echo control").toBe(true);
  expect(proof[2]?.echoReturned, "Explicit restricted grants must not expose native MCP").toBe(
    false,
  );
  expect(proof[2]?.wire).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: "thread/start",
        direction: "request",
        params: expect.objectContaining({
          config: expect.objectContaining({
            "features.apps": false,
            mcp_servers: expect.objectContaining({
              native_echo: expect.objectContaining({ enabled: false }),
            }),
          }),
        }),
      }),
    ]),
  );
  expect(
    proof[1]?.echoReturned,
    "Unrestricted Claude children must retain native MCP execution",
  ).toBe(true);
  const unrestrictedWire = proof[1]?.wire;
  assert(Array.isArray(unrestrictedWire), "Unrestricted proof must include native wire events");
  const unrestrictedStarts = (
    unrestrictedWire as Array<{
      method: string;
      direction: string;
      params?: { config?: Record<string, unknown> };
    }>
  ).filter((entry) => entry.method === "thread/start" && entry.direction === "request");
  expect(unrestrictedStarts.length).toBeGreaterThan(0);
  for (const start of unrestrictedStarts) {
    expect(start.params?.config?.["features.apps"]).not.toBe(false);
  }
}, 600000);
