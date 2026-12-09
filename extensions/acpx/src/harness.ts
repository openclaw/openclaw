import path from "node:path";
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { finiteSecondsToTimerSafeMilliseconds } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginApi, OpenClawPluginServiceContext } from "../runtime-api.js";
import { removeAntigravitySessionGeminiDir } from "./antigravity-gemini-dir.js";
import { renderAgentCommand } from "./command-line.js";
import { resolveAcpxPluginConfig } from "./config.js";
import { createAcpxAgentRegistry } from "./native-agents.js";
import { resolveNativeCliLaunch } from "./native-cli-launch.js";
import { runNativeCliSignIn } from "./native-cli-sign-in.js";
import type { AcpxNativeToolsMcpBridge } from "./native-tools-mcp.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const LOCAL_TOOL_REQUIREMENTS = ["ls", "read", "write", "edit", "exec"] as const;
// Native settings can enable these tools outside OpenClaw's control. Admission
// must cover the reachable tool set, including provider-conditional tools.
const NATIVE_TOOL_REQUIREMENTS = {
  // Audited xai-org/grok-build@2bdd1d6a: crates/codegen/xai-grok-agent/src/{config,builder}.rs.
  // Include alternate presets and conditional tools, not only the default model's tools.
  "grok-build": [
    ...LOCAL_TOOL_REQUIREMENTS,
    "apply_patch",
    "process",
    "web_fetch",
    "web_search",
    "x_search",
    "sessions_spawn",
    "sessions_send",
    "subagents",
    "memory_search",
    "memory_get",
    "skills_read",
    "view_image",
    "pdf",
    "ask_user",
    "automations",
    "update_goal",
    "image_generate",
    "video_generate",
  ],
  opencode: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "apply_patch",
    "web_fetch",
    "web_search",
    "sessions_spawn",
    "sessions_send",
    "ask_user",
  ],
  qwen: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "process",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "subagents",
    "web_fetch",
    "web_search",
    "view_image",
    "ask_user",
    "automations",
    "image_generate",
  ],
  pi: LOCAL_TOOL_REQUIREMENTS,
  kilocode: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "apply_patch",
    "web_fetch",
    "web_search",
    "sessions_spawn",
    "sessions_send",
    "sessions_search",
    "sessions_history",
    "memory_search",
    "memory_get",
    "message",
    "image_generate",
  ],
  copilot: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "apply_patch",
    "process",
    "browser",
    "web_fetch",
    "web_search",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "sessions_search",
    "sessions_history",
    "subagents",
    "memory_search",
    "memory_get",
    "view_image",
    "ask_user",
  ],
  // Qoder CLI 1.1.81: createToolRegistry and the qoder-tools built-in plugin,
  // https://unpkg.com/@qoder-ai/qodercli@1.1.81/bundle/qodercli.js
  qoder: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "process",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "subagents",
    "web_fetch",
    "web_search",
    "view_image",
    "ask_user",
    "automations",
    "image_generate",
    "video_generate",
  ],
  // Antigravity ACP server 1.5.2 (agy-acp-server, darwin-arm64): tool configuration in its
  // localharness_external helper, including the browser, scheduling and subagent tools.
  antigravity: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "process",
    "browser",
    "web_fetch",
    "web_search",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "subagents",
    "skills_read",
    "view_image",
    "ask_user",
    "automations",
    "image_generate",
  ],
} as const;

// ACP SDK RequestError.authRequired reserves this code/message pair;
// a generic JSON-RPC server error with the same code is not an auth rejection.
function isAuthRequiredError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "RequestError" &&
    "code" in error &&
    error.code === -32000 &&
    (error.message === "Authentication required" ||
      error.message.startsWith("Authentication required: "))
  );
}

export function createAcpAgentHarness(params: {
  agent: keyof typeof NATIVE_TOOL_REQUIREMENTS;
  label: string;
  isEnabled: () => boolean;
  shutdown: () => Promise<void> | void;
  api: OpenClawPluginApi;
  getRuntime: (context: OpenClawPluginServiceContext) => Promise<CompleteAcpRuntime>;
  getNativeToolsMcpBridge?: () => Promise<AcpxNativeToolsMcpBridge>;
  retireNativeToolsRoute?: (resourceKey: string) => Promise<boolean>;
  getNativeToolsBridgeOptions?: () => { enabled: boolean; includeShell: boolean };
}): AgentHarnessV2 {
  const id = `acp-${params.agent}`;
  const generation = new AbortController();
  let agentRegistry: ReturnType<typeof createAcpxAgentRegistry> | undefined;
  const inspectAgent = () =>
    (agentRegistry ??= createAcpxAgentRegistry(params.api.pluginConfig)).inspect(params.agent);
  const runtimeFor = (workspaceDir?: string) =>
    params.getRuntime({
      config: params.api.config,
      workspaceDir,
      stateDir: params.api.runtime.state.resolveStateDir(),
      logger: params.api.logger,
    });
  const modelInspectionOptions = (
    agentCommand: string[],
    signal: AbortSignal,
    workspaceDir?: string,
  ) => {
    const config = resolveAcpxPluginConfig({ rawConfig: params.api.pluginConfig, workspaceDir });
    return {
      agentCommand,
      cwd: workspaceDir ?? config.cwd,
      signal,
      agentProcessEnvAllow: config.agentProcessEnvAllow,
      agentProcessEnvBlock: config.agentProcessEnvBlock,
      timeoutMs:
        config.timeoutSeconds === undefined
          ? undefined
          : (finiteSecondsToTimerSafeMilliseconds(config.timeoutSeconds) ?? 1),
    };
  };
  const antigravityHomesDir = () =>
    path.join(params.api.runtime.state.resolveStateDir(), "acpx", "antigravity-homes");
  const resource = (agentId: string, sessionId: string) =>
    `agent:${agentId}:harness:${id}:${sessionId}`;
  const retire = async (
    input: { agentId: string; sessionId: string; sessionKey: string },
    assertCurrent: () => void,
  ) => {
    const resourceKey = resource(input.agentId, input.sessionId);
    await params.retireNativeToolsRoute?.(resourceKey).catch(() => false);
    if (params.agent === "antigravity") {
      await removeAntigravitySessionGeminiDir(antigravityHomesDir(), resourceKey).catch(() => {});
    }
    const runtime = await runtimeFor();
    assertCurrent();
    const handle = await runtime.findSession({
      sessionKey: resourceKey,
      agent: params.agent,
      agentId: input.agentId,
    });
    assertCurrent();
    if (handle) {
      const ownedHandle = {
        ...handle,
        bridgeSession: { sessionKey: input.sessionKey, agentId: input.agentId, native: true },
      };
      await runtime.prepareFreshSession({ handle: ownedHandle });
    }
  };
  return {
    id,
    label: params.label,
    modelCatalogProviderIds: [id],
    autoSelection: { providerIds: [id] },
    authBootstrap: "harness",
    executionEnvironment: "host-only",
    conversationToolPolicyNativeTools: NATIVE_TOOL_REQUIREMENTS[params.agent],
    supports: ({ provider, requestedRuntime, modelProvider }) => {
      if (!params.isEnabled()) {
        return { supported: false, reason: `${params.label} is disabled in Models settings.` };
      }
      if (requestedRuntime !== id && !(requestedRuntime === "auto" && provider === id)) {
        return { supported: false, reason: `Choose ${params.label} explicitly` };
      }
      if (modelProvider?.endpointOverrides === undefined) {
        return { supported: false, reason: "Update OpenClaw to use this native runtime." };
      }
      if (
        modelProvider?.requestTransportOverrides === "present" ||
        modelProvider?.endpointOverrides === "present" ||
        modelProvider?.preparedAuth?.source === "profile" ||
        modelProvider?.preparedAuth?.source === "direct" ||
        (modelProvider?.runtimePolicy && !modelProvider.runtimePolicy.compatibleIds.includes(id))
      ) {
        return {
          supported: false,
          reason: `${params.label} owns its login and cannot use an OpenClaw credential or custom provider transport`,
        };
      }
      return { supported: true, priority: 100 };
    },
    async loadModelCatalog(input) {
      generation.signal.throwIfAborted();
      if (!params.isEnabled()) {
        return { entries: [] };
      }
      const inspection = inspectAgent();
      if (inspection?.launch.kind !== "installed") {
        return { entries: [] };
      }
      try {
        const { inspectNativeModelCatalog } = await import("./harness-catalog.js");
        const entries = await inspectNativeModelCatalog(
          params.agent,
          modelInspectionOptions(inspection.launch.argv, generation.signal, input.workspaceDir),
          (value) => params.api.runtime.agent.normalizeThinkingLevel(value),
        );
        generation.signal.throwIfAborted();
        // A settings change takes effect on the next catalog request.
        return {
          entries,
          outcomes: [{ provider: id, status: "ready" as const }],
        };
      } catch (error) {
        generation.signal.throwIfAborted();
        const authRequired = isAuthRequiredError(error);
        return {
          entries: [],
          outcomes: [
            {
              provider: id,
              status: authRequired ? ("auth-rejected" as const) : ("unavailable" as const),
              rejectionScope: "catalog" as const,
            },
          ],
        };
      }
    },
    async signIn(ctx) {
      // Only the agent's own CLI launch has a sign-in OpenClaw can run; a configured
      // command or the registry runtime signs in outside OpenClaw.
      const configured = resolveAcpxPluginConfig({ rawConfig: params.api.pluginConfig });
      const cli = Object.hasOwn(configured.agents, params.agent)
        ? undefined
        : resolveNativeCliLaunch(params.agent);
      if (!cli) {
        return;
      }
      const signal = AbortSignal.any([generation.signal, ctx.signal]);
      const signedIn = async () => {
        try {
          const { inspectAgentModels } = await import("acpx/runtime");
          await inspectAgentModels(modelInspectionOptions(cli.argv, signal));
          return true;
        } catch (error) {
          signal.throwIfAborted();
          if (isAuthRequiredError(error)) {
            return false;
          }
          throw new Error(
            `${params.label} could not list models. Update it with ${renderAgentCommand(cli.updateCommand)}, then try again.`,
            { cause: error },
          );
        }
      };
      if (await signedIn()) {
        return;
      }
      ctx.assertCurrent();
      await runNativeCliSignIn({
        command: cli.signInCommand,
        agentProcessEnvAllow: configured.agentProcessEnvAllow,
        agentProcessEnvBlock: configured.agentProcessEnvBlock,
        label: params.label,
        ctx: { ...ctx, signal },
      });
      ctx.assertCurrent();
      if (!(await signedIn())) {
        throw new Error(`${params.label} still asks to sign in. Start sign-in again.`);
      }
    },
    async runAttempt(input) {
      generation.signal.throwIfAborted();
      if (!params.isEnabled()) {
        throw new Error(
          `${params.label} is disabled. Enable it in Models settings to start a turn.`,
        );
      }
      const inspection = inspectAgent();
      if (inspection?.launch.kind !== "installed") {
        throw new Error(`${params.label} is not installed; refresh the model catalog`);
      }
      const runtime = await runtimeFor(input.workspaceDir);
      generation.signal.throwIfAborted();
      const nativeToolsOptions = params.getNativeToolsBridgeOptions?.() ?? {
        enabled: false,
        includeShell: false,
      };
      const nativeToolsBridge =
        nativeToolsOptions.enabled && params.getNativeToolsMcpBridge
          ? await params.getNativeToolsMcpBridge()
          : undefined;
      const { runAcpHarnessAttempt } = await import("./harness-attempt.js");
      return await runAcpHarnessAttempt({
        input,
        runtime,
        agent: params.agent,
        harnessId: id,
        label: params.label,
        command: inspection.launch.argv,
        generationSignal: generation.signal,
        nativeToolsBridge,
        nativeToolsIncludeShell: nativeToolsOptions.includeShell,
        retireNativeToolsRoute: params.retireNativeToolsRoute,
        ...(nativeToolsBridge
          ? {
              antigravityHomesDir: antigravityHomesDir(),
            }
          : {}),
        logger: params.api.logger,
      });
    },
    async reset(input) {
      if (input.agentId && input.sessionId && input.sessionKey) {
        await retire(
          { agentId: input.agentId, sessionId: input.sessionId, sessionKey: input.sessionKey },
          () => generation.signal.throwIfAborted(),
        );
      }
    },
    async withSessionDeletion(input, run) {
      const { createNativeSessionCommitFinalizer } =
        await import("openclaw/plugin-sdk/agent-harness-session-runtime");
      let committed = false;
      try {
        const mutation = {
          commit: () => {
            committed = true;
          },
          rollback: () => {
            committed = false;
          },
        };
        return await run(createNativeSessionCommitFinalizer(mutation));
      } finally {
        if (committed) {
          await retire(input, input.assertCurrent);
        }
      }
    },
    async dispose() {
      generation.abort();
      await params.shutdown();
    },
  };
}
