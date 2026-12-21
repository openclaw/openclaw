import fs from "node:fs";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { describe, expect, it, vi } from "vitest";
import {
  type AdmittedRunOperatorAuthority,
  prepareAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import {
  cacheRunnerConfig,
  providerResponse,
} from "../agents/embedded-agent-runner.wire.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import * as sandboxContext from "../agents/sandbox/context.js";
import { writeTempPlugin } from "../agents/test-helpers/temp-plugin-extension-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { WEBCHAT_PROMPT_REACTIONS_CAPABILITY } from "../config/sessions/client-capabilities.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerInternalHook, unregisterInternalHook } from "../hooks/internal-hooks.js";
import { onAgentEvent } from "../infra/agent-events.js";
import { clearAgentRunContext } from "../infra/agent-run-registry.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import * as bundleLsp from "../plugins/bundle-lsp.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getActiveSkillEnvOverlay } from "../skills/runtime/env-overrides.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { warmShownNewChat } from "./chat-open-warmup.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { admitChatSend } from "./server-methods/chat-send-admission.js";
import { prepareChatAdmission } from "./server-methods/chat-send-admission.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { buildDashboardSessionKey } from "./session-create-key.js";

type WireRequest = {
  tools?: unknown[];
  messages: Array<{ role: string; content: unknown }>;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: string;
};
type Page = Parameters<typeof warmShownNewChat>[0]["page"];
type Setup = {
  hooks?: string[];
  bootstrapListener?: true;
  noWorkspace?: true;
  lspServer?: true;
  ownStream?: true;
  holdFirstRequest?: Promise<void>;
  configure?: (config: OpenClawConfig) => void;
};
type Chat = {
  state: OpenClawTestState;
  config: OpenClawConfig;
  context: GatewayRequestContext;
  requests: WireRequest[];
  /** Per request: whether the transport was told to run the warm-up's destination checks. */
  checked: boolean[];
  /** Per request: the signal that ends it. */
  signals: Array<AbortSignal | null | undefined>;
};

const MODEL = "warmup-wire-model";
const PLUGIN_ID = "warmup-proof";
const OWNER_SCOPES = ["operator.admin"];
const HOOK_CALLS = Symbol.for("openclaw.test.warmupHookCalls");
// Hooks the warm-up does not refuse, so it must never call them.
const SPIED_HOOKS = [
  "agent_turn_prepare",
  "before_prompt_build",
  "before_agent_run",
  "before_agent_finalize",
  "agent_end",
  "llm_input",
  "llm_output",
  "session_start",
  "session_end",
  "before_tool_call",
  "after_tool_call",
  "run_stopped",
];
const hookCalls = () => resolveGlobalSingleton(HOOK_CALLS, () => [] as string[]);
const PROVIDER_CALLS = "openclaw.test.warmupProviderCalls";
/** What the provider plugin's stream wrapper saw per request, or "own stream". */
const providerCalls = () =>
  resolveGlobalSingleton(
    Symbol.for(PROVIDER_CALLS),
    () => [] as Array<"own stream" | { warmup: boolean; skillEnv?: string }>,
  );
const SKILL_ENV = "openclaw.test.warmupSkillEnv";
/** Skill variables are an overlay, not process.env: the plugin file reads its one through this. */
const skillEnvReader = () =>
  resolveGlobalSingleton(
    Symbol.for(SKILL_ENV),
    () => () => getActiveSkillEnvOverlay().WARMUP_TEST_SKILL,
  );

async function withChat<T>(label: string, setup: Setup, body: (chat: Chat) => Promise<T>) {
  return await withOpenClawTestState({ label }, async (state) => {
    await bindSessionMcpRuntimeTestScheduler();
    const handlers = [...SPIED_HOOKS, ...(setup.hooks ?? [])]
      .map(
        (name) =>
          `api.on(${JSON.stringify(name)},()=>{globalThis[Symbol.for("openclaw.test.warmupHookCalls")]?.push(${JSON.stringify(name)});});`,
      )
      .join("");
    providerCalls().length = 0;
    skillEnvReader();
    const calls = `globalThis[Symbol.for(${JSON.stringify(PROVIDER_CALLS)})]`;
    const ownStream = setup.ownStream
      ? `createStreamFn:()=>()=>{${calls}.push("own stream");throw new Error("own stream");},`
      : "";
    const provider = `api.registerProvider({id:"local",label:"Local",auth:[],${ownStream}wrapStreamFn:(ctx)=>(model,context,options)=>{${calls}.push({warmup:options?.localPrefixWarmup===true,skillEnv:globalThis[Symbol.for(${JSON.stringify(SKILL_ENV)})]()});return ctx.streamFn(model,context,options);}});`;
    const plugin = writeTempPlugin({
      dir: state.path("plugins"),
      id: PLUGIN_ID,
      filename: "index.cjs",
      manifest: { activation: { onStartup: true }, providers: ["local"] },
      // As memory-core does: a hook no user turn reaches must not stop the warm-up.
      body: `module.exports={id:${JSON.stringify(PLUGIN_ID)},register(api){${handlers}${provider}api.on("before_agent_reply",()=>{},{eligibleTriggers:["cron"]});}};`,
    });
    const skill = path.join(state.workspaceDir, "skills", "warmup-proof");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "SKILL.md"),
      "---\nname: warmup-proof\ndescription: Warm-up proof\n---\nProof.\n",
    );
    const config = cacheRunnerConfig({
      api: "openai-completions",
      provider: "local",
      model: MODEL,
      apiKey: "synthetic-warmup",
      input: ["text"],
      pluginId: PLUGIN_ID,
      pluginDir: path.dirname(plugin),
      workspaceDir: setup.noWorkspace ? state.path("missing-workspace") : state.workspaceDir,
      tools: [
        "read",
        "write",
        "exec",
        "message",
        "sessions",
        "session_status",
        "session_project",
        "web_search",
        "github_publish",
      ],
      modelSettings: {},
    });
    config.models!.providers!.local!.baseUrl = "http://127.0.0.1:19992/v1";
    config.models!.providers!.local!.models[0]!.reasoning = true;
    config.plugins!.entries![PLUGIN_ID]!.hooks = {
      allowConversationAccess: true,
      allowPromptModification: true,
    };
    config.skills!.entries = { "warmup-proof": { env: { WARMUP_TEST_SKILL: "amber" } } };
    setup.configure?.(config);
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: state.workspaceDir,
      throwOnLoadError: true,
    });
    const requests: WireRequest[] = [];
    const checked: boolean[] = [];
    const signals: Chat["signals"] = [];
    const host = getAiTransportHost();
    configureAiTransportHost({
      ...host,
      buildModelFetch: (_model, _timeoutMs, options) => async (input, init) => {
        checked.push(options?.localPrefixWarmup === true);
        signals.push(init?.signal);
        requests.push(await new Request(input, init).json());
        if (requests.length === 1) {
          await setup.holdFirstRequest;
        }
        const id = `resp${requests.length}`;
        return providerResponse({
          api: "openai-completions",
          model: MODEL,
          id,
          messageId: id,
          text: "Hello there.",
          calls: [],
        }).response;
      },
    });
    const bootstrap = () => {};
    if (setup.bootstrapListener) {
      registerInternalHook("agent:bootstrap", bootstrap);
    }
    const lsp = setup.lspServer
      ? vi.spyOn(bundleLsp, "loadEnabledBundleLspConfig").mockReturnValue({
          config: { lspServers: { probe: { command: "probe-lsp" } } },
          diagnostics: [],
        })
      : undefined;
    const context = { getRuntimeConfig: () => config } as unknown as GatewayRequestContext;
    try {
      return await body({ state, config, context, requests, checked, signals });
    } finally {
      lsp?.mockRestore();
      unregisterInternalHook("agent:bootstrap", bootstrap);
      configureAiTransportHost(host);
      await clearActivePluginRegistry();
    }
  });
}

type Caller = { scopes?: string[]; operator?: AdmittedRunOperatorAuthority };
async function warm(chat: Chat, page: Page = {}, { scopes = OWNER_SCOPES, operator }: Caller = {}) {
  await warmShownNewChat({
    context: chat.context,
    agentId: "main",
    provider: "local",
    model: MODEL,
    client: { connect: { scopes, caps: [] } } as unknown as GatewayClient,
    operator,
    page,
  });
}
const callerWith = (source: Partial<AdmittedRunOperatorAuthority>): Caller => ({
  operator: createTestOperatorAuthority({
    profileId: "page-person",
    scopes: OWNER_SCOPES,
    ...source,
  }),
});
// Hooks a first message reaches after the point where a warm-up ends.
const LATE_HOOKS = ["agent_turn_prepare", "before_prompt_build", "before_agent_run", "llm_input"];

/** A first message on a committed dashboard row, run as chat.send runs it; its first request. */
async function realTurn(chat: Chat, page: Page = {}, sessionId = "chat-1") {
  const runId = `run-${sessionId}`;
  const sessionKey = buildDashboardSessionKey("main", { incognito: page.incognito });
  const target = {
    sessionId,
    sessionKey,
    agentId: "main",
    storePath: path.join(chat.state.agentDir(), "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, {
    sessionId,
    updatedAt: 1,
    chatType: "direct",
    delivery: { kind: "internal" },
    clientCapabilities: [WEBCHAT_PROMPT_REACTIONS_CAPABILITY],
    ...(page.permissionMode ? { permissionMode: page.permissionMode } : {}),
  });
  const admission = prepareAgentRunAdmission({
    cfg: chat.config,
    operationalRunInstance: createOperationalRunInstanceRef(runId),
    executionGrant: { permissionMode: page.permissionMode },
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "test:first-message", state: "present" },
    },
    onAdmitted: (admitted) => bindGatewayContextResolver(admitted, () => chat.context),
  });
  const before = chat.requests.length;
  try {
    await runEmbeddedAgent({
      runId,
      sessionId,
      sessionKey,
      sessionTarget: target,
      preparedRunAdmission: admission,
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        target: { ...target, sessionEntry: undefined },
        input: { text: "What is in this folder?", idempotencyKey: `${runId}:user` },
      }),
      prompt: "What is in this folder?",
      config: chat.config,
      agentId: "main",
      agentDir: chat.state.agentDir(),
      workspaceDir: chat.state.workspaceDir,
      provider: "local",
      model: MODEL,
      agentHarnessRuntimeOverride: "openclaw",
      timeoutMs: 90_000,
      trigger: "user",
      messageProvider: "webchat",
      chatType: "direct",
      clientCaps: [],
      senderIsOwner: true,
      sessionPromptDelivery: { kind: "internal" },
      toolResultFormat: "markdown",
      thinkLevel: page.thinkLevel,
      toolOverrides: page.toolOverrides,
    });
  } finally {
    admission.close();
  }
  return chat.requests[before]!;
}

function listTree(root: string): string[] {
  return listDirectoryTreeStrictSync(root, {
    skipDirectory: (entry) => entry.relativePath === path.join("home", ".openclaw", "tmp"),
  })
    .filter(({ dirent }) => dirent.isFile())
    .map(({ relativePath }) => {
      const stat = fs.statSync(path.join(root, relativePath));
      return `${relativePath}:${stat.size}:${stat.mtimeMs}`;
    })
    .toSorted();
}

describe("warmShownNewChat", () => {
  it.each<[string, Page]>([
    ["default", {}],
    ["a read-only permission mode", { permissionMode: "read-only" }],
    ["an incognito chat", { incognito: true }],
    ["web search turned off", { toolOverrides: { webSearch: false } }],
    ["a low think level", { thinkLevel: "low" }],
  ])(
    "sends the tools and system prompt of the first message for %s, with a one-token cap",
    { timeout: 180_000 },
    async (label, page) => {
      await withChat(`warmup-shape-${label}`, {}, async (chat) => {
        await warm(chat, page);
        expect(chat.requests).toHaveLength(1);
        expect(chat.checked).toEqual([true]);
        // The provider's wrapper is told it is a warm-up, and no skill variable is set for it.
        expect(providerCalls()).toEqual([{ warmup: true }]);
        const [warmup] = chat.requests;
        expect(warmup!.messages.map(({ role }) => role)).toEqual(["system", "user"]);
        expect(warmup!.messages[1]!.content).toMatch(/^\[[^\]]+\] \.\n/);
        expect(warmup!.max_completion_tokens ?? warmup!.max_tokens).toBe(1);
        const real = await realTurn(chat, page);
        expect(providerCalls()[1]).toEqual({ warmup: false, skillEnv: "amber" });
        expect(getActiveSkillEnvOverlay().WARMUP_TEST_SKILL).toBeUndefined();
        expect(warmup!.tools).toEqual(real.tools);
        expect(warmup!.reasoning_effort).toBe(real.reasoning_effort);
        expect(real.reasoning_effort).toBe(page.thinkLevel ?? real.reasoning_effort);
        expect(warmup!.messages[0]).toEqual(real.messages[0]);
      });
    },
  );

  it("stores, emits and calls nothing", { timeout: 180_000 }, async () => {
    await withChat("warmup-no-effects", {}, async (chat) => {
      // A real message on another chat opens every store first, as on any used Gateway.
      hookCalls().length = 0;
      await realTurn(chat, {}, "opener");
      const promptStates = resolveGlobalSingleton(
        Symbol.for("openclaw.embeddedSessionPromptStates"),
        () => new Map<string, unknown>(),
      );
      const statesBefore = [...promptStates.keys()];
      const treeBefore = listTree(chat.state.root);
      const events: string[] = [];
      const stop = onAgentEvent((event) => events.push(event.stream));
      const stopDiagnostics = onInternalDiagnosticEvent((event) => {
        if ("runId" in event && event.runId?.startsWith("prompt-warmup:")) {
          events.push(event.type);
        }
      });
      // The real turn reached the hooks a warm-up must not call.
      expect(hookCalls()).toEqual(expect.arrayContaining(LATE_HOOKS));
      hookCalls().length = 0;
      try {
        await warm(chat);
        await waitForDiagnosticEventsDrained();
      } finally {
        stop();
        stopDiagnostics();
      }
      expect(chat.requests).toHaveLength(2);
      expect(events).toEqual([]);
      expect(hookCalls()).toEqual([]);
      expect([...promptStates.keys()]).toEqual(statesBefore);
      expect(listTree(chat.state.root)).toEqual(treeBefore);
    });
  });

  const mcpOff = (config: OpenClawConfig) =>
    (config.mcp = { servers: { probe: { url: "https://example.test/mcp", enabled: false } } });
  it.each<[string, Setup, Caller?, Page?]>([
    ["no chat.send scope", {}, { scopes: ["operator.read"] }],
    ["an inherited authority that cannot send", {}, callerWith({ scopes: ["operator.read"] })],
    [
      "a role that requires a sandbox",
      {},
      callerWith({ rolePolicy: { sessionAccessCap: "none", sandboxRequired: true, agents: "*" } }),
    ],
    [
      "a caller whose access ended",
      {},
      callerWith({
        retain: () => {
          throw new Error("operator invocation ended");
        },
      }),
    ],
    [
      "an MCP server its page turns on",
      { configure: mcpOff },
      {},
      { toolOverrides: { mcpServers: { probe: true } } },
    ],
    ["a user-turn before_agent_reply hook", { hooks: ["before_agent_reply"] }],
    ["an agent:bootstrap listener", { bootstrapListener: true }],
    ["a missing workspace", { noWorkspace: true }],
    [
      "a sandboxed chat",
      { configure: (config) => (config.agents!.defaults!.sandbox = { mode: "all" }) },
    ],
    [
      "an MCP server",
      {
        configure: (config) =>
          (config.mcp = { servers: { probe: { url: "https://example.test/mcp" } } }),
      },
    ],
    ["an LSP server", { lspServer: true }],
    ["a provider that sends through its own stream function", { ownStream: true }],
    [
      "a model on another API than Chat Completions",
      {
        configure: (config) => {
          const provider = config.models!.providers!.local!;
          provider.api = "openai-responses";
          provider.models.forEach((model) => (model.api = "openai-responses"));
        },
      },
    ],
  ])("sends nothing with %s", { timeout: 180_000 }, async (label, setup, caller, page) => {
    await withChat(`warmup-refused-${label}`, setup, async (chat) => {
      const sandbox = vi.spyOn(sandboxContext, "resolveSandboxContext");
      const logFile = chat.state.path("warmup.log");
      setLoggerOverride({ level: "debug", consoleLevel: "silent", file: logFile });
      try {
        await warm(chat, page, caller);
        await flushLogger();
      } finally {
        setLoggerOverride(null);
      }
      expect(chat.requests).toEqual([]);
      expect(providerCalls()).not.toContain("own stream");
      expect(sandbox).not.toHaveBeenCalled();
      sandbox.mockRestore();
      // A refused warm-up is never logged as sent.
      const logged = await fs.promises.readFile(logFile, "utf8").catch(() => "");
      expect(logged).not.toContain("Prompt warm-up sent");
    });
  });

  it("leaves the lane a first message runs in free", { timeout: 180_000 }, async () => {
    let answer = () => {};
    const holdFirstRequest = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await withChat("warmup-lane", { holdFirstRequest }, async (chat) => {
      const warming = warm(chat);
      await vi.waitFor(() => expect(chat.requests).toHaveLength(1), { timeout: 60_000 });
      const waited = AbortSignal.timeout(60_000);
      waited.addEventListener("abort", answer);
      await realTurn(chat);
      expect(waited.aborted).toBe(false);
      answer();
      await warming;
    });
  });

  it(
    "is stopped by a message accepted for its provider, before that message's request is built",
    { timeout: 180_000 },
    async () => {
      let answer = () => {};
      const holdFirstRequest = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const configure = (config: OpenClawConfig) => {
        config.agents!.defaults!.model = { primary: `local/${MODEL}` };
        // A chat keeps its model only while the model allowlist still offers it.
        config.agents!.defaults!.models!["openai/gpt-5.6-luna"] = {};
      };
      await withChat("warmup-accepted", { holdFirstRequest, configure }, async (chat) => {
        const warming = warm(chat);
        await vi.waitFor(() => expect(chat.requests).toHaveLength(1), { timeout: 60_000 });
        const context = createDirectChatContext({ getRuntimeConfig: () => chat.config });
        /** Accepts a message as chat.send does; the provider its chat's model is on. */
        const accept = async (runId: string, entry: Partial<SessionEntry> = {}) => {
          const sessionKey = `agent:main:dashboard:${runId}`;
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey },
            { sessionId: runId, updatedAt: 1, ...entry },
          );
          const admission = await prepareChatAdmission({
            context,
            client: null,
            params: { sessionKey, message: "Hello", idempotencyKey: runId },
          });
          const admitted = await admitChatSend({ ...admission, respond: vi.fn() });
          if (admitted.ok) {
            admitted.value.cleanupAdmittedRun();
          }
          clearAgentRunContext(runId);
          return {
            accepted: admitted.ok,
            provider: admission.session.resolvedSessionModel?.provider,
          };
        };
        try {
          const cloud = { providerOverride: "openai", modelOverride: "gpt-5.6-luna" };
          expect(await accept("cloud-chat", { ...cloud, modelOverrideSource: "user" })).toEqual({
            accepted: true,
            provider: "openai",
          });
          expect(chat.signals[0]!.aborted).toBe(false);
          expect(await accept("local-chat")).toEqual({ accepted: true, provider: "local" });
          expect(chat.signals[0]!.aborted).toBe(true);
          expect(chat.requests).toHaveLength(1);
        } finally {
          answer();
          await warming;
        }
      });
    },
  );

  it(
    "leaves a first message with other instructions the request a cold run sends",
    { timeout: 180_000 },
    async () => {
      const firstMessage = (warmFirst: boolean) =>
        withChat(`warmup-cold-${warmFirst}`, {}, async (chat) => {
          if (warmFirst) {
            await warm(chat);
          }
          const real = await realTurn(chat, { permissionMode: "read-only" });
          // Per-run values: the state folder, the new chat's random key and the message's minute.
          const body = JSON.stringify(real)
            .replaceAll(chat.state.root, "<root>")
            .replaceAll(/agent:main:dashboard:[0-9a-f-]{36}/g, "<chat key>")
            .replaceAll(/\[\w{3} \d{4}-\d\d-\d\d \d\d:\d\d [A-Z]+\]/g, "<time>");
          return { body, guessed: chat.requests[0]!.tools, sent: real.tools };
        });
      const cold = await firstMessage(false);
      const warmed = await firstMessage(true);
      // The warm-up guessed the default mode, so other tools than the read-only message's.
      expect(warmed.guessed).not.toEqual(warmed.sent);
      expect(warmed.body).toBe(cold.body);
    },
  );
});
