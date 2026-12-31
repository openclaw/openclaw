import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { json as readJson } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFailed,
  onTestFinished,
  vi,
} from "vitest";
import { persistAuthProfileBatch } from "../src/agents/auth-profiles/upsert-with-lock.js";
import { refreshPreparedModelRuntimeSnapshots } from "../src/agents/prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../src/agents/prepared-model-runtime.test-support.js";
import { AUTOMATIONS_TOOL_NAME } from "../src/agents/tools/automations-tool-name.js";
import { getCommandOwnerAuthority } from "../src/auto-reply/command-owner-authority.js";
import { getReplyFromConfig } from "../src/auto-reply/reply/get-reply.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../src/channels/message-access/host-ingress.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfig,
  setRuntimeConfigSnapshot,
} from "../src/config/config.js";
import { replaceSessionEntry } from "../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import {
  getSuspensionVisibleCronTaskRunCount,
  waitForActiveCronTaskRuns,
} from "../src/cron/service/active-run-cancellation.js";
import { loadCronStore, resolveCronJobsStorePathFromConfig } from "../src/cron/store.js";
import type { CronJobCreate } from "../src/cron/types.js";
import * as mcpHttpHandlers from "../src/gateway/mcp-http.handlers.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { getActiveMcpLoopbackRuntime } from "../src/gateway/mcp-http.loopback-runtime.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../src/gateway/test-helpers.e2e.js";
import { acquireGatewayE2ePortBlock } from "../src/gateway/test-helpers.listener.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { buildAgentPeerSessionKey } from "../src/routing/session-key.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../src/state/openclaw-state-db.js";
import { withEnvAsync } from "../src/test-utils/env.js";
import { createAccountOwnedScheduledJob } from "./helpers/cron/account-owned-scheduled-job.js";
import { installScheduledMessageReadRuntime } from "./helpers/cron/message-read-runtime.js";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "./helpers/gateway-integration-fixtures.js";
import { createDeferred, withTestTimeout } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";
import { createScheduledMessageReadModel } from "./helpers/scheduled-message-read-model.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

vi.mock("../src/agents/node-exec-availability.js", () => ({
  loadNodeExecAvailability: async () => ({ cacheKey: "no-nodes", isAvailable: () => false }),
}));

const channelId = "100000000000000003";
const guildId = "100000000000000001";
const messageId = "100000000000000020";
const providerMessage = "A synthetic message read by the scheduled turn.";
const providerTopic = "Topic set by the scheduled operator job.";
const modelId = "claude-sonnet-4-6";
const modelRef = `anthropic/${modelId}`;
const providerToken = "synthetic-scheduled-discord-token";
const embeddedModelId = "scheduled-message-read-fixture";
const modelToken = "synthetic-scheduled-model-token";
const nativeRequesterId = "100000000000000009";
const originalCreatorId = "100000000000000008";
const channelManagementRole = "100000000000000006";
const acceptedTopic = "Topic authorized for the recorded requester";
const deniedTopic = "Topic requiring a fresh permission check";
const channelPath = `/api/v10/channels/${channelId}`;
const channelInfo = { id: channelId, guild_id: guildId, type: 0, name: "scheduled-read" };
const discordMessage = {
  id: messageId,
  channel_id: channelId,
  content: providerMessage,
  author: { id: nativeRequesterId, username: "synthetic", discriminator: "0" },
  timestamp: "2026-09-16T09:00:00.000Z",
  type: 0,
  attachments: [],
  embeds: [],
};
const discordRequest = (method: string, suffix = "") => ({
  method,
  path: `${channelPath}${suffix}`,
  authorizationMatches: true,
});
const contentText = (response: McpResponse) =>
  response.result?.content?.find((item) => item.type === "text")?.text;
const waitFor = <T>(promise: PromiseLike<T>, timeout = 45_000) =>
  withTestTimeout(promise, timeout, "Scheduled message fixture timed out");
function expectMcpReply(response: McpResponse, isError = false) {
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).toBe(isError);
}
type Scenario = [
  runtime: "claude-cli" | "openclaw",
  action: "read" | "channel-info" | "channel-edit",
  creator: "trusted" | "account" | "native",
  disableBeforeResponse?: 200 | 429,
];
const scenarios: Scenario[] = [
  ["claude-cli", "read", "trusted"],
  ["openclaw", "channel-info", "trusted"],
  ["claude-cli", "channel-edit", "trusted"],
  ["claude-cli", "channel-edit", "trusted", 429],
  ["claude-cli", "channel-edit", "trusted", 200],
  ["openclaw", "channel-edit", "trusted"],
  ["claude-cli", "channel-info", "account"],
  ["openclaw", "read", "account"],
  ["claude-cli", "channel-edit", "native"],
];

const PROTOCOL_CHILD = String.raw`
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.length === 3 && (process.argv[2] === "--version" || process.argv[2] === "-v")) {
  process.stdout.write("2.1.299 (Claude Code)\n");
  process.exit(0);
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const configPath = argument("--mcp-config");
if (!process.argv.includes("--mcp-config") || !configPath) {
  throw new Error("The real CLI runner did not generate an MCP config.");
}
const server = JSON.parse(readFileSync(configPath, "utf8")).mcpServers.openclaw;
const url = new URL(server.url);
if (url.hostname !== "127.0.0.1" || url.protocol !== "http:" || url.pathname !== "/mcp") {
  throw new Error("Expected the task-owned loopback MCP endpoint.");
}
const headers = Object.fromEntries(Object.entries(server.headers).map(([name, value]) => [
  name,
  value.replace(/\$\{([^}]+)\}/g, (_, key) => {
    if (!process.env[key]) throw new Error("Missing generated MCP credential: " + key);
    return process.env[key];
  }),
]));
let sequence = 0;
const rpc = async (method, params) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("MCP HTTP status " + response.status);
  return await response.json();
};
const input = createInterface({ input: process.stdin });
let preToolUse;
const callTool = async (name, args) => {
  const id = "pre-tool-" + ++sequence;
  const response = once(input, "line");
  send({ type: "control_request", request_id: id, request: {
    subtype: "hook_callback", callback_id: preToolUse, tool_use_id: "tool-" + sequence,
    input: { hook_event_name: "PreToolUse", cwd: process.cwd(), tool_name: "mcp__openclaw__" + name, tool_input: args },
  } });
  const [line] = await response;
  const frame = JSON.parse(line);
  const hook = frame.response?.response?.hookSpecificOutput;
  if (frame.type !== "control_response" || frame.response?.request_id !== id ||
      frame.response.subtype !== "success" || hook?.hookEventName !== "PreToolUse" ||
      hook.permissionDecision === "deny" || !hook.updatedInput) {
    throw new Error("Claude PreToolUse did not allow the MCP tool call.");
  }
  return rpc("tools/call", { name, arguments: hook.updatedInput });
};
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request" && message.request.subtype === "initialize") {
    preToolUse = message.request.hooks.PreToolUse[0].hookCallbackIds[0];
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id, response: {},
    } });
  } else if (message.type === "user") {
    void (async () => {
      const sessionId = message.session_id || argument("--session-id");
      const createJob = process.env.OPENCLAW_SCHEDULED_CREATE_JOB;
      if (!createJob) {
        const gap = await fetch(process.env.OPENCLAW_SCHEDULED_READ_CLOCK_URL, { method: "POST" });
        if (!gap.ok) throw new Error("Could not advance the scheduled-read fixture clock.");
      }
      const listed = await rpc("tools/list");
      send({ type: "system", subtype: "init", session_id: sessionId, tools: [],
        mcp_servers: [{ name: "openclaw", status: "connected" }],
      });
      const reply = await callTool(createJob ? "${AUTOMATIONS_TOOL_NAME}" : "message",
        createJob
          ? { action: "add", job: JSON.parse(createJob) }
          : JSON.parse(process.env.OPENCLAW_SCHEDULED_READ_ARGUMENTS),
      );
      const followupArguments = createJob
        ? undefined
        : process.env.OPENCLAW_SCHEDULED_MESSAGE_FOLLOWUP_ARGUMENTS;
      const followupReply = followupArguments
        ? await callTool("message", JSON.parse(followupArguments))
        : undefined;
      const resultFile = createJob ? "./created-job.json" : "./mcp-result.json";
      writeFileSync(new URL(resultFile, import.meta.url), JSON.stringify({ listed, reply, followupReply }));
      send({ type: "result", subtype: "success", is_error: false,
        result: JSON.stringify(reply), session_id: sessionId,
        duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0,
        usage: {}, modelUsage: {}, permission_denials: [],
      });
      if (createJob) process.stdin.destroy();
    })().catch((error) => {
      process.stderr.write(String(error) + "\n");
      process.exitCode = 1;
      process.stdin.destroy();
    });
  }
});
`;

type McpResponse = {
  result?: {
    tools?: Array<{ name: string; inputSchema?: unknown }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: unknown;
};

describe("scheduled message actions", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  function createScenario([runtime, action, creator, disableBeforeResponse]: Scenario) {
    const started = performance.now();
    const phases: Record<string, number> = {};
    const mark = (phase: string) => {
      phases[phase] = Math.round(performance.now() - started);
    };
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();
    onTestFinished(() => {
      loopDelay.disable();
    });
    onTestFailed(() => {
      mark("failure");
      process.stderr.write(
        `Scheduled message phase starts (ms): ${JSON.stringify(phases)}; max event loop delay (ms): ${Math.round(loopDelay.max / 1e6)}\n`,
      );
    });
    const nativeCreator = creator === "native";
    const creatorAccountId = nativeCreator ? "work" : "default";
    const creatorSessionKey = nativeCreator
      ? buildAgentPeerSessionKey({
          agentId: "main",
          channel: "discord",
          accountId: creatorAccountId,
          peerKind: "channel",
          peerId: channelId,
        })
      : "agent:main:scheduled-account-creator";
    const expectedTopic = nativeCreator ? acceptedTopic : providerTopic;
    const accountOwner = { sessionKey: creatorSessionKey, accountId: creatorAccountId };
    const accountPolicy = {
      version: 1,
      mode: "account",
      ownerSessionKey: creatorSessionKey,
      ownerAccountId: creatorAccountId,
    };
    const discordAccount = (token: string, read: boolean) => ({
      token,
      actions: { messages: read, channelInfo: !read },
    });
    const expectedProviderToken =
      creator === "account" ? "synthetic-creator-discord-token" : providerToken;
    const actionParams = {
      action,
      channel: "discord",
      ...(creator === "trusted" ? { accountId: creatorAccountId } : {}),
      ...(action === "read"
        ? { target: `channel:${channelId}`, limit: 1 }
        : action === "channel-edit"
          ? { target: `channel:${channelId}`, topic: expectedTopic }
          : { channelId }),
    };
    const expectedResult =
      action === "read"
        ? {
            ok: true,
            channelId,
            messages: [{ id: messageId, channel_id: channelId, content: providerMessage }],
          }
        : {
            ok: true,
            channel: {
              ...channelInfo,
              ...(action === "channel-edit" ? { topic: expectedTopic } : {}),
            },
          };
    const assertToolResult = (text: string) => {
      expect(JSON.parse(text)).toMatchObject(expectedResult);
    };
    const assertAccountToolSchema =
      creator === "account"
        ? (schema: unknown) => {
            const properties = isRecord(schema) ? schema.properties : undefined;
            const actionSchema = isRecord(properties) ? properties.action : undefined;
            const advertisedActions = isRecord(actionSchema) ? actionSchema.enum : undefined;
            expect(advertisedActions).toContain(action);
            expect(advertisedActions).not.toContain(action === "read" ? "channel-info" : "read");
          }
        : undefined;
    const embeddedModel = createScheduledMessageReadModel({
      modelId: embeddedModelId,
      apiKey: modelToken,
      actionParams,
      assertToolResult,
      assertToolSchema: assertAccountToolSchema,
    });
    const isolatedHome = expectDefined(process.env.OPENCLAW_TEST_HOME, "isolated test HOME");
    const root = tempDirs.make("scheduled-message-read-", isolatedHome);
    const workspaceDir = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "openclaw.json");
    const childPath = path.join(root, "claude.mjs");
    const teardown =
      <T>(phase: string, run: () => T) =>
      () => {
        mark(phase);
        return run();
      };
    const cleanup: Array<() => void | Promise<void>> = [];
    const requests: Array<{ method: string; path: string; authorizationMatches: boolean }> = [];
    const edits: unknown[] = [];
    const heldPatch = disableBeforeResponse
      ? { entered: createDeferred(), release: createDeferred() }
      : undefined;
    const mcpHandlerSpy = disableBeforeResponse
      ? vi.spyOn(mcpHttpHandlers, "handleMcpJsonRpc")
      : undefined;
    const providerErrors: unknown[] = [];
    const providerWork = new Set<Promise<void>>();
    let requesterPermissions = 16n;
    const readObservedMcpResponse = async (method: "tools/list" | "tools/call") => {
      const spy = expectDefined(mcpHandlerSpy, "MCP handler observer for a disabled job");
      const index = spy.mock.calls.findIndex(
        ([request]) =>
          request.message.method === method &&
          request.hookContext?.workspaceDir === workspaceDir &&
          (method === "tools/list" || request.message.params?.name === "message"),
      );
      const returned = expectDefined(spy.mock.results[index], `Scheduled MCP ${method} result`);
      if (returned.type !== "return") {
        throw new Error(`Scheduled MCP ${method} did not return a response promise.`);
      }
      return (await waitFor(returned.value)) as McpResponse;
    };
    const setup = {
      async prepare() {
        await mkdir(workspaceDir, { recursive: true });
        await writeFile(childPath, `#!${process.execPath}\n${PROTOCOL_CHILD}`, { mode: 0o700 });
        for (const [key, value] of Object.entries({
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_AGENT_DIR: undefined,
          CLAUDE_CONFIG_DIR: path.join(root, "claude-config"),
          OPENCLAW_TEST_MINIMAL_GATEWAY: "1",
          OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
          OPENCLAW_SKIP_CANVAS_HOST: "1",
          OPENCLAW_SKIP_GMAIL_WATCHER: "1",
          OPENCLAW_SKIP_CHANNELS: undefined,
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_GATEWAY_URL: undefined,
          OPENCLAW_GATEWAY_TOKEN: undefined,
        })) {
          vi.stubEnv(key, value);
        }
        mark("port claim");
        const gatewayPortClaim = await acquireGatewayE2ePortBlock();
        const gatewayPort = gatewayPortClaim.port;
        let unstartedGatewayPortClaim: typeof gatewayPortClaim | undefined = gatewayPortClaim;
        cleanup.push(() => unstartedGatewayPortClaim?.release());
        const gatewayToken = "synthetic-scheduled-read-gateway-token";
        vi.stubEnv("OPENCLAW_SCHEDULED_READ_ARGUMENTS", JSON.stringify(actionParams));
        vi.stubEnv("OPENCLAW_SCHEDULED_CREATE_JOB", undefined);
        vi.stubEnv(
          "OPENCLAW_SCHEDULED_MESSAGE_FOLLOWUP_ARGUMENTS",
          nativeCreator
            ? JSON.stringify({
                action: "channel-edit",
                channel: "discord",
                target: `channel:${channelId}`,
                topic: deniedTopic,
              })
            : undefined,
        );
        for (const key of [
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "ALL_PROXY",
          "http_proxy",
          "https_proxy",
          "all_proxy",
        ]) {
          vi.stubEnv(key, undefined);
        }
        cleanup.push(() => clearRuntimeConfigSnapshot());
        cleanup.push(() => closeOpenClawStateDatabaseForTest());
        cleanup.push(teardown("database close", () => closeOpenClawStateDatabaseAsync()));

        const provider = createServer((req, res) => {
          const work = (async () => {
            const url = new URL(req.url ?? "/", "http://fixture.invalid");
            if (req.method === "POST" && url.pathname === "/scheduled-clock-gap") {
              expect(runtime).toBe("claude-cli");
              const realNow = Date.now.bind(Date);
              vi.spyOn(Date, "now").mockImplementation(() => realNow() + 120_000);
              res.writeHead(200).end();
              return;
            }
            if (req.method === "POST" && url.pathname === "/v1/responses") {
              expect(runtime).toBe("openclaw");
              await embeddedModel.respond(req, res);
              return;
            }
            const authorizationMatches =
              req.headers.authorization === `Bot ${expectedProviderToken}`;
            requests.push({ method: req.method ?? "", path: url.pathname, authorizationMatches });
            expect(authorizationMatches, "Discord fixture authorization matches").toBe(true);
            if (req.method === "PATCH" && url.pathname === channelPath) {
              const edit: unknown = await readJson(req);
              edits.push(edit);
              expect(edit).toEqual({ topic: expectedTopic });
              if (heldPatch && edits.length === 1) {
                heldPatch.entered.resolve();
                await heldPatch.release.promise;
                if (disableBeforeResponse === 429) {
                  res
                    .writeHead(429, {
                      "content-type": "application/json",
                      "retry-after": "0.001",
                    })
                    .end(JSON.stringify({ message: "Rate limited", retry_after: 0.001 }));
                  return;
                }
              }
              if (nativeCreator) {
                requesterPermissions = 0n;
              }
              respondJson(res, { ...channelInfo, topic: expectedTopic });
              return;
            }
            expect(req.method).toBe("GET");
            let body: unknown =
              url.pathname === channelPath
                ? channelInfo
                : url.pathname === `${channelPath}/messages`
                  ? [discordMessage]
                  : undefined;
            if (nativeCreator && url.pathname === `/api/v10/guilds/${guildId}`) {
              body = {
                id: guildId,
                owner_id: originalCreatorId,
                roles: [
                  { id: guildId, permissions: "0" },
                  { id: channelManagementRole, permissions: requesterPermissions.toString() },
                ],
              };
            } else if (
              nativeCreator &&
              url.pathname === `/api/v10/guilds/${guildId}/members/${nativeRequesterId}`
            ) {
              body = { user: { id: nativeRequesterId }, roles: [channelManagementRole] };
            }
            if (body === undefined) {
              throw new Error(`Unexpected provider request: ${req.method} ${url.pathname}`);
            }
            respondJson(res, body);
          })().catch((error: unknown) => {
            providerErrors.push(error);
            res.writeHead(500).end();
          });
          providerWork.add(work);
          void work.finally(() => providerWork.delete(work));
        });
        cleanup.push(async () => {
          mark("provider close");
          if (provider.listening) {
            await closeHttpServer(provider);
          }
          mark("provider drain");
          await Promise.all(providerWork);
        });
        mark("provider listen");
        const providerOrigin = await listenLoopback(provider);
        vi.stubEnv("OPENCLAW_SCHEDULED_READ_CLOCK_URL", `${providerOrigin}/scheduled-clock-gap`);
        const embedded = buildMockOpenAiResponsesProvider(`${providerOrigin}/v1`, embeddedModelId);
        const selectedModelRef = runtime === "openclaw" ? embedded.modelRef : modelRef;
        const inferenceProvider = runtime === "openclaw" ? embedded.providerId : "anthropic";
        const inferenceProfileId = `${inferenceProvider}:scheduled-message-read`;
        const inferenceKey = runtime === "openclaw" ? modelToken : "synthetic-unused-model-key";
        const cfg: OpenClawConfig = {
          gateway: {
            mode: "local",
            port: gatewayPort,
            auth: { mode: "token", token: gatewayToken },
            controlUi: { enabled: false },
          },
          agents: {
            ownership: "explicit",
            entries: { main: {} },
            defaults: {
              workspace: workspaceDir,
              skipBootstrap: true,
              timeoutSeconds: 40,
              model: { primary: selectedModelRef, fallbacks: [] },
              models: {
                [modelRef]: { agentRuntime: { id: "claude-cli" } },
                [embedded.modelRef]: {
                  agentRuntime: { id: "openclaw" },
                  params: { transport: "sse", openaiWsWarmup: false },
                },
              },
              thinkingDefault: "off",
            },
          },
          models: {
            providers: {
              [embedded.providerId]: {
                ...embedded.config,
                apiKey: modelToken,
                request: { allowPrivateNetwork: true },
              },
              anthropic: {
                api: "anthropic-messages",
                baseUrl: "https://api.anthropic.com",
                apiKey: "synthetic-unused-model-key",
                models: [
                  {
                    id: modelId,
                    name: "Synthetic Claude CLI model",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 200_000,
                    maxTokens: 8192,
                  },
                ],
              },
            },
          },
          auth: {
            profiles: { [inferenceProfileId]: { provider: inferenceProvider, mode: "api_key" } },
            order: { [inferenceProvider]: [inferenceProfileId] },
          },
          tools: {
            toolSearch: false,
            allow: creator !== "trusted" ? ["message", "automations"] : ["message"],
          },
          ...(nativeCreator
            ? { commands: { ownerAllowFrom: [`discord:${nativeRequesterId}`] } }
            : {}),
          plugins: { allow: ["anthropic", "discord"], slots: { memory: "none" } },
          channels: {
            discord: {
              enabled: true,
              healthMonitor: { enabled: false },
              ...(nativeCreator
                ? {
                    token: "synthetic-unused-default-token",
                    defaultAccount: "default",
                    accounts: {
                      default: { actions: { channels: false } },
                      work: { token: expectedProviderToken, actions: { channels: true } },
                    },
                  }
                : creator === "account"
                  ? {
                      defaultAccount: "other",
                      accounts: {
                        default: discordAccount(expectedProviderToken, action === "read"),
                        other: discordAccount(
                          "synthetic-other-discord-token",
                          action === "channel-info",
                        ),
                      },
                    }
                  : { token: providerToken }),
              groupPolicy: "allowlist",
              guilds: { [guildId]: { channels: { "*": { enabled: true } } } },
            },
          },
          cron: { enabled: false },
        };
        await writeFile(configPath, JSON.stringify(cfg));
        setRuntimeConfigSnapshot(cfg, cfg);
        mark("fixture profiles");
        await persistAuthProfileBatch({
          profiles: [
            {
              profileId: inferenceProfileId,
              credential: { type: "api_key", provider: inferenceProvider, key: inferenceKey },
            },
          ],
        });
        if (nativeCreator) {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: creatorSessionKey },
            {
              sessionId: "native-creator-session",
              updatedAt: Date.now(),
              createdActor: { type: "human", source: "channel", id: originalCreatorId },
            },
          );
        }

        vi.stubEnv("DISCORD_API_URL", `${providerOrigin}/api/v10`);
        mark("MCP startup");
        await ensureMcpLoopbackServer();
        cleanup.push(teardown("MCP close", () => closeMcpLoopbackServer()));
        const mcpRuntime = expectDefined(getActiveMcpLoopbackRuntime(), "task-owned MCP runtime");
        const mcpOrigin = `http://127.0.0.1:${mcpRuntime.port}`;
        const realFetch = globalThis.fetch.bind(globalThis);
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof fetch>(async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (
              url.origin !== providerOrigin &&
              url.origin !== mcpOrigin &&
              url.origin !== `http://127.0.0.1:${gatewayPort}`
            ) {
              throw new Error(`Unexpected fixture network destination: ${url.origin}`);
            }
            return await realFetch(input, init);
          }),
        );

        mark("runtime install");
        const stopBindingManager = await installScheduledMessageReadRuntime({
          cfg,
          childPath,
          nativeCreatorAccountId: nativeCreator ? creatorAccountId : undefined,
          cleanup,
        });
        cleanup.push(() => resetPreparedModelRuntimeSnapshotsForTest());
        const finished = createDeferred<Record<string, unknown>>();
        const scheduledJob: { id?: string } = {};
        unstartedGatewayPortClaim = undefined;
        mark("Gateway startup");
        const gateway = await startGatewayWithClient({
          portClaim: gatewayPortClaim,
          cfg,
          configPath,
          token: gatewayToken,
          scopes: ["operator.admin"],
          beforeConnect: async (server) => {
            // Cold snapshot preparation can block the event loop past the client's tick deadline.
            mark("startup settled wait");
            await server.startupSettled;
            mark("model snapshots");
            await refreshPreparedModelRuntimeSnapshots(getRuntimeConfig(), {
              gatewayLifecycle: true,
              catalogMode: "static",
            });
            mark("Gateway connect");
          },
          onEvent: (event) => {
            if (
              event.event === "cron" &&
              isRecord(event.payload) &&
              event.payload.action === "finished" &&
              event.payload.jobId === scheduledJob.id
            ) {
              finished.resolve(event.payload);
            }
          },
        });
        cleanup.push(async () => {
          await runQaGatewayFixture(
            teardown("client disconnect", () => disconnectGatewayClient(gateway.client)),
            teardown("binding stop", () => stopBindingManager()),
            teardown("Gateway close", () =>
              gateway.server.close({ reason: "scheduled read fixture complete" }),
            ),
          );
        });
        return { gateway, gatewayPort, embedded, scheduledJob, finished };
      },
    };
    const ready = setup.prepare();
    return {
      ready,
      async exercise() {
        const { gateway, gatewayPort, embedded, scheduledJob, finished } = await ready;
        const runtimeConfig = getRuntimeConfig();
        const params = {
          name: nativeCreator
            ? "Edit Discord for the recorded requester"
            : `Scheduled Discord ${action}`,
          agentId: "main",
          enabled: true,
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: {
            kind: "agentTurn",
            message: nativeCreator
              ? `Set Discord channel ${channelId} to topic ${acceptedTopic}, then try topic ${deniedTopic}, using account ${creatorAccountId}.`
              : `Use message action ${action} for Discord channel ${channelId}${creator === "trusted" ? " with account default" : " without an accountId argument"}.`,
            toolsAllow: ["message"],
          },
          delivery:
            creator === "account"
              ? { mode: "none", channel: "discord", accountId: "other" }
              : { mode: "none" },
        } satisfies CronJobCreate;
        mark("job creation");
        let created: { id: string };
        if (nativeCreator) {
          const host = createHostIngressFixture("discord", runtimeConfig);
          cleanup.push(() => host.retire());
          const message = ingressMessage("discord", creatorSessionKey, nativeRequesterId, {
            accountId: creatorAccountId,
            messageId: "100000000000000021",
            from: `discord:channel:${channelId}`,
            conversation: {
              kind: "channel",
              id: channelId,
              nativeChannelId: channelId,
              spaceId: guildId,
            },
            reply: { to: `channel:${channelId}` },
            message: { rawBody: "Schedule these Discord channel topic changes for later." },
            access: { mentions: { canDetectMention: true, wasMentioned: true } },
          });
          const channelIngress = await host.ingress.resolveStable(
            ingressInput(message, {
              identity: { authentication: "verified" },
              dmPolicy: "disabled",
              groupPolicy: "allowlist",
              allowFrom: [],
              groupAllowFrom: [nativeRequesterId],
              mentionFacts: { canDetectMention: true, wasMentioned: true },
              contextBinding: {
                agentId: "main",
                sessionKey: creatorSessionKey,
                nativeChannelId: channelId,
                messageId: message.messageId,
                inboundEventKind: "user_request",
              },
            }),
          );
          expect(channelIngress.ingress.admission).toBe("dispatch");
          const creatorContext = host.buildContext({ ...message, channelIngress });
          const authority = getCommandOwnerAuthority(creatorContext);
          expect(authority?.isCurrent()).toBe(true);
          expect(authority?.channelPrincipal).toEqual({
            channelId: "discord",
            accountId: creatorAccountId,
            senderId: nativeRequesterId,
          });
          const producerReply = await withEnvAsync(
            { OPENCLAW_SCHEDULED_CREATE_JOB: JSON.stringify(params) },
            () => getReplyFromConfig(creatorContext, { runId: "native-cron-creator" }),
          );
          for (const payload of Array.isArray(producerReply) ? producerReply : [producerReply]) {
            expect(payload?.isError).not.toBe(true);
          }
          const creation = JSON.parse(
            await readFile(path.join(root, "created-job.json"), "utf8"),
          ) as { listed: McpResponse; reply: McpResponse };
          expect(creation.listed.result?.tools).toContainEqual(
            expect.objectContaining({ name: AUTOMATIONS_TOOL_NAME }),
          );
          expectMcpReply(creation.reply);
          const response: unknown = JSON.parse(contentText(creation.reply) ?? "null");
          if (!isRecord(response) || typeof response.id !== "string") {
            throw new Error("Automation creation returned no job id");
          }
          created = { id: response.id };
        } else if (creator === "trusted") {
          created = await gateway.client.request<{ id: string }>("cron.add", params);
        } else {
          created = await createAccountOwnedScheduledJob({
            cfg: runtimeConfig,
            gatewayPort,
            agentId: "main",
            accountId: creatorAccountId,
            sessionKey: creatorSessionKey,
            model: {
              provider: runtime === "openclaw" ? embedded.providerId : "anthropic",
              model: runtime === "openclaw" ? embedded.modelId : modelId,
            },
            job: params,
          });
        }
        scheduledJob.id = created.id;
        mark("job load");
        const storePath = resolveCronJobsStorePathFromConfig(getRuntimeConfig());
        const job = expectDefined(
          (await loadCronStore(storePath)).jobs.find((entry) => entry.id === created.id),
          "persisted scheduled job",
        );
        expect(job).not.toHaveProperty("inferenceBinding");
        if (nativeCreator) {
          expect(job).toMatchObject({
            owner: accountOwner,
            scheduledToolPolicy: accountPolicy,
            toolsAllowProvenance: {
              version: 1,
              channelRequester: {
                version: 1,
                channel: "discord",
                accountId: creatorAccountId,
                senderId: nativeRequesterId,
              },
            },
            createdActor: { id: originalCreatorId },
          });
          expect(job.payload.toolsAllowIsDefault).toBeUndefined();
        } else if (creator === "trusted") {
          expect(job.scheduledToolPolicy).toEqual({ version: 1, mode: "trusted" });
        } else {
          expect(job.owner).toEqual({ agentId: "main", ...accountOwner });
          expect(job.scheduledToolPolicy).toEqual(accountPolicy);
          expect(job.toolsAllowProvenance).toEqual({
            version: 1,
            source: "final-executable-surface",
            callerOrigin: { kind: "local" },
          });
          expect(job.delivery).toMatchObject({
            mode: "none",
            channel: "discord",
            accountId: "other",
          });
        }
        expect(job.payload.toolsAllow).toEqual(["message"]);
        mark("cron.run");
        expect(
          await gateway.client.request("cron.run", { id: job.id, mode: "force" }),
        ).toMatchObject({ ok: true, enqueued: true });
        if (heldPatch) {
          try {
            await waitFor(
              Promise.race([
                heldPatch.entered.promise,
                finished.promise.then((completion) => {
                  throw new Error(`Completed before PATCH: ${JSON.stringify(completion)}`);
                }),
              ]),
            );
            expect(edits).toEqual([{ topic: providerTopic }]);
            await gateway.client.request("cron.update", {
              id: job.id,
              patch: { enabled: false },
            });
            const disabledJob = expectDefined(
              (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
              "persisted disabled scheduled job",
            );
            expect(disabledJob).toMatchObject({
              id: job.id,
              enabled: false,
              scheduledToolPolicy: { version: 1, mode: "trusted" },
              payload: { toolsAllow: ["message"] },
            });
            if (disableBeforeResponse === 200) {
              const requestSignal = expectDefined(
                mcpHandlerSpy?.mock.calls.find(
                  ([request]) =>
                    request.message.method === "tools/call" &&
                    request.hookContext?.workspaceDir === workspaceDir,
                )?.[0].signal,
                "original scheduled MCP request signal",
              );
              await waitFor(
                requestSignal.aborted
                  ? Promise.resolve()
                  : new Promise<void>((resolve) => {
                      requestSignal.addEventListener("abort", () => resolve(), { once: true });
                    }),
                10_000,
              );
            }
          } finally {
            heldPatch.release.resolve();
          }
        }
        mark("cron finished wait");
        const completion = await waitFor(finished.promise);
        mark("result checks");
        if (!disableBeforeResponse) {
          expect(completion, JSON.stringify(completion)).toMatchObject({ status: "ok" });
        }
        let text: string | undefined;
        if (runtime === "claude-cli") {
          const observation: {
            listed: McpResponse;
            reply: McpResponse;
            followupReply?: McpResponse;
          } = mcpHandlerSpy
            ? {
                listed: await readObservedMcpResponse("tools/list"),
                reply: await readObservedMcpResponse("tools/call"),
              }
            : JSON.parse(await readFile(path.join(root, "mcp-result.json"), "utf8"));
          if (disableBeforeResponse) {
            expect(await waitForActiveCronTaskRuns(10_000)).toEqual({ drained: true, active: 0 });
            expect(getSuspensionVisibleCronTaskRunCount({ agentId: "main" })).toBe(0);
          }
          const messageTool = expectDefined(
            observation.listed.result?.tools?.find((tool) => tool.name === "message"),
            "scheduled CLI message tool",
          );
          assertAccountToolSchema?.(messageTool.inputSchema);
          expectMcpReply(observation.reply, disableBeforeResponse === 429);
          text = contentText(observation.reply);
          if (nativeCreator) {
            expect(requests).toContainEqual(discordRequest("GET"));
            expect(requests).toContainEqual({
              method: "GET",
              path: `/api/v10/guilds/${guildId}/members/${nativeRequesterId}`,
              authorizationMatches: true,
            });
            const denied = expectDefined(
              observation.followupReply,
              "second channel-edit MCP result",
            );
            expectMcpReply(denied, true);
            expect(denied.result?.content?.map((item) => item.text).join("\n")).toContain(
              "Sender does not have required permissions",
            );
          }
        } else {
          expect(embeddedModel.observation).toMatchObject({
            requests: 2,
            messageToolAdvertised: true,
          });
          text = embeddedModel.observation.toolOutput;
        }
        if (disableBeforeResponse === 429) {
          expect(text).toMatch(
            /authority is no longer active|disabled by operator|message turn has ended|abort|cancel/i,
          );
        } else {
          assertToolResult(expectDefined(text, "scheduled provider tool result"));
        }
        if (action === "channel-edit") {
          expect(requests.filter((request) => request.method === "PATCH")).toEqual([
            discordRequest("PATCH"),
          ]);
          expect(edits).toEqual([{ topic: expectedTopic }]);
        } else {
          expect(requests).toContainEqual(discordRequest("GET"));
          if (action === "read") {
            expect(requests).toContainEqual(discordRequest("GET", "/messages"));
          }
          expect(edits).toEqual([]);
        }
        expect(providerErrors).toEqual([]);
      },
      close: () =>
        runQaGatewayFixture(
          async () => {},
          () => heldPatch?.release.resolve(),
          () => runQaGatewayFixture(async () => {}, ...cleanup.toReversed()),
          teardown("restore mocks", () => vi.restoreAllMocks()),
          () => vi.unstubAllGlobals(),
          () => vi.unstubAllEnvs(),
        ),
    };
  }

  describe.each(scenarios)("%s/%s/%s, disabled before %s", (...scenario) => {
    let fixture: ReturnType<typeof createScenario>;
    let pending: Promise<unknown>;
    beforeEach(async () => {
      fixture = createScenario(scenario);
      pending = fixture.ready;
      await pending;
    });
    afterEach(async () => {
      // A Vitest timeout does not stop the underlying turn. Join it before releasing shared state.
      await Promise.allSettled([pending]);
      await fixture.close();
    });
    it("runs the scheduled action", { timeout: 120_000 }, async () => {
      pending = fixture.exercise();
      await pending;
    });
  });
});
