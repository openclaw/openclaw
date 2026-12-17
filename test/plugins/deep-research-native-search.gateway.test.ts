import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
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
import { tryNativeRequireModule } from "../../src/plugins/native-module-require.js";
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
import { drainGlobalSingletonLifecycleState } from "../../src/shared/global-singleton.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../src/test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { writeClaudeCliFixturePackage } from "../helpers/claude-cli-native-spawn-proof.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";

const repository = fileURLToPath(new URL("../../", import.meta.url));
function loadNativeHost(source: string): unknown {
  const loaded = tryNativeRequireModule(source, {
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

it.for(["native", "recovered-denial", "foreground-resume"] as const)(
  "enforces the native research boundary: %s",
  { timeout: 60_000 },
  async (scenario, { signal }) => {
    const profile = scenario === "native" ? "native" : "selected";
    const recovering = scenario === "recovered-denial" || scenario === "foreground-resume";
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
          const http = await reserveTestPortListener({
            offsets: [0],
            createListener: () =>
              createServer((_request, response) => {
                fetches++;
                response.writeHead(200, { "content-type": "text/plain" });
                response.end("The river restoration was completed in 2025.");
              }),
          });
          const sourceUrl = `http://127.0.0.1:${http.claim.port}/native-foreground-source`;
          const sourceText = "The river restoration was completed in 2025.";
          const searchReceipt = state.path("native-search.json");
          const nativePidFile = state.path("native-search.pid");
          const analysisModel = "claude-sonnet-4-6";
          await writeClaudeCliFixturePackage({
            prefix,
            kind: "npm-shim",
            moduleType: "module",
            source:
              `#!${process.execPath}\n` +
              String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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
  result, session_id: sid, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
  total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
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
  input.on("line", line => {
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
      writeFileSync(${JSON.stringify(searchReceipt)}, JSON.stringify({ model: argument("--model"), tools: argument("--tools"), maxTurns: argument("--max-turns"), permission: permission.behavior, profile }));
      send({ type: "assistant", session_id: sid, message: { id: "search-message", role: "assistant", content: [{ type: "tool_use", id: "search-1", name: "WebSearch", input: permission.updatedInput }] } });
      send({ type: "user", session_id: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "search-1", content: [{ type: "text", text: ${JSON.stringify(JSON.stringify([{ url: sourceUrl, title: "River report" }]))} }], is_error: false }] } });
      terminal(${JSON.stringify(JSON.stringify({ results: [{ url: sourceUrl, title: "River report" }] }))});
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
          let acceptedId: string | undefined;
          const write = stateWriter.registerPluginStateInWorker;
          const writeSpy = vi
            .spyOn(stateWriter, "registerPluginStateInWorker")
            .mockImplementation(async (input) => {
              await write(input);
              if (
                recovering &&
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
                  stopped = services.stop({ strict: true });
                }
              }
            });
          const readCalls = async () =>
            (await readFile(state.path("calls.jsonl"), "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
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
                  ...createCoreGatewayMethodDescriptors(toolsInvokeHandlers),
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
            const prepareTurn = (toolExecutionAllow?: string[]) =>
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
                  ...(profile === "selected"
                    ? { authProfileId: "anthropic:fixture", authProfileIdSource: "user" as const }
                    : {}),
                  prompt: "When was the river restoration completed?",
                  senderIsOwner: true,
                  messageProvider: "webchat",
                  trigger: "user",
                  skillsSnapshot: { prompt: "", skills: [] },
                  runId: toolExecutionAllow ? "native-capped-run" : "native-research-run",
                  timeoutMs: 60_000,
                  abortSignal: signal,
                }),
              );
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
            let research = async (args: Record<string, unknown>): Promise<unknown> => {
              const reply = await rpc("tools/call", { name: "deep_research", arguments: args });
              expect(reply.status).toBe(200);
              expect(reply.body.result?.isError, JSON.stringify(reply.body)).not.toBe(true);
              return JSON.parse(
                (reply.body.result?.content ?? []).map((block) => block.text ?? "").join("\n"),
              ) as unknown;
            };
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
              assert.ok(stopped);
              await stopped;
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
                }),
                tools: [bound, fetch],
              });
              const tool = wrap(bound);
              research = async (args) => {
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
              if (scenario === "recovered-denial") {
                await clock.advanceBy(6000);
                const retained = await research({ action: "result", jobId: acceptedId });
                expect((await readCalls()).filter((call) => call.tools === "WebSearch")).toEqual(
                  [],
                );
                expect(fetches).toBe(0);
                expect(retained).toMatchObject({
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
              result = await research({ action: "resume", jobId: acceptedId });
              expect((await readCalls()).filter((call) => call.tools === "WebSearch")).toEqual([
                { model: "claude-sonnet-4-6", tools: "WebSearch", profile: "selected" },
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
              model: "claude-sonnet-4-6",
              tools: "WebSearch",
              maxTurns: "8",
              profile,
              permission: "allow",
            });
            assert.ok(result && typeof result === "object" && "jobId" in result);
            const retained = await research({ action: "result", jobId: result.jobId });
            expect(retained).toMatchObject({
              result: { sources: [{ url: sourceUrl, text: expect.stringContaining(sourceText) }] },
            });
            expect(fetches).toBe(1);
            expect(await readCalls()).toEqual([
              { model: analysisModel, tools: "", profile: "other" },
              { model: "claude-sonnet-4-6", tools: "WebSearch", profile },
              { model: analysisModel, tools: "", profile: "other" },
              { model: analysisModel, tools: "", profile: "other" },
            ]);
            if (scenario === "native") {
              const beforeCappedCalls = await readCalls();
              await cli?.preparedBackend.cleanup?.();
              cli = undefined;
              prepared.close();
              prepared = prepareSystemAgentRunAdmission(
                cfg,
                "native-capped-run",
                "main",
                "native-research-test",
                undefined,
                captured.authority,
              );
              admitted = await prepared.admit("embedded");
              bindGatewayContextResolver(admitted, context.resolveGatewayContext);
              cli = await prepareTurn(["deep_research", "web_fetch"]);
              const capped = await connectPreparedCliTurn(cli, signal);
              const cappedCapture = cli.preparedBackend.mcpClientGrantCapture;
              assert.ok(cappedCapture?.captureNativeTools);
              cappedCapture.captureNativeTools(["WebSearch"]);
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
            }
          } finally {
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
