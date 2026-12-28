import { isDeepStrictEqual } from "node:util";
import { createAgentRegistry } from "acpx/agent-registry";
import {
  AgentHarnessPreflightError,
  type AgentHarnessCompactParams,
  type AgentHarnessV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { finiteSecondsToTimerSafeMilliseconds } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginApi, OpenClawPluginServiceContext } from "../runtime-api.js";
import { renderAgentCommand } from "./command-line.js";
import { resolveAcpxPluginConfig } from "./config.js";
import { harnessSessionKey } from "./harness-session-key.js";
import { createAcpxAgentRegistry } from "./native-agents.js";
import { isInstalledAgyCommand, resolveNativeCliLaunch } from "./native-cli-launch.js";
import { runNativeCliSignIn } from "./native-cli-sign-in.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";
import { projectVibeMistralModels } from "./vibe-model.js";

const LOCAL_TOOL_REQUIREMENTS = ["ls", "read", "write", "edit", "exec"] as const;
const NATIVE_PROMPT_TEXT_LIMIT_BYTES: Readonly<Record<string, number>> = {
  antigravity: 160 * 1024,
};

const NATIVE_TOOL_REQUIREMENTS = {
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
  vibe: [
    ...LOCAL_TOOL_REQUIREMENTS,
    "process",
    "web_fetch",
    "web_search",
    "skills_read",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "subagents",
    "ask_user",
  ],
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

function agentInspectionOptions(
  rawConfig: unknown,
  agentCommand: string[],
  signal: AbortSignal,
  workspaceDir?: string,
) {
  const config = resolveAcpxPluginConfig({ rawConfig, workspaceDir });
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
}

export type AcpNativeSessionChat = Record<
  "agentId" | "sessionId" | "sessionKey" | "workspaceDir" | "cwd",
  string
>;

export function createAcpNativeSessionControls(params: {
  agent: keyof typeof NATIVE_TOOL_REQUIREMENTS;
  label: string;
  api: OpenClawPluginApi;
  getRuntime: (context: OpenClawPluginServiceContext) => Promise<CompleteAcpRuntime>;
}) {
  const inspect = () => createAcpxAgentRegistry(params.api.pluginConfig).inspect(params.agent);
  const launch = () => {
    const inspection = inspect();
    if (inspection?.launch.kind !== "installed") {
      throw new Error(`${params.label} is not installed; refresh the model catalog`);
    }
    return inspection.launch.argv;
  };
  return {
    installed: () => inspect()?.launch.kind === "installed",
    async list(chat: AcpNativeSessionChat, signal: AbortSignal, cursor?: string) {
      const { listAgentSessions } = await import("acpx/runtime");
      return await listAgentSessions({
        ...agentInspectionOptions(params.api.pluginConfig, launch(), signal, chat.cwd),
        cursor,
      });
    },
    async fork(chat: AcpNativeSessionChat, sessionId: string, signal: AbortSignal) {
      const { forkAgentSession } = await import("acpx/runtime");
      return await forkAgentSession({
        ...agentInspectionOptions(params.api.pluginConfig, launch(), signal, chat.cwd),
        sessionId,
      });
    },
    async bind(chat: AcpNativeSessionChat, agentSessionId: string) {
      const runtime = await params.getRuntime({
        config: params.api.config,
        workspaceDir: chat.workspaceDir,
        stateDir: params.api.runtime.state.resolveStateDir(),
        logger: params.api.logger,
      });
      const target = {
        agentId: chat.agentId,
        sessionKey: harnessSessionKey(chat.agentId, `acp-${params.agent}`, chat.sessionId),
        agent: params.agent,
        agentCommand: launch(),
        mode: "persistent" as const,
        bridgeSession: { agentId: chat.agentId, sessionKey: chat.sessionKey, native: true },
        cwd: chat.cwd,
        resumeSessionId: agentSessionId,
      };
      await runtime.close({
        handle: await runtime.ensureSession(target),
        reason: "agent-session-attached",
        discardPersistentState: false,
      });
    },
  };
}

export function createAcpAgentHarness(params: {
  agent: keyof typeof NATIVE_TOOL_REQUIREMENTS;
  label: string;
  isEnabled: () => boolean;
  shutdown: () => Promise<void> | void;
  api: OpenClawPluginApi;
  getRuntime: (context: OpenClawPluginServiceContext) => Promise<CompleteAcpRuntime>;
}): AgentHarnessV2 {
  const id = `acp-${params.agent}`;
  const generation = new AbortController();
  const contained = params.agent === "antigravity";
  const inspectAgent = () => createAcpxAgentRegistry(params.api.pluginConfig).inspect(params.agent);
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
  ) => agentInspectionOptions(params.api.pluginConfig, agentCommand, signal, workspaceDir);
  const inspectModels = async <T>(
    options: ReturnType<typeof modelInspectionOptions>,
    run: (options: ReturnType<typeof modelInspectionOptions>) => Promise<T>,
  ): Promise<T> => {
    if (!contained) {
      return await run(options);
    }
    const { withAgyThrowawayGeminiDir } = await import("./agy-contained.js");
    return await withAgyThrowawayGeminiDir(
      {
        command: options.agentCommand,
        agentProcessEnvAllow: options.agentProcessEnvAllow,
        agentProcessEnvBlock: options.agentProcessEnvBlock,
      },
      async (agentCommand) => await run({ ...options, agentCommand }),
    );
  };
  const resource = (agentId: string, sessionId: string) =>
    harnessSessionKey(agentId, id, sessionId);
  const findOwnedSessions = async (
    input: { agentId: string; sessionId: string; sessionKey: string; workspaceDir?: string },
    variants: readonly string[],
    assertCurrent: () => void,
  ) => {
    const runtime = await runtimeFor(input.workspaceDir);
    assertCurrent();
    const handles = [];
    for (const variant of variants) {
      const sessionKey = `${resource(input.agentId, input.sessionId)}${variant}`;
      const handle = await runtime.findSession({
        sessionKey,
        agent: params.agent,
        agentId: input.agentId,
      });
      assertCurrent();
      if (handle) {
        handles.push({
          ...handle,
          bridgeSession: {
            sessionKey: input.sessionKey,
            agentId: input.agentId,
            native: true,
            ...(variant === ":contained" ? { contained: true } : {}),
          },
        });
      }
    }
    return { runtime, handles };
  };
  const retire = async (
    input: { agentId: string; sessionId: string; sessionKey: string },
    assertCurrent: () => void,
  ) => {
    const { runtime, handles } = await findOwnedSessions(
      input,
      contained ? ["", ":contained"] : [""],
      assertCurrent,
    );
    for (const handle of handles) {
      await runtime.prepareFreshSession({ handle });
    }
  };
  type SessionRetirementMutation = Parameters<
    Parameters<NonNullable<AgentHarnessV2["withSessionDeletion"]>>[1]
  >[0];
  const withSessionRetirement = async <T>(
    input: {
      agentId: string;
      sessionId: string;
      previousSessionId?: string;
      sessionKey: string;
      assertCurrent: () => void;
    },
    run: (mutation: SessionRetirementMutation) => Promise<T>,
  ): Promise<T> => {
    input.assertCurrent();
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
        for (const sessionId of new Set([
          input.sessionId,
          input.previousSessionId ?? input.sessionId,
        ])) {
          await retire(
            { agentId: input.agentId, sessionId, sessionKey: input.sessionKey },
            input.assertCurrent,
          );
        }
      }
    }
  };
  const sharedProvider = params.agent === "vibe" ? "mistral" : undefined;
  return {
    id,
    label: params.label,
    modelCatalogProviderIds: sharedProvider ? [id, sharedProvider] : [id],
    autoSelection: { providerIds: [id] },
    authBootstrap: "harness",
    executionEnvironment: "host-only",
    conversationToolPolicyNativeTools: NATIVE_TOOL_REQUIREMENTS[params.agent],
    ...(contained
      ? {
          conversationToolPolicySupport: "exact" as const,
          conversationToolPolicySafeDenyTools: NATIVE_TOOL_REQUIREMENTS[params.agent],
        }
      : {}),
    supports: ({ provider, requestedRuntime, modelProvider }) => {
      if (!params.isEnabled()) {
        return { supported: false, reason: `${params.label} is disabled in Models settings.` };
      }
      const providerVouches =
        provider !== id && modelProvider?.runtimePolicy?.compatibleIds?.includes(id) === true;
      if (provider !== id && !providerVouches) {
        return { supported: false, reason: `${params.label} does not own the ${provider} route` };
      }
      if (requestedRuntime !== id && !(requestedRuntime === "auto" && provider === id)) {
        return { supported: false, reason: `Choose ${params.label} explicitly` };
      }
      if (modelProvider?.endpointOverrides === undefined) {
        return { supported: false, reason: "Update OpenClaw to use this native runtime." };
      }
      if (
        modelProvider.requestTransportOverrides === "present" ||
        (modelProvider.endpointOverrides === "present" && !providerVouches) ||
        modelProvider?.preparedAuth?.source === "profile" ||
        modelProvider?.preparedAuth?.source === "direct" ||
        (modelProvider?.runtimePolicy && !modelProvider.runtimePolicy.compatibleIds?.includes(id))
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
      const providers = sharedProvider ? [id, sharedProvider] : [id];
      try {
        const { inspectNativeModelCatalog } = await import("./harness-catalog.js");
        const entries = await inspectModels(
          modelInspectionOptions(inspection.launch.argv, generation.signal, input.workspaceDir),
          async (options) =>
            await inspectNativeModelCatalog(params.agent, options, (value) =>
              params.api.runtime.agent.normalizeThinkingLevel(value),
            ),
        );
        generation.signal.throwIfAborted();
        return {
          entries: [
            ...entries,
            ...(sharedProvider ? projectVibeMistralModels(entries, input.configuredModelRefs) : []),
          ],
          outcomes: providers.map((provider) => ({ provider, status: "ready" as const })),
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
          await inspectModels(
            modelInspectionOptions(cli.argv, signal),
            async (options) => await inspectAgentModels(options),
          );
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
      let command = inspection?.launch.kind === "installed" ? inspection.launch.argv : undefined;
      const config = contained
        ? resolveAcpxPluginConfig({
            rawConfig: params.api.pluginConfig,
            workspaceDir: input.workspaceDir,
          })
        : undefined;
      const stateDir = config ? params.api.runtime.state.resolveStateDir() : undefined;
      const { agentId, sessionKey } = input;
      const canRestore =
        config && stateDir && !Object.hasOwn(config.agents, params.agent) && agentId && sessionKey;
      if (!command && !canRestore) {
        throw new Error(`${params.label} is not installed; refresh the model catalog`);
      }
      const runtime = await runtimeFor(input.workspaceDir);
      generation.signal.throwIfAborted();
      const { requiresAgyContainment, runAcpHarnessAttempt } = await import("./harness-attempt.js");
      if (canRestore) {
        const restricted = requiresAgyContainment(input);
        const saved = await runtime.findSessionLaunch({
          sessionKey: resource(agentId, input.sessionId) + (restricted ? ":contained" : ""),
          agentId,
        });
        generation.signal.throwIfAborted();
        if (saved) {
          let restored: boolean;
          const savedCommand = restricted ? saved.slice(0, 2) : saved;
          if (restricted) {
            const { agyContainedCommand } = await import("./agy-contained.js");
            restored =
              isInstalledAgyCommand(savedCommand) &&
              isDeepStrictEqual(saved, agyContainedCommand(savedCommand, stateDir));
          } else {
            const fallback = createAgentRegistry().inspect(params.agent)?.launch;
            restored =
              isDeepStrictEqual(saved, command) ||
              isInstalledAgyCommand(saved) ||
              (fallback?.kind === "installed" && isDeepStrictEqual(saved, fallback.argv));
          }
          if (!restored) {
            const message =
              "This Antigravity chat's saved launcher is unavailable. Ask the Gateway operator to restore it, or start a new chat after a launcher is installed.";
            throw new AgentHarnessPreflightError(message, {
              userMessage: message,
              desktopMessage: message,
            });
          }
          command = savedCommand;
        }
      }
      if (!command) {
        throw new Error(`${params.label} is not installed; refresh the model catalog`);
      }
      return await runAcpHarnessAttempt({
        input,
        runtime,
        agent: params.agent,
        harnessId: id,
        label: params.label,
        command,
        generationSignal: generation.signal,
        ...(Object.hasOwn(NATIVE_PROMPT_TEXT_LIMIT_BYTES, params.agent)
          ? { promptTextLimitBytes: NATIVE_PROMPT_TEXT_LIMIT_BYTES[params.agent] }
          : {}),
        ...(config && stateDir
          ? {
              containment: {
                stateDir,
                agentProcessEnvAllow: config.agentProcessEnvAllow,
                agentProcessEnvBlock: config.agentProcessEnvBlock,
              },
            }
          : {}),
        logger: params.api.logger,
      });
    },
    async compact(input: AgentHarnessCompactParams<2>) {
      generation.signal.throwIfAborted();
      if (!params.isEnabled() || inspectAgent()?.launch.kind !== "installed") {
        return {
          ok: false,
          compacted: false,
          reason: `${params.label} is disabled or not installed.`,
        };
      }
      if (!input.agentId || !input.sessionKey) {
        return { ok: true, compacted: false, reason: "No chat history to compact." };
      }
      const { resolveCompactionTimeoutMs } =
        await import("openclaw/plugin-sdk/agent-harness-runtime");
      const signal = input.abortSignal
        ? AbortSignal.any([generation.signal, input.abortSignal])
        : generation.signal;
      const timed = AbortSignal.any([
        signal,
        AbortSignal.timeout(resolveCompactionTimeoutMs(input.config)),
      ]);
      const assertActive = () => {
        signal.throwIfAborted();
        input.hostCapabilities.assertActive();
      };
      assertActive();
      const {
        runtime,
        handles: [handle],
      } = await findOwnedSessions(
        { ...input, agentId: input.agentId, sessionKey: input.sessionKey },
        contained &&
          (input.nativeToolSurface === "host-isolated" ||
            Boolean(input.pluginHarnessToolPolicySafeDeniedTools?.length))
          ? [":contained"]
          : [""],
        assertActive,
      );
      if (!handle) {
        return { ok: true, compacted: false, reason: "No chat history to compact." };
      }
      const { sendAcpCompact } = await import("./harness-compact.js");
      return await sendAcpCompact({
        runtime,
        handle,
        sessionId: input.sessionId,
        tokensBefore: input.currentTokenCount,
        label: params.label,
        focus: input.customInstructions?.trim(),
        signal: timed,
        assertActive,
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
    withSessionContextReset: withSessionRetirement,
    withSessionDeletion: withSessionRetirement,
    async dispose() {
      generation.abort();
      await params.shutdown();
    },
  };
}
