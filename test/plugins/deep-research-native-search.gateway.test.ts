import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../src/agents/admitted-run-context.js";
import { setSessionMcpRuntimeScheduler } from "../../src/agents/agent-bundle-mcp-manager-api.js";
import { disposeAllSessionMcpRuntimes } from "../../src/agents/agent-bundle-mcp-tools.js";
import { createCodingToolsGatewayCaller } from "../../src/agents/agent-tools.caller.js";
import { prepareCliRunContext } from "../../src/agents/cli-runner/prepare.js";
import { prepareConversationCapabilityProfile } from "../../src/agents/conversation-capability-profile.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../src/agents/prepared-model-runtime.test-support.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../src/agents/tools/gateway-caller-context.js";
import { createWebFetchTool } from "../../src/agents/tools/web-tools.js";
import { setRuntimeConfigSnapshot } from "../../src/config/config.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { captureGatewayAuthPolicy } from "../../src/gateway/auth-policy.js";
import { closeMcpLoopbackServer } from "../../src/gateway/mcp-http.js";
import { connectPreparedCliTurn } from "../../src/gateway/mcp-http.test-support.js";
import {
  createGatewayMethodRegistry,
  createCoreGatewayMethodDescriptors,
} from "../../src/gateway/methods/registry.js";
import { prepareGatewayOperatorRunAuthority } from "../../src/gateway/operator-run-authority.js";
import { createDirectChatContext } from "../../src/gateway/server-chat.agent-events.test-helpers.js";
import { chatRpc } from "../../src/gateway/server-methods/chat-rpc-fixture.test-support.js";
import { isSyntheticGatewayConnection } from "../../src/gateway/server-methods/gateway-personal-caller.js";
import { sessionMutationHandlers } from "../../src/gateway/server-methods/sessions-mutations.js";
import { toolsInvokeHandlers } from "../../src/gateway/server-methods/tools-invoke.js";
import { createOperatorClient } from "../../src/gateway/server-plugin-in-process-dispatch.test-support.js";
import { loadGatewayPlugins } from "../../src/gateway/server-plugins.js";
import { bindSessionRowProjection } from "../../src/gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../src/gateway/session-row-projection.js";
import * as stateWriter from "../../src/plugin-state/plugin-state-worker-client.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../src/plugins/legacy-sdk-resource-host.js";
import * as pluginLoader from "../../src/plugins/loader.js";
import { clearPluginLoaderCache } from "../../src/plugins/loader.test-fixtures.js";
import * as nativeModule from "../../src/plugins/native-module-require.js";
import {
  disposePluginRegistryInstances,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../src/plugins/runtime/gateway-request-scope.js";
import { preparePluginLoaderAliases } from "../../src/plugins/sdk-alias.js";
import { startPluginServices, type PluginServicesHandle } from "../../src/plugins/services.js";
import { bindPluginToolCallbacks } from "../../src/plugins/tool-factory-runtime.js";
import { applyModelOverrideToSessionEntry } from "../../src/sessions/model-overrides.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../../src/sessions/session-row-changes.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { drainGlobalSingletonLifecycleState } from "../../src/shared/global-singleton.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../src/test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { writeClaudeCliFixturePackage } from "../helpers/claude-cli-native-spawn-proof.js";
import { awaitGateBeforeSettlement, withinTest } from "../helpers/promise.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";

const repository = fileURLToPath(new URL("../../", import.meta.url));
function loadNativeHost(source: string): unknown {
  const loaded = nativeModule.tryNativeRequireModule(source, {
    aliasMap: preparePluginLoaderAliases({
      modulePath: path.join(repository, "extensions/anthropic/index.ts"),
      devSourceRoot: repository,
      pluginSdkResolution: "src",
    }).resolveAlias,
  });
  assert.ok(loaded.ok, "Expected the native source SDK module");
  return loaded.moduleExport;
}
const { registerBundledLinuxProcessOwnerFixture } = loadNativeHost(
  path.join(repository, "src/test-utils/sealed-runtime-process-fixture.ts"),
) as typeof import("../../src/test-utils/sealed-runtime-process-fixture.js");
const { resolveRuntimeProcessEntrypointUrl } = loadNativeHost(
  path.join(repository, "src/infra/runtime-process-url.ts"),
) as typeof import("../../src/infra/runtime-process-url.js");
const processOwnerDirs = createTempDirTracker();
beforeAll(async () => {
  await registerBundledLinuxProcessOwnerFixture(processOwnerDirs.make("research-process-owner-"));
  if (process.platform === "linux") {
    const owner = resolveRuntimeProcessEntrypointUrl("serviceChildGroupAnchor");
    expect(owner.pathname).toMatch(/\.mjs$/);
    await access(owner);
  }
});
afterAll(() => processOwnerDirs.cleanup());

afterEach(() => drainGlobalSingletonLifecycleState());

it.for(["native", "recovered-native", "recovered-denial", "foreground-resume"] as const)(
  "enforces the native research boundary: %s",
  { timeout: 60_000 },
  async (scenario, { signal }) => {
    const profile = scenario === "native" ? "native" : "selected";
    const contextWindow = scenario === "native" ? "1m" : "200k";
    const nativeModel = `claude-sonnet-4-6${contextWindow === "1m" ? "[1m]" : ""}`;
    const recovering = scenario !== "native";
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const prefix = state.path("claude-cli");
      const pathKey =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      await withEnvAsync(
        { [pathKey]: `${prefix}${path.delimiter}${process.env[pathKey] ?? ""}` },
        async () => {
          clearPluginLoaderCache();
          resetPluginRuntimeStateForTest();
          const loadSource = pluginLoader.loadOpenClawPluginsAsync;
          const sourceLoader = vi
            .spyOn(pluginLoader, "loadOpenClawPluginsAsync")
            .mockImplementation((options) =>
              loadSource({
                ...options,
                preferBuiltPluginArtifacts: false,
                pluginSdkResolution: "src",
              }),
            );
          let fetches = 0;
          const nativeSearchGateEntered = createDeferredCore();
          let releaseNativeSearchGate: (() => void) | undefined;
          const http = await reserveTestPortListener({
            offsets: [0],
            createListener: () =>
              createServer((request, response) => {
                if (request.url === "/native-search-gate") {
                  releaseNativeSearchGate = () => {
                    if (!response.destroyed && !response.writableEnded) {
                      response.writeHead(204);
                      response.end();
                    }
                  };
                  nativeSearchGateEntered.resolve();
                  return;
                }
                fetches++;
                response.writeHead(200, { "content-type": "text/plain" });
                response.end("The river restoration was completed in 2025.");
              }),
          });
          const sourceUrl = `http://127.0.0.1:${http.claim.port}/native-foreground-source`;
          const sourceText = "The river restoration was completed in 2025.";
          const searchReceipt = state.path("native-search.json");
          const nativePidFile = state.path("native-search.pid");
          const nativeSearchGateFile = state.path("hold-native-search");
          const analysisModel = "claude-sonnet-4-6";
          await writeClaudeCliFixturePackage({
            prefix,
            kind: "npm-shim",
            moduleType: "module",
            source:
              `#!${process.execPath}\n` +
              String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.1.299 (Claude Code)");
  process.exit(0);
}
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const send = value => console.log(JSON.stringify(value));
const argument = name => process.argv[process.argv.indexOf(name) + 1];
const sid = argument("--session-id") || "native-fixture";
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR &&
  readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), "utf8");
const profile = token === "synthetic-native-fixture-token" ? "selected" : token === "synthetic-other-token" ? "other" : token ? "wrong" : "native";
appendFileSync(${JSON.stringify(state.path("calls.jsonl"))}, JSON.stringify({ model: argument("--model"), tools: argument("--tools"), profile }) + "\n");
const terminal = result => send({ type: "result", subtype: "success", is_error: false,
  result, session_id: sid, duration_ms: 1, duration_api_ms: 1, num_turns: process.argv.includes("--permission-prompt-tool") ? 2 : 1,
  total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
const stream = event => send({ type: "stream_event", session_id: sid, event });
const beginText = (id, text) => {
  stream({ type: "message_start", message: { id, role: "assistant", content: [] } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  stream({ type: "content_block_stop", index: 0 });
};
if (!process.argv.includes("--permission-prompt-tool")) {
  let prompt = "";
  process.stdin.on("data", chunk => prompt += chunk);
  process.stdin.on("end", () => {
    const output = prompt.includes("Plan research for the request below")
      ? { questions: ["River restoration completion date"] }
      : prompt.includes("Extract atomic findings")
        ? { findings: [{ statement: "The river restoration was completed in 2025.", evidence: [{ sourceId: "S1", quote: "The river restoration was completed in 2025." }] }], gaps: [], queries: [] }
        : { verdicts: [{ index: 0, verdict: "supported", reason: "The source states the year." }], unanswered: [] };
    terminal(JSON.stringify(output));
  });
} else {
  writeFileSync(${JSON.stringify(nativePidFile)}, String(process.pid));
  const input = createInterface({ input: process.stdin });
  input.on("line", async line => {
    const message = JSON.parse(line);
    if (message.type === "control_request") {
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    } else if (message.type === "user") {
      send({ type: "system", subtype: "init", session_id: sid, tools: ["WebSearch"] });
      send({ type: "control_request", request_id: "denied-permission", request: {
        subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "denied-1", input: { command: "exit 1" }
      } });
    } else if (message.type === "control_response" && message.response.request_id === "denied-permission") {
      if (message.response.response?.behavior !== "deny") throw new Error("Unexpected native execution permission");
      send({ type: "control_request", request_id: "search-permission", request: {
        subtype: "can_use_tool", tool_name: "WebSearch", tool_use_id: "search-1", input: { query: "River restoration completion date" }
      } });
    } else if (message.type === "control_response" && message.response.request_id === "search-permission") {
      const permission = message.response.response;
      if (permission?.behavior !== "allow") throw new Error("Native search permission refused: " + JSON.stringify(permission));
      writeFileSync(${JSON.stringify(searchReceipt)}, JSON.stringify({ model: argument("--model"), tools: argument("--tools"), maxTurns: argument("--max-turns"), permission: permission.behavior, profile, disable1m: process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT ?? null }));
      if (existsSync(${JSON.stringify(nativeSearchGateFile)})) {
        await fetch(${JSON.stringify(new URL("/native-search-gate", sourceUrl).href)}, { method: "POST" });
      }
      const narration = "Searching the web now.";
      beginText("search-message", narration);
      stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "search-1", name: "WebSearch", input: {} } });
      stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(permission.updatedInput) } });
      stream({ type: "content_block_stop", index: 1 });
      stream({ type: "message_delta", delta: { stop_reason: "tool_use" } });
      stream({ type: "message_stop" });
      send({ type: "assistant", session_id: sid, message: { id: "search-message", role: "assistant", content: [{ type: "text", text: narration }, { type: "tool_use", id: "search-1", name: "WebSearch", input: permission.updatedInput }] } });
      send({ type: "user", session_id: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "search-1", content: [{ type: "text", text: ${JSON.stringify(JSON.stringify([{ url: sourceUrl, title: "River report" }]))} }], is_error: false }] } });
      const answer = ${JSON.stringify(JSON.stringify({ results: [{ url: sourceUrl, title: "River report" }] }))};
      beginText("final-message", answer);
      stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
      stream({ type: "message_stop" });
      send({ type: "assistant", session_id: sid, message: { id: "final-message", role: "assistant", content: [{ type: "text", text: answer }] } });
      terminal(answer);
    }
  });
}
`,
          });
          const sessionKey = "agent:main:dashboard:native-foreground";
          const sessionId = "native-foreground-generation";
          const storePath = state.path("sessions.json");
          const cfg: OpenClawConfig = {
            agents: {
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model: "claude-cli/claude-sonnet-4-6",
              },
              entries: { main: {} },
            },
            auth: { order: { anthropic: ["anthropic:other", "anthropic:fixture"] } },
            session: { store: storePath },
            skills: { load: { watch: false } },
            tools: {
              allow: ["deep_research", "web_search", "web_fetch"],
              codeMode: false,
              toolSearch: false,
              web: {
                search: { enabled: true },
                fetch: {
                  enabled: true,
                  cacheTtlMinutes: 0,
                  ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
                },
              },
            },
            plugins: {
              allow: ["deep-research", "anthropic"],
              entries: {
                "deep-research": {
                  enabled: true,
                },
                anthropic: { enabled: true },
              },
            },
          };
          await state.writeConfig(cfg);
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              "anthropic:other": {
                type: "token",
                provider: "anthropic",
                token: "synthetic-other-token",
              },
              "anthropic:fixture": {
                type: "token",
                provider: "anthropic",
                token: "synthetic-native-fixture-token",
              },
            },
          });
          setRuntimeConfigSnapshot(cfg);
          const client = createOperatorClient({
            profileName: "native-research-owner",
            scopes: ["operator.admin"],
          });
          assert.ok(client.authenticatedUserProfile);
          client.internal = { authenticatedOperator: true, controlUiAdmin: true };
          client.authPolicy = captureGatewayAuthPolicy(cfg, {
            role: "operator",
            authMethod: "token",
          });
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey, storePath },
            {
              sessionId,
              updatedAt: 1,
              ...(profile === "selected" ? { authProfileOverride: "anthropic:fixture" } : {}),
              createdActor: {
                type: "human",
                source: "profile",
                id: client.authenticatedUserProfile.profileId,
              },
            },
          );
          const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
          const context = bindSessionRowProjection(
            createDirectChatContext({ getRuntimeConfig: () => cfg }),
            () => projection,
          );
          context.resolveGatewayContext = () => context;
          const sdkResources = new LegacyPluginSdkResourceHost();
          bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
          const captured = await prepareGatewayOperatorRunAuthority({
            client,
            context,
            sourceAuthority: null,
          });
          assert.ok(captured);
          let prepared = prepareSystemAgentRunAdmission(
            cfg,
            "native-research-run",
            "main",
            "native-research-test",
            undefined,
            captured.authority,
          );
          let admitted = await prepared.admit("embedded");
          bindGatewayContextResolver(admitted, context.resolveGatewayContext);
          const clock = createGatewaySchedulerClock(Date.now());
          const scheduler = createTestGatewayScheduler(clock.clock);
          sdkResources.bindScheduler(scheduler);
          let loaded: Awaited<ReturnType<typeof loadGatewayPlugins>> | undefined;
          let services: PluginServicesHandle | undefined;
          let cli: Awaited<ReturnType<typeof prepareCliRunContext>> | undefined;
          let stopped: ReturnType<PluginServicesHandle["stop"]> | undefined;
          const waitForStop = async () => {
            assert.ok(stopped);
            await stopped;
          };
          let acceptedId: string | undefined;
          let revokeSearch = false;
          const write = stateWriter.registerPluginStateInWorker;
          const writeSpy = vi
            .spyOn(stateWriter, "registerPluginStateInWorker")
            .mockImplementation(async (input) => {
              await write(input);
              if (
                (recovering || revokeSearch) &&
                !stopped &&
                input.pluginId === "deep-research" &&
                input.namespace.startsWith("research-jobs-v1-")
              ) {
                const value: unknown = JSON.parse(input.valueJson);
                if (
                  value &&
                  typeof value === "object" &&
                  "id" in value &&
                  typeof value.id === "string" &&
                  "progress" in value &&
                  value.progress === "Gathering evidence (round 1)"
                ) {
                  assert.ok(services);
                  acceptedId = value.id;
                  if (recovering) {
                    stopped = services.stop({ strict: true });
                  }
                }
              }
            });
          const readCalls = async () =>
            (await readFile(state.path("calls.jsonl"), "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
          const processRuntimeSource = path.join(repository, "src/plugin-sdk/process-runtime.ts");
          const processRuntime = {
            ...(loadNativeHost(
              processRuntimeSource,
            ) as typeof import("../../src/plugin-sdk/process-runtime.js")),
          };
          const processSpawns = vi.spyOn(processRuntime, "createOwnedStdioProcess");
          const nativeLoad = nativeModule.tryNativeRequireModule;
          const processRuntimeLoader = vi
            .spyOn(nativeModule, "tryNativeRequireModule")
            .mockImplementation((source, options) => {
              const native = nativeLoad(source, options);
              return native.ok && source === processRuntimeSource
                ? { ...native, moduleExport: processRuntime }
                : native;
            });
          try {
            loaded = await loadGatewayPlugins({
              cfg,
              autoEnabledReasons: {},
              baseMethods: [],
              pluginIds: ["deep-research", "anthropic"],
              workspaceDir: state.workspaceDir,
              loadIntent: "startup",
              resolveGatewayContext: context.resolveGatewayContext,
            });
            const registry = loaded.pluginRegistry;
            setActivePluginRegistry(registry);
            context.getGatewayMethodRegistry = () =>
              createGatewayMethodRegistry(
                [
                  ...createCoreGatewayMethodDescriptors({
                    ...toolsInvokeHandlers,
                    ...sessionMutationHandlers,
                  }),
                  ...registry.gatewayMethodDescriptors,
                ],
                registry,
              );
            const startServices = () =>
              startPluginServices({
                registry,
                config: cfg,
                scheduler,
                previous: services,
                throwOnStartError: true,
                onHandle: (handle) => {
                  services = handle;
                },
              });
            await startServices();
            await setSessionMcpRuntimeScheduler(scheduler);
            const prepareTurn = (
              toolExecutionAllow?: string[],
              runId = toolExecutionAllow ? "native-capped-run" : "native-research-run",
            ) =>
              withPluginRuntimeGatewayRequestScope({ client, isWebchatConnect: () => false }, () =>
                prepareCliRunContext({
                  config: cfg,
                  admittedRunContext: admitted,
                  ...(toolExecutionAllow ? { toolExecutionAllow } : {}),
                  agentId: "main",
                  sessionKey,
                  sessionId,
                  sessionFile: state.path("caller.jsonl"),
                  sessionTarget: { agentId: "main", sessionKey, sessionId, storePath },
                  workspaceDir: state.workspaceDir,
                  cwd: state.workspaceDir,
                  provider: "claude-cli",
                  modelProvider: "anthropic",
                  requesterModel: { provider: "anthropic", model: "claude-sonnet-4-6" },
                  model: "claude-sonnet-4-6",
                  nativeModelId: "claude-sonnet-4-6",
                  contextWindow,
                  ...(profile === "selected"
                    ? { authProfileId: "anthropic:fixture", authProfileIdSource: "user" as const }
                    : {}),
                  prompt: "When was the river restoration completed?",
                  senderIsOwner: true,
                  messageProvider: "webchat",
                  trigger: "user",
                  skillsSnapshot: { prompt: "", skills: [] },
                  runId,
                  timeoutMs: 60_000,
                  abortSignal: signal,
                }),
              );
            const replaceAdmission = async (runId: string) => {
              await cli?.preparedBackend.cleanup?.();
              cli = undefined;
              prepared.close();
              prepared = prepareSystemAgentRunAdmission(
                cfg,
                runId,
                "main",
                "native-research-test",
                undefined,
                captured.authority,
              );
              admitted = await prepared.admit("embedded");
              bindGatewayContextResolver(admitted, context.resolveGatewayContext);
            };
            const prepareNextNativeTurn = async (runId: string, toolExecutionAllow?: string[]) => {
              await replaceAdmission(runId);
              cli = await prepareTurn(toolExecutionAllow, runId);
              const turn = await connectPreparedCliTurn(cli, signal);
              const nativeCapture = cli.preparedBackend.mcpClientGrantCapture;
              assert.ok(nativeCapture?.captureNativeTools);
              nativeCapture.captureNativeTools(["WebSearch"]);
              return turn;
            };
            const prepareCurrentResearch = async (denySearch = false) => {
              const caller = createAdmittedGatewayToolCallerIdentity({
                admittedRunContext: admitted,
                agentId: "main",
                sessionKey,
              });
              assert.ok(caller);
              const registration = registry.tools.find((item) => item.pluginId === "deep-research");
              assert.ok(registration);
              const created = registration.factory({
                config: cfg,
                agentId: "main",
                sessionKey,
                sessionId,
                assertInvocationCurrent: () => {
                  const target = projection.sharingTarget({ agentId: "main", key: sessionKey });
                  assert.equal(target?.entry.sessionId, sessionId);
                },
              });
              assert.ok(created && !Array.isArray(created));
              const bound = bindPluginToolCallbacks(registration, registry, created);
              const fetch = createWebFetchTool({ config: cfg, agentSessionKey: sessionKey });
              assert.ok(fetch);
              const wrap = createCodingToolsGatewayCaller({
                options: { config: cfg, agentId: "main", sessionKey },
                agentId: "main",
                sessionKey,
                capabilityProfile: await prepareConversationCapabilityProfile({
                  config: cfg,
                  agentId: "main",
                  sessionKey,
                  sessionId,
                  modelProvider: "anthropic",
                  modelId: "claude-haiku-4-5",
                  ...(denySearch
                    ? {
                        runtimeToolAllowlist: ["deep_research", "web_fetch"],
                        inheritRuntimeToolAllowlist: true,
                      }
                    : {}),
                }),
                tools: [bound, fetch],
              });
              const tool = wrap(bound);
              return async (args: Record<string, unknown>): Promise<unknown> => {
                const reply = await withPluginRuntimeGatewayRequestScope(
                  {
                    client,
                    context,
                    resolveGatewayContext: context.resolveGatewayContext,
                    isWebchatConnect: () => false,
                  },
                  () =>
                    withGatewayToolCallerIdentity(caller, () =>
                      tool.execute(String(args.action), args, signal),
                    ),
                );
                return reply.details;
              };
            };
            cli = await prepareTurn();
            const { rpc } = await connectPreparedCliTurn(cli, signal);
            const capture = cli.preparedBackend.mcpClientGrantCapture;
            assert.ok(capture?.captureNativeTools);
            capture.captureNativeTools(["WebSearch"]);
            const inventory = await rpc("tools/list");
            expect(inventory.status).toBe(200);
            const toolNames = inventory.body.result?.tools?.map((tool) => tool.name);
            expect(toolNames).toEqual(expect.arrayContaining(["deep_research", "web_fetch"]));
            expect(toolNames).not.toContain("web_search");
            const hidden = await rpc("tools/call", {
              name: "web_search",
              arguments: { query: "River restoration completion date" },
            });
            expect(hidden.status).toBe(200);
            expect(hidden.body.result?.isError).toBe(true);
            const researchOverRpc =
              (call: typeof rpc) =>
              async (args: Record<string, unknown>): Promise<unknown> => {
                const reply = await call("tools/call", { name: "deep_research", arguments: args });
                expect(reply.status).toBe(200);
                expect(reply.body.result?.isError, JSON.stringify(reply.body)).not.toBe(true);
                return JSON.parse(
                  (reply.body.result?.content ?? []).map((block) => block.text ?? "").join("\n"),
                ) as unknown;
              };
            let research = researchOverRpc(rpc);
            const startArgs = {
              action: "start",
              idempotencyKey: "native-foreground",
              request: {
                question: "When was the river restoration completed?",
                engine: "portable",
                budget: { searches: 1, durationMs: 60_000 },
              },
            };
            let result: unknown;
            if (!recovering) {
              result = await research(startArgs);
            } else {
              const interrupted = await rpc("tools/call", {
                name: "deep_research",
                arguments: startArgs,
              });
              expect(interrupted.body.result?.isError).toBe(true);
              await waitForStop();
              assert.ok(acceptedId);
              expect(await readCalls()).toEqual([
                { model: analysisModel, tools: "", profile: "other" },
              ]);
              expect(fetches).toBe(0);
              await cli?.preparedBackend.cleanup?.();
              cli = undefined;
              prepared.close();
              if (scenario === "recovered-denial") {
                cfg.tools!.byProvider = {
                  "anthropic/claude-sonnet-4-6": { deny: ["web_search"] },
                };
                await state.writeConfig(cfg);
                setRuntimeConfigSnapshot(cfg);
              }
              await patchSessionEntryCore({ agentId: "main", sessionKey, storePath }, (entry) => {
                assert.ok(entry);
                expect(entry.sessionId).toBe(sessionId);
                const lifecycleRevision = entry.lifecycleRevision;
                applyModelOverrideToSessionEntry({
                  entry,
                  selection: { provider: "anthropic", model: "claude-haiku-4-5" },
                  profileOverride: "anthropic:other",
                });
                expect(entry.lifecycleRevision).toBe(lifecycleRevision);
                return entry;
              });
              await projection.prepareMembership();
              await startServices();
              prepared = prepareSystemAgentRunAdmission(
                cfg,
                "native-resume-run",
                "main",
                "native-research-test",
                undefined,
                captured.authority,
              );
              admitted = await prepared.admit("embedded");
              bindGatewayContextResolver(admitted, context.resolveGatewayContext);
              research = await prepareCurrentResearch();
              if (scenario !== "foreground-resume") {
                await clock.advanceBy(6000);
                result = await research({ action: "result", jobId: acceptedId });
                if (scenario === "recovered-denial") {
                  expect((await readCalls()).filter((call) => call.tools === "WebSearch")).toEqual(
                    [],
                  );
                  expect(fetches).toBe(0);
                  expect(result).toMatchObject({
                    state: "partial",
                    result: {
                      sources: [],
                      gaps: expect.arrayContaining([
                        "Search unavailable: River restoration completion date",
                      ]),
                    },
                  });
                  return;
                }
              } else {
                result = await research({ action: "resume", jobId: acceptedId });
              }
              expect((await readCalls()).filter((call) => call.tools === "WebSearch")).toEqual([
                { model: nativeModel, tools: "WebSearch", profile: "selected" },
              ]);
            }
            expect(result, JSON.stringify(result)).toMatchObject({
              state: "completed",
              result: {
                status: "completed",
                report: expect.stringContaining(sourceText),
                sources: [
                  {
                    url: sourceUrl,
                    extraction: "web-fetch-text-v1",
                    retrievedAt: expect.any(String),
                  },
                ],
              },
            });

            const nativePid = Number(await readFile(nativePidFile, "utf8"));
            assert.ok(Number.isSafeInteger(nativePid) && nativePid > 0);
            assert.throws(() => process.kill(nativePid, 0), { code: "ESRCH" });
            expect(JSON.parse(await readFile(searchReceipt, "utf8"))).toEqual({
              model: nativeModel,
              tools: "WebSearch",
              maxTurns: "8",
              profile,
              permission: "allow",
              disable1m: contextWindow === "200k" ? "1" : null,
            });
            assert.ok(result && typeof result === "object" && "jobId" in result);
            const retained = await research({ action: "result", jobId: result.jobId });
            expect(retained).toMatchObject({
              result: { sources: [{ url: sourceUrl, text: expect.stringContaining(sourceText) }] },
            });
            expect(fetches).toBe(1);
            expect(await readCalls()).toEqual([
              { model: analysisModel, tools: "", profile: "other" },
              { model: nativeModel, tools: "WebSearch", profile },
              { model: analysisModel, tools: "", profile: "other" },
              { model: analysisModel, tools: "", profile: "other" },
            ]);
            if (scenario === "foreground-resume") {
              const successfulJobId = result.jobId;
              const beforeDeniedStart = await readCalls();
              stopped = undefined;
              acceptedId = undefined;
              const starting = await prepareNextNativeTurn("native-denied-start-run");
              const interrupted = await starting.rpc("tools/call", {
                name: "deep_research",
                arguments: { ...startArgs, idempotencyKey: "native-denied-current" },
              });
              expect(interrupted.body.result?.isError).toBe(true);
              await waitForStop();
              assert.ok(acceptedId);
              const deniedJobId = acceptedId;
              expect(deniedJobId).not.toBe(successfulJobId);
              expect((await readCalls()).slice(beforeDeniedStart.length)).toEqual([
                { model: analysisModel, tools: "", profile: "other" },
              ]);
              expect(fetches).toBe(1);
              await replaceAdmission("native-denied-resume-run");
              await startServices();
              expect(isSyntheticGatewayConnection(client)).toBe(false);
              research = await prepareCurrentResearch(true);
              const beforeDeniedResume = await readCalls();
              const denied = await research({ action: "resume", jobId: deniedJobId });
              const deniedResumeCalls = (await readCalls()).slice(beforeDeniedResume.length);
              expect(deniedResumeCalls).toEqual([]);
              expect(fetches).toBe(1);
              expect(denied).toMatchObject({
                jobId: deniedJobId,
                state: "partial",
                result: {
                  sources: [],
                  gaps: expect.arrayContaining([
                    "Search unavailable: River restoration completion date",
                  ]),
                },
              });
              await expect(
                research({ action: "cancel", jobId: deniedJobId }),
              ).resolves.toMatchObject({ jobId: deniedJobId, state: "partial" });
              expect((await readCalls()).slice(beforeDeniedResume.length)).toEqual([]);
              expect(fetches).toBe(1);
            }
            if (scenario === "native") {
              const beforeCappedCalls = await readCalls();
              const capped = await prepareNextNativeTurn("native-capped-run", [
                "deep_research",
                "web_fetch",
                "web_search",
              ]);
              const cappedReply = await capped.rpc("tools/call", {
                name: "deep_research",
                arguments: { ...startArgs, idempotencyKey: "native-capped" },
              });
              const cappedCalls = (await readCalls()).slice(beforeCappedCalls.length);
              expect(cappedCalls).toEqual([]);
              expect(cappedReply.status).toBe(200);
              expect(cappedReply.body.result?.isError, JSON.stringify(cappedReply.body)).toBe(true);
              expect(JSON.stringify(cappedReply.body)).toContain(
                "web_search is not allowed by this conversation's tool policy",
              );
              expect(fetches).toBe(1);
              const revoking = await prepareNextNativeTurn("native-revocation-run");
              research = researchOverRpc(revoking.rpc);
              revokeSearch = true;
              await writeFile(nativeSearchGateFile, "hold");
              const beforeRevocation = await readCalls();
              const beforeRevocationSpawns = processSpawns.mock.results.length;
              const pending = revoking.rpc("tools/call", {
                name: "deep_research",
                arguments: { ...startArgs, idempotencyKey: "native-session-revocation" },
              });
              try {
                await awaitGateBeforeSettlement(
                  nativeSearchGateEntered.promise,
                  pending,
                  "Native discovery settled before its admitted permission gate",
                );
                assert.ok(acceptedId);
                const revocationJobId = acceptedId;
                const revokedPid = Number(await readFile(nativePidFile, "utf8"));
                assert.ok(Number.isSafeInteger(revokedPid) && revokedPid > 0);
                const spawned = await Promise.all(
                  processSpawns.mock.results.slice(beforeRevocationSpawns).map((record) => {
                    assert.ok(record.type === "return");
                    return record.value;
                  }),
                );
                const revokedChild = spawned.find((child) => child.pid === revokedPid);
                assert.ok(revokedChild, "Expected the native discovery's owned stdio child");
                assert.ok(revokedChild.waitForExtinction);
                const before = projection.sharingTarget({ agentId: "main", key: sessionKey });
                assert.ok(before);
                const lifecycleRevision = before.entry.lifecycleRevision;
                const committed = createDeferredCore();
                const unsubscribe = sessionChanges.subscribe((change) => {
                  if (
                    "sessionKey" in change &&
                    change.sessionKey === sessionKey &&
                    sessionChangeScopeAffectsStoredRows(change)
                  ) {
                    committed.resolve();
                  }
                });
                try {
                  const patch = chatRpc(context, client, "sessions.patch", {
                    key: sessionKey,
                    expectedSessionId: sessionId,
                    toolOverrides: { webSearch: false },
                  });
                  await awaitGateBeforeSettlement(
                    committed.promise,
                    patch,
                    "sessions.patch returned without a committed session notification",
                  );
                  const patched = await patch;
                  expect(patched[0], JSON.stringify(patched)).toBe(true);
                  await projection.prepareMembership();
                  const changed = projection.sharingTarget({ agentId: "main", key: sessionKey });
                  expect(changed?.entry.sessionId).toBe(sessionId);
                  expect(changed?.entry.lifecycleRevision).toBe(lifecycleRevision);
                  expect(changed?.entry.toolOverrides?.webSearch).toBe(false);
                } finally {
                  unsubscribe();
                }
                await withinTest(revokedChild.waitForExtinction(), signal);
                assert.throws(() => process.kill(revokedPid, 0), { code: "ESRCH" });
                const revoked = await pending;
                expect(revoked.body.result?.isError, JSON.stringify(revoked.body)).toBe(true);
                const revokedCalls = (await readCalls()).slice(beforeRevocation.length);
                expect(revokedCalls).toEqual([
                  { model: analysisModel, tools: "", profile: "other" },
                  { model: nativeModel, tools: "WebSearch", profile: "native" },
                ]);
                expect(fetches).toBe(1);
                await expect(
                  research({ action: "result", jobId: revocationJobId }),
                ).resolves.toMatchObject({ jobId: revocationJobId, state: "paused" });
                await expect(
                  research({ action: "cancel", jobId: revocationJobId }),
                ).resolves.toMatchObject({ jobId: revocationJobId, state: "cancelled" });
                expect((await readCalls()).slice(beforeRevocation.length)).toEqual(revokedCalls);
                expect(fetches).toBe(1);
                const disabledStart = await revoking.rpc("tools/call", {
                  name: "deep_research",
                  arguments: { ...startArgs, idempotencyKey: "native-disabled-start" },
                });
                expect(disabledStart.body.result?.isError, JSON.stringify(disabledStart.body)).toBe(
                  true,
                );
                expect(JSON.stringify(disabledStart.body)).toContain(
                  "Native web search is disabled",
                );
                expect((await readCalls()).slice(beforeRevocation.length)).toEqual(revokedCalls);
                expect(fetches).toBe(1);
              } finally {
                releaseNativeSearchGate?.();
                await Promise.allSettled([pending]);
              }
            }
          } finally {
            releaseNativeSearchGate?.();
            await cli?.preparedBackend.cleanup?.();
            await disposeAllSessionMcpRuntimes();
            await closeMcpLoopbackServer();
            await services?.stop();
            await scheduler.stop();
            await sdkResources.close();
            loaded?.retireGatewayRuntimeBindings();
            prepared.close();
            captured.release();
            projection.dispose();
            if (loaded) {
              await disposePluginRegistryInstances(loaded.pluginRegistry);
            }
            await resetPreparedModelRuntimeSnapshotsForTest();
            await http.releaseListener();
            await http.claim.release();
            processRuntimeLoader.mockRestore();
            processSpawns.mockRestore();
            writeSpy.mockRestore();
            sourceLoader.mockRestore();
            resetPluginRuntimeStateForTest();
            clearPluginLoaderCache();
          }
        },
      );
    });
  },
);
