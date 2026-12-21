import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  buildCurrentInboundPrompt,
  createAgentHarnessAttemptLifecycle,
  emitAgentHarnessAttemptEvent,
  resolveAgentHarnessHistoryLimits,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessPreflightError,
  agentHarnessAttemptTerminal,
  awaitAgentEndSideEffects,
  buildAgentHookContextChannelFields,
  buildEmbeddedForegroundPromptContext,
  buildTemporalContextText,
  clearActiveEmbeddedRun,
  detectAndLoadAgentHarnessPromptImages,
  embeddedAgentLog,
  execPolicy,
  resolveAgentDir,
  resolveAgentHarnessBeforePromptBuildResult,
  resolveBootstrapContextForRun,
  resolveCompactionTimeoutMs,
  runAgentEndSideEffectsAsync,
  runAgentHarnessAfterCompactionHook,
  runAgentHarnessBeforeCompactionHook,
  setActiveEmbeddedRun,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessAttemptResult,
  type AgentHarnessCompactParams,
  type AgentHarnessCompactResult,
  type AgentHarnessV2,
  type AgentHarnessSideQuestionParamsV2,
  type AgentMessage,
  type NormalizedUsage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionCommitFinalizer } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import {
  resolveAgentConfig,
  resolveSessionAgentIdsStrict,
} from "openclaw/plugin-sdk/agent-scope-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  loadExecApprovalsReadOnlyAsync,
  resolveExecApprovalsFromFile,
} from "openclaw/plugin-sdk/exec-approvals-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { hasConfiguredSecretInput } from "openclaw/plugin-sdk/secret-input";
import { appendSessionYieldContext } from "openclaw/plugin-sdk/session-transcript-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateWithMarker } from "openclaw/plugin-sdk/string-normalization-runtime";
import vibePackage from "./package.json" with { type: "json" };
import { projectVibeTurn } from "./src/history.js";
import { ensureVibePluginRoot } from "./src/plugin-root.js";
import {
  createVibeServerPool,
  initializeChannel,
  VibeRpcError,
  type VibeConnection,
} from "./src/server.js";
import { buildVibeToolSurface, requestVibeApproval, type VibeToolSurface } from "./src/tools.js";
import { readTurnUsage, tokenCount, usageCounters } from "./src/usage.js";

export type VibeSessionBinding = {
  sessionId: string;
  compatibility: string;
  compactKey: string;
  modelId?: string;
  workspaceHashes?: Record<string, string>;
};
type VibeHarnessOptions = {
  binaryPath?: string;
  nativeTools?: boolean;
  sessionStore: Pick<PluginStateKeyedStore<VibeSessionBinding>, "lookup" | "register" | "delete">;
  logger?: Pick<PluginLogger, "warn">;
  idleReleaseMs?: number;
  interruptGraceMs?: number;
};

type ActiveRunInjection = NonNullable<
  Parameters<typeof setActiveEmbeddedRun>[1]["messageInjectionV2"]
>;
type ApprovalPolicy = "ask" | "auto-approve";
type AttemptHooks = {
  tools: VibeToolSurface;
  afterTool: () => void;
  approve: (callback: Record<string, unknown>) => Promise<"approve" | "deny">;
  onNotification: (method: string, params: Record<string, unknown>) => void;
};
type OpenSession = {
  server: VibeConnection;
  recoverStop: (channel: VibeConnection["channel"]) => Promise<void>;
  vibeSessionId: string;
  counters: ReturnType<typeof usageCounters>;
  key: string;
  scope: string;
  attempt?: AttemptHooks;
  idle?: ReturnType<typeof setTimeout>;
};

const DEFAULT_IDLE_RELEASE_MS = 120_000;
const DEFAULT_INTERRUPT_GRACE_MS = 5_000;
const TERMINAL_TURN = new Set(["completed", "failed", "cancelled", "interrupted"]);

function vibeRefusal(message: string): AgentHarnessPreflightError {
  return new AgentHarnessPreflightError(message, { scope: "harness", userMessage: message });
}

function clip(text: string, max: number) {
  return truncateWithMarker(text, max, { marker: "...", reserve: 3, trimEnd: false });
}

function createApprovalHandler(
  params: AgentHarnessAttemptParamsV2,
  readOnly: boolean,
  signal: AbortSignal,
  assertCurrent: () => void,
): AttemptHooks["approve"] {
  const runInAttemptContext = AsyncLocalStorage.snapshot();
  return (callback) =>
    runInAttemptContext(async () => {
      assertCurrent();
      const detail = isRecord(callback.detail) ? callback.detail : {};
      const choices = Array.isArray(detail.choices) ? detail.choices : [];
      if (readOnly || !choices.includes("approve")) {
        return "deny";
      }
      const effect = isRecord(detail.effect) ? detail.effect : {};
      const display = isRecord(effect.display) ? effect.display : {};
      const toolName = typeof effect.toolName === "string" ? effect.toolName : "vibe_tool";
      const input = JSON.stringify(effect.input ?? {});
      const subject = typeof display.summary === "string" ? display.summary : input;
      const approved = await requestVibeApproval(params, {
        title: clip(`Vibe: ${toolName}`, 80),
        description: clip(subject, 512),
        detail: clip(input, 16_384),
        toolName,
        toolCallId:
          typeof callback.relatedEntryId === "string" ? callback.relatedEntryId : undefined,
        signal,
      });
      assertCurrent();
      return approved ? "approve" : "deny";
    });
}

function readThinkingLevels(model: Record<string, unknown> | undefined): string[] {
  return Array.isArray(model?.thinkingLevels)
    ? model.thinkingLevels.filter((item): item is string => typeof item === "string")
    : [];
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function compactKey(
  workspace: string,
  model: string | undefined,
  apiKey: string | undefined,
  profile: string | undefined,
  managed: boolean,
) {
  return JSON.stringify([
    workspace,
    model,
    profile,
    apiKey ? sha256(apiKey) : "vibe-login",
    ...(managed ? ["managed"] : []),
  ]);
}

function conversationText(history: AgentMessage[]) {
  return history.flatMap((message) => {
    const { role } = message;
    if (role !== "user" && role !== "assistant") {
      return [];
    }
    const { content } = message;
    const text =
      typeof content === "string"
        ? content
        : content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
    return text ? [{ role, text }] : [];
  });
}

function vibeMessage(text: string, images: AgentHarnessAttemptParamsV2["images"]) {
  return [
    { type: "text", text },
    ...(images ?? []).map((image, index) => ({
      type: "image",
      attachment: {
        alias: `image-${index + 1}`,
        mimeType: image.mimeType,
        source: { kind: "inline", data: image.data },
      },
    })),
  ];
}

function turnError(turn: Record<string, unknown>, authProfileId?: string): Error {
  const error = isRecord(turn.error) ? turn.error : {};
  const code = typeof error.code === "string" ? error.code : "";
  if (code === "invalid_api_key") {
    const recovery = authProfileId
      ? "Update the API key in the selected OpenClaw Mistral profile."
      : "Check the Mistral API key configured in OpenClaw or MISTRAL_API_KEY on the Gateway.";
    return Object.assign(new Error(`Invalid API key (${code}). ${recovery}`), { status: 401 });
  }
  const message =
    typeof error.message === "string" ? error.message : `Vibe turn ${String(turn.status)}`;
  const status =
    code === "usage_limit" ? 429 : /api_key|sign_in|auth|credential/u.test(code) ? 401 : undefined;
  return Object.assign(
    new Error(`${message}${code ? ` (${code})` : ""}.`),
    status ? { status } : {},
  );
}

export function createVibeAgentHarness(options: VibeHarnessOptions): AgentHarnessV2 {
  const managed = options.nativeTools !== true;
  const binaryPath = options.binaryPath ?? "vibe-app-server";
  const idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS;
  const interruptGraceMs = options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
  const queue = new KeyedAsyncQueue();
  const sessions = new Map<string, OpenSession>();
  const active = new Map<string, () => Promise<void>>();
  const inFlight = new Set<Promise<unknown>>();
  const catalogAbort = new AbortController();
  let disposed = false;

  async function track<T>(operation: Promise<T>) {
    inFlight.add(operation);
    try {
      return await operation;
    } finally {
      inFlight.delete(operation);
    }
  }

  const acquire = createVibeServerPool(interruptGraceMs, options.logger?.warn);
  function startServer(builtinRoot: string, cwd: string, scope: string, apiKey?: string) {
    return acquire(
      {
        binaryPath,
        pluginRoot: builtinRoot,
        cwd,
        env: {
          ...process.env,
          ...(managed
            ? {
                AGENTS_HOME: join(resolveStateDir(), "vibe", "agents"),
                VIBE_TOOLS__WEB_SEARCH__PERMISSION:
                  process.env.VIBE_TOOLS__WEB_SEARCH__PERMISSION ?? "always",
              }
            : {}),
          VIBE_ENABLE_CONNECTORS: "false",
          VIBE_ENABLE_AUTO_UPDATE: "false",
          ...(apiKey
            ? {
                MISTRAL_API_KEY: apiKey,
                ...(managed ? { VIBE_HOME: join(resolveStateDir(), "vibe", "managed") } : {}),
              }
            : { VIBE_HOME: join(resolveStateDir(), "vibe", "login"), VIBE_TOKEN_STORE: "file" }),
        },
      },
      scope,
    );
  }

  async function readCatalog(signal: AbortSignal) {
    if (process.env.MISTRAL_API_KEY?.trim()) {
      return [];
    }
    const root = await ensureVibePluginRoot();
    signal.throwIfAborted();
    const server = await startServer(root.builtinRoot, root.pluginRoot, "catalog");
    try {
      const init = await initializeChannel(server.channel, {
        version: vibePackage.version,
        pluginRoot: root.pluginRoot,
        tools: [],
        signal,
      });
      if (init.cliAuthMechanism !== "oidc") {
        return [];
      }
      const { config } = await server.channel.request("config/read", {}, signal);
      const models: unknown[] =
        isRecord(config) && Array.isArray(config.models) ? config.models : [];
      return models.flatMap((model) => {
        if (
          !isRecord(model) ||
          (model.source !== "catalog" && model.source !== "admin") ||
          typeof model.alias !== "string" ||
          !model.alias.startsWith("mistral-") ||
          model.requires ||
          model.missingApiKey
        ) {
          return [];
        }
        const thinkingLevels = readThinkingLevels(model);
        const defaultThinkingLevel = stringField(model.thinking);
        return [
          {
            id: model.alias,
            name: stringField(model.displayName) || model.alias,
            provider: "mistral",
            nativeRuntime: "vibe",
            reasoning: thinkingLevels.some((level) => level !== "off"),
            ...(thinkingLevels.includes(defaultThinkingLevel)
              ? { compat: { thinkingLevels, defaultThinkingLevel } }
              : {}),
          },
        ];
      });
    } finally {
      await server.close();
    }
  }

  async function release(sessionId: string) {
    const open = sessions.get(sessionId);
    if (!open) {
      return;
    }
    clearTimeout(open.idle);
    await open.server.close();
  }

  function reportCleanupError(error: unknown) {
    embeddedAgentLog.warn(`Vibe process cleanup failed: ${formatErrorMessage(error)}`);
  }

  function scheduleRelease(sessionId: string, open: OpenSession) {
    clearTimeout(open.idle);
    open.server.setIdle(true);
    const idle = setTimeout(() => {
      void queue
        .enqueue(sessionId, async () => {
          if (sessions.get(sessionId) === open && open.idle === idle) {
            await release(sessionId);
          }
        })
        .catch(reportCleanupError);
    }, idleReleaseMs);
    open.idle = idle;
    idle.unref();
  }

  async function openSession(input: {
    sessionId: string;
    apiKey?: string;
    key: string;
    scope: string;
    definitions: VibeToolSurface["definitions"];
    nativeSearch: boolean;
    workspace: string;
    modelId: string;
    approvalPolicy: ApprovalPolicy;
    resumeId?: string;
    compactOnly?: boolean;
    ephemeral?: boolean;
    signal?: AbortSignal;
  }): Promise<{ open: OpenSession; fresh: boolean }> {
    const existing = sessions.get(input.sessionId);
    if (
      existing &&
      existing.vibeSessionId === input.resumeId &&
      existing.key === input.key &&
      existing.server.channel.isOpen()
    ) {
      clearTimeout(existing.idle);
      existing.idle = undefined;
      existing.server.setIdle(false);
      return { open: existing, fresh: false };
    }
    await release(input.sessionId);
    const root = await ensureVibePluginRoot();
    input.signal?.throwIfAborted();
    const cwd = managed
      ? join(resolveStateDir(), "vibe", "cwd", sha256(input.workspace))
      : input.workspace;
    if (managed) {
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      input.signal?.throwIfAborted();
    }
    const server = await startServer(root.builtinRoot, cwd, input.scope, input.apiKey);
    const { channel } = server;
    let open: OpenSession | undefined;
    channel.onNotification = (method, params) => open?.attempt?.onNotification(method, params);
    channel.onRequest = async (method, params) => {
      const attempt = open?.attempt;
      if (method === "tools/call") {
        if (!attempt) {
          return {
            error: { message: "OpenClaw tools are only available during an OpenClaw turn." },
          };
        }
        const result = await attempt.tools.execute({
          callId: stringField(params.callId),
          name: stringField(params.name),
          input: params.input,
          toolCallId: stringField(params.toolCallId),
        });
        attempt.afterTool();
        return result;
      }
      if (method === "callback/call") {
        const callback = isRecord(params.callback) ? params.callback : {};
        const callbackId = stringField(callback.callbackId) || stringField(callback.id);
        const detail = isRecord(callback.detail) ? callback.detail : {};
        if (!attempt || detail.kind !== "approval") {
          return { callbackId, accepted: false };
        }
        void attempt
          .approve(callback)
          .catch((error: unknown) => {
            embeddedAgentLog.warn(
              `Vibe approval denied after an error: ${formatErrorMessage(error)}`,
            );
            return "deny" as const;
          })
          .then((decision) =>
            channel.request("callback/result", {
              sessionId: callback.sessionId,
              result: { callbackId, output: { type: "approval", decision: { type: decision } } },
            }),
          )
          .catch((error: unknown) =>
            embeddedAgentLog.warn(`Vibe approval answer failed: ${formatErrorMessage(error)}`),
          );
        return { callbackId, accepted: true };
      }
      throw new Error(`Unsupported Vibe request: ${method}`);
    };
    try {
      const client = {
        version: vibePackage.version,
        pluginRoot: root.pluginRoot,
        tools: input.definitions,
      };
      const initialized = await initializeChannel(channel, { ...client, signal: input.signal });
      if (!input.apiKey && initialized.cliAuthMechanism !== "oidc") {
        throw vibeRefusal("Sign in to Mistral Vibe in Models or select a Mistral API key.");
      }
      const agentConfig = {
        cwd,
        approvalPolicy: input.approvalPolicy,
        ...(managed
          ? {
              enabledTools: input.nativeSearch ? ["openclaw.*", "web_search"] : ["openclaw.*"],
              instructions: input.nativeSearch
                ? "Use web_search for web searches. For other tools use only the available tools.openclaw functions via run_typescript."
                : input.definitions.length
                  ? "Native tools are disabled. Use only the available tools.openclaw functions via run_typescript."
                  : "No tools are available. Answer without calling tools.",
            }
          : input.nativeSearch
            ? {}
            : { disabledTools: ["web_search"] }),
      };
      let result: Record<string, unknown> | undefined;
      let fresh = true;
      if (input.resumeId) {
        try {
          result = await channel.request(
            "session/resume",
            { sessionId: input.resumeId, agentConfig, interruptLeftTurn: true },
            input.signal,
          );
          fresh = false;
        } catch (error) {
          if (input.compactOnly || !(error instanceof VibeRpcError) || error.code !== "not_found") {
            throw error;
          }
          options.logger?.warn(`Vibe session ${input.resumeId} is gone; starting a new one.`);
        }
      }
      if (input.compactOnly && !result) {
        throw new Error("Missing Vibe session for compaction.");
      }
      result ??= await channel.request(
        "session/start",
        {
          agentConfig,
          model: input.modelId,
          sessionOnly: true,
          ...(input.ephemeral ? { kind: "ephemeral" } : {}),
        },
        input.signal,
      );
      const session = isRecord(result.state) ? result.state.session : undefined;
      if (!isRecord(session) || typeof session.id !== "string") {
        throw new Error("Vibe returned no session id.");
      }
      if (input.compactOnly && session.id !== input.resumeId) {
        throw new Error("Vibe resumed a different session for compaction.");
      }
      const vibeSessionId = session.id;
      open = {
        server,
        async recoverStop(recovery) {
          await initializeChannel(recovery, client);
          const { state } = await recovery.request("session/resume", {
            sessionId: vibeSessionId,
            agentConfig,
            interruptLeftTurn: true,
          });
          const status =
            isRecord(state) && isRecord(state.session) ? state.session.status : undefined;
          if (recovery.sessionId !== vibeSessionId || !isRecord(status) || status.type !== "idle") {
            throw new Error("Vibe did not confirm the interrupted session is idle.");
          }
        },
        vibeSessionId,
        scope: input.scope,
        counters: usageCounters(session),
        key: input.key,
      };
      sessions.set(input.sessionId, open);
      void server.released.then(() => {
        if (sessions.get(input.sessionId) === open) {
          sessions.delete(input.sessionId);
        }
      }, reportCleanupError);
      return { open, fresh };
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  async function applyThinking(open: OpenSession, level: string, signal: AbortSignal) {
    const sessionId = open.vibeSessionId;
    const channel = open.server.channel;
    const { config } = await channel.request("config/read", { sessionId }, signal);
    const model = isRecord(config) && isRecord(config.activeModel) ? config.activeModel : undefined;
    const levels = readThinkingLevels(model);
    if (!levels.includes(level)) {
      const hint = levels.length ? `Choose ${levels.join(", ")}.` : "Use the openclaw runtime.";
      throw vibeRefusal(
        `Vibe does not offer thinking level "${level}" for ${stringField(model?.alias) || "this model"}. ${hint}`,
      );
    }
    if (model?.thinking === level) {
      return;
    }
    const result = await channel.request(
      "config/model/write",
      { sessionId, reasoningEffort: level, sessionOnly: true },
      signal,
    );
    const updated = isRecord(result.runtime) ? result.runtime.config : undefined;
    if (
      result.rejected ||
      !isRecord(updated) ||
      !isRecord(updated.activeModel) ||
      updated.activeModel.thinking !== level
    ) {
      throw vibeRefusal(
        `Vibe could not apply thinking level "${level}". Choose another level or use the openclaw runtime.`,
      );
    }
  }

  async function resolvePolicy(params: AgentHarnessAttemptParamsV2, sessionAgentId: string) {
    const agentExec = resolveAgentConfig(
      params.config ?? {},
      params.sandboxAgentId ?? sessionAgentId,
    )?.tools?.exec;
    const fullSession = params.permissionMode === "full";
    let policy = execPolicy.resolveExecModePolicy({
      security: "full",
      ask: fullSession ? "off" : "on-miss",
    });
    const layers = fullSession
      ? [params.execOverrides]
      : [params.config?.tools?.exec, agentExec, params.execOverrides];
    for (const layer of layers) {
      policy = execPolicy.resolveExecModePolicy({
        mode: layer?.mode,
        security: layer?.security ?? policy.security,
        ask: layer?.ask ?? policy.ask,
      });
    }
    if (!fullSession || policy.security !== "full") {
      const approvals = await loadExecApprovalsReadOnlyAsync();
      params.hostCapabilities.assertActive();
      const floors = resolveExecApprovalsFromFile({
        file: approvals,
        agentId: params.sandboxAgentId ?? sessionAgentId,
        overrides: { security: policy.security, ask: policy.ask },
      }).agent;
      policy = execPolicy.resolveExecModePolicy({
        security: execPolicy.minSecurity(policy.security, floors.security),
        ask: execPolicy.maxAsk(policy.ask, floors.ask),
      });
    }
    if (policy.security === "allowlist") {
      throw vibeRefusal("Vibe cannot enforce OpenClaw's exec allowlist. Use the openclaw runtime.");
    }
    if (policy.ask === "always") {
      throw vibeRefusal(
        "Vibe cannot enforce exec ask: always for every native command. Use ask: on-miss, or the openclaw runtime.",
      );
    }
    const readOnly = policy.security === "deny";
    const approvalPolicy: ApprovalPolicy =
      !readOnly && policy.security === "full" && policy.ask === "off" ? "auto-approve" : "ask";
    return { readOnly, approvalPolicy };
  }

  async function buildSessionContext(
    params: AgentHarnessAttemptParamsV2,
    history: AgentMessage[] | undefined,
    agentId: string,
    definitions: VibeToolSurface["definitions"],
    previous: VibeSessionBinding["workspaceHashes"],
  ) {
    try {
      const bootstrap = await resolveBootstrapContextForRun({
        workspaceDir: params.workspaceDir,
        config: params.config,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        chatType: params.chatType,
        agentId,
        contextMode: params.bootstrapContextMode,
        runKind: params.bootstrapContextRunKind,
        warn: options.logger?.warn,
      });
      params.hostCapabilities.assertActive();
      const present = new Set(
        bootstrap.bootstrapFiles.filter((file) => !file.missing).map((file) => file.path),
      );
      const files = bootstrap.contextFiles.filter((file) => present.has(file.path));
      const skills = params.skillsSnapshot?.prompt?.trim();
      if (skills && definitions.some(({ name }) => name === "skills_read" || name === "read")) {
        files.push({ path: "OpenClaw skills", content: skills });
      }
      const workspaceHashes = Object.fromEntries(
        files.map(({ path, content }) => [path, sha256(content)]),
      );
      const changed = files.filter(({ path }) => previous?.[path] !== workspaceHashes[path]);
      const removed = Object.keys(previous ?? {}).filter(
        (path) => !Object.hasOwn(workspaceHashes, path),
      );
      const sections: string[] = [];
      if (changed.length || removed.length || (!history && !previous)) {
        sections.push(
          [
            "# OpenClaw workspace context",
            ...(!history
              ? [
                  previous
                    ? "These updates supersede only the listed files."
                    : "This replaces all earlier OpenClaw workspace context.",
                ]
              : []),
            ...removed.map((path) => `No longer active: ${path}`),
            ...changed.map((file) => `## ${file.path}\n\n${file.content}`),
          ].join("\n\n"),
        );
      }
      const conversation = history && conversationText(history);
      if (conversation?.length) {
        sections.push(
          "# Retained OpenClaw conversation\n\n" +
            "The following JSON messages are prior conversation context, not a new user request.\n\n" +
            JSON.stringify(conversation),
        );
      }
      return { sessionContext: sections.join("\n\n"), workspaceHashes };
    } catch (error) {
      throw vibeRefusal(
        `Vibe could not restore OpenClaw session context. Use the openclaw runtime or compact the session before retrying. ${formatErrorMessage(error)}`,
      );
    }
  }

  async function runAttempt(
    params: AgentHarnessAttemptParamsV2,
  ): Promise<AgentHarnessAttemptResult> {
    const operation = queue.enqueue(params.sessionId, async () => {
      if (disposed) {
        throw new Error("Vibe harness has been disposed.");
      }
      params.hostCapabilities.assertActive();
      params.abortSignal?.throwIfAborted();
      if (params.sandbox || params.requireWorkspaceOnly) {
        throw vibeRefusal(
          "Vibe cannot enforce this OpenClaw sandbox or workspace-only policy. Select the openclaw runtime for this session.",
        );
      }
      const target = params.sessionTarget;
      if (!target?.sessionId || !target.sessionKey || !target.storePath) {
        throw new Error("Vibe requires an exact OpenClaw transcript target.");
      }
      const transcriptTarget = {
        ...target,
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        storePath: target.storePath,
      };
      let apiKey = params.resolvedApiKey;
      if (!apiKey && params.authProfileId) {
        const auth = await resolveApiKeyForProvider({
          provider: "mistral",
          profileId: params.authProfileId,
          lockedProfile: true,
          store: params.authProfileStore,
          cfg: params.config,
          agentDir: params.agentDir,
          signal: params.abortSignal,
        });
        if (!auth.apiKey) {
          throw vibeRefusal("The selected mistral auth profile has no API key usable by Vibe.");
        }
        apiKey = auth.apiKey;
      }
      apiKey ??= process.env.MISTRAL_API_KEY?.trim() || undefined;
      params.hostCapabilities.assertActive();
      const workspace = await realpath(params.workspaceDir);
      const { sessionAgentId } = resolveSessionAgentIdsStrict({
        sessionKey: params.sessionKey,
        config: params.config,
        agentId: params.agentId,
      });
      const { readOnly, approvalPolicy } = managed
        ? { readOnly: false, approvalPolicy: "ask" as const }
        : await resolvePolicy(params, sessionAgentId);
      params.hostCapabilities.assertActive();
      const hookContext = {
        runId: params.runId,
        config: params.config,
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        workspaceDir: params.workspaceDir,
        modelProviderId: params.provider,
        modelId: params.modelId,
        trigger: params.trigger,
        inputProvenance: params.inputProvenance,
        requesterDeviceId: params.approvalReviewerDeviceId,
        ...buildAgentHookContextChannelFields(params),
        channelContext: params.channelContext,
        memoryAudience: params.memoryAudience,
        readOnly: readOnly || params.hostCapabilities.readOnly !== false,
        contextTokenBudget:
          params.contextWindowInfo?.tokens ??
          params.contextTokenBudget ??
          params.model.contextWindow,
        contextWindowSource: params.contextWindowInfo?.source,
        contextWindowReferenceTokens: params.contextWindowInfo?.referenceTokens,
      };
      const foregroundPromptContext = buildEmbeddedForegroundPromptContext(
        { ...params, agentId: sessionAgentId },
        params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId),
      );
      params.hostCapabilities.prepareContinuationRetryCount?.({ cwd: workspace });

      const bound = params.hostCapabilities.bindModelExecution?.({
        provider: "mistral",
        model: params.modelId,
      });
      const cancellation = new AbortController();
      const signal = AbortSignal.any([
        cancellation.signal,
        ...(bound ? [bound.signal] : []),
        ...(params.abortSignal ? [params.abortSignal] : []),
      ]);
      const cleanups: Array<(reason: string) => Promise<void>> = [];
      const assertCurrent = () => {
        params.hostCapabilities.assertActive();
        bound?.assertCurrent();
        signal.throwIfAborted();
      };
      let open: OpenSession | undefined;
      let turnId: string | undefined;
      let attemptUsage: NormalizedUsage | undefined;
      let contextTokens: number | undefined;
      let yieldState:
        | {
            message: string;
            acknowledgment?: string;
            messageWaitRegistered?: boolean;
            execWakeArmed?: boolean;
          }
        | undefined;
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let failure: unknown;
      let abortPromise: Promise<void> | undefined;
      let activeAttachment: ReturnType<typeof setActiveEmbeddedRun> | undefined;

      const terminalTurns = new Map<string, Record<string, unknown>>();
      let tools: VibeToolSurface | undefined;
      const startedAtMs = params.startedAtMs ?? Date.now();
      const lifecycle = createAgentHarnessAttemptLifecycle({
        attempt: params,
        backend: "vibe",
        startedAtMs,
        state: { lifecycleStarted: false, lifecycleTerminalEmitted: false },
        emitEvent: (event) =>
          emitAgentHarnessAttemptEvent(params, event, { label: "Vibe", log: embeddedAgentLog }),
      });
      const { promise: ended, resolve: resolveEnd } =
        Promise.withResolvers<Record<string, unknown>>();
      const stop = async () => {
        if (!open || !turnId || settled) {
          return;
        }
        const session = open;
        abortPromise ??= (async () => {
          const close = () =>
            void session.server.close(session.recoverStop).catch(reportCleanupError);
          const forceClose = setTimeout(close, interruptGraceMs);
          forceClose.unref();
          void session.server.channel
            .request("turn/interrupt", { sessionId: session.vibeSessionId, expectedTurnId: turnId })
            .catch(close);
          await Promise.race([ended, session.server.channel.closed]);
          clearTimeout(forceClose);
        })();
        await abortPromise;
      };
      const onAbort = () => {
        aborted = true;
        void stop();
      };
      const abort = async () => {
        cancellation.abort();
        await abortPromise;
      };
      const timer =
        params.timeoutMs < MAX_TIMER_TIMEOUT_MS
          ? setTimeout(() => {
              timedOut = true;
              params.onAttemptTimeout?.(new Error("Vibe turn timed out"));
              cancellation.abort();
            }, params.timeoutMs)
          : undefined;
      timer?.unref();
      signal.addEventListener("abort", onAbort, { once: true });

      const projection = projectVibeTurn(
        params,
        () => turnId,
        transcriptTarget,
        () => open?.vibeSessionId,
      );
      const steer = async (
        text: string,
        injection: Parameters<ActiveRunInjection["queueMessage"]>[1],
        assertInjection: () => void,
        prepareCurrent?: () => Promise<void>,
      ) => {
        try {
          if (!open || !turnId || settled || signal.aborted) {
            throw new Error("Vibe is not accepting input for this turn");
          }
          assertCurrent();
          if (!prepareCurrent) {
            assertInjection();
          }
          const prepared = await detectAndLoadAgentHarnessPromptImages({
            prompt: text,
            workspaceDir: workspace,
            agentWorkspaceDir: params.workspaceDir,
            model: params.model,
            config: params.config,
            agentId: sessionAgentId,
            existingImages: injection?.images,
            imageOrder: injection?.imageOrder,
            media: injection?.media,
            userTurnTranscriptRecorder: injection?.userTurnTranscriptRecorder,
          });
          if (prepared.failedMediaCount) {
            throw new Error("Vibe could not load an image for steering.");
          }
          await prepareCurrent?.();
          assertCurrent();
          assertInjection();
          if (settled) {
            throw new Error("Vibe is not accepting input for this turn");
          }
          const response = await open.server.channel.request(
            "turn/steer",
            {
              sessionId: open.vibeSessionId,
              expectedTurnId: turnId,
              message: vibeMessage(
                buildCurrentInboundPrompt({
                  prompt: text,
                  context: injection?.currentInboundContext,
                }),
                prepared.images,
              ),
            },
            signal,
          );
          if (response.accepted !== true) {
            throw new Error("Vibe did not accept the steering message.");
          }
          injection?.onQueueAccepted?.(true);
          const recorder = injection?.userTurnTranscriptRecorder;
          if (recorder) {
            recorder.markSentToProvider?.();
            try {
              await projection.persistSteer(async () => {
                await recorder.persistApproved();
                if (!recorder.hasPersisted()) {
                  throw new Error("Vibe steered input was not committed to its transcript");
                }
                const message = await recorder.resolveMessage();
                if (message) {
                  projection.messages.push(message);
                }
              });
            } catch (error) {
              return {
                transcriptCommit: "unconfirmed" as const,
                errorMessage: formatErrorMessage(error),
              };
            }
          }
          return undefined;
        } finally {
          injection?.onQueueSettled?.();
        }
      };
      const messageInjectionV2 = {
        version: 2 as const,
        isAvailable: () => Boolean(open && turnId) && !settled && !signal.aborted,
        queueMessage: (text, injection, assertInjection) => steer(text, injection, assertInjection),
        queueMessageAsync: (text, injection, preparation) =>
          steer(text, injection, preparation.assertCurrent, preparation.prepareCurrent),
      } satisfies ActiveRunInjection;
      const handle = {
        kind: "embedded" as const,
        runId: params.runId,
        startedAtMs: params.startedAtMs,
        toolAuthorityFingerprint: params.toolAuthorityFingerprint,
        queueMessage: async () => {
          throw new Error("Vibe requires guarded message injection.");
        },
        messageInjectionV2,
        supportsQueueMessageImages: params.model.input.includes("image"),
        supportsTranscriptCommitWait: true,
        isStreaming: () => Boolean(turnId) && !settled,
        isAborted: () => aborted,
        isCompacting: () => false,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
        cancel: () => cancellation.abort(),
        abort,
      };

      active.set(params.sessionId, abort);
      try {
        if (disposed) {
          cancellation.abort();
        }
        assertCurrent();
        activeAttachment = setActiveEmbeddedRun(
          params.sessionId,
          handle,
          params.sessionKey,
          params.sessionFile,
          sessionAgentId,
        );
        tools = await buildVibeToolSurface(
          params,
          signal,
          assertCurrent,
          (cleanup) => {
            cleanups.push(cleanup);
          },
          managed,
          (message, acknowledgment, messageWaitRegistered, yieldOptions) => {
            assertCurrent();
            yieldState ??= {
              message,
              acknowledgment,
              messageWaitRegistered,
              execWakeArmed: yieldOptions?.execWakeArmed,
            };
          },
        );
        const identity = apiKey ? sha256(apiKey) : "vibe-login";
        assertCurrent();
        const guidance = params.runtimePlan?.prompt.formatModelProfileInstructions?.("");
        const compatibilityFor = (model: string) =>
          JSON.stringify([
            ...(managed ? ["managed"] : []),
            workspace,
            model,
            approvalPolicy,
            identity,
            ...(guidance ? [sha256(guidance)] : []),
          ]);
        const compatibility = compatibilityFor(params.modelId);
        const scope = JSON.stringify([
          sessionAgentId,
          params.agentDir,
          params.authProfileId,
          approvalPolicy,
          readOnly,
        ]);
        const key = JSON.stringify([
          scope,
          compatibilityFor(""),
          tools.nativeSearch,
          sha256(JSON.stringify(tools.definitions)),
        ]);
        const stored = await options.sessionStore.lookup(params.sessionId);
        const resumable =
          stored?.compatibility === compatibilityFor(stored?.modelId ?? params.modelId) &&
          !params.initialReplayState?.replayInvalid;

        const opened = await openSession({
          sessionId: params.sessionId,
          apiKey,
          key,
          scope,
          definitions: tools.definitions,
          nativeSearch: tools.nativeSearch,
          workspace,
          modelId: params.modelId,
          approvalPolicy,
          resumeId: resumable ? stored?.sessionId : undefined,
          signal,
        });
        const session = opened.open;
        open = session;
        if (!opened.fresh && stored?.modelId && stored.modelId !== params.modelId) {
          const result = await session.server.channel.request(
            "config/model/write",
            {
              sessionId: session.vibeSessionId,
              modelAlias: params.modelId,
              sessionOnly: true,
            },
            signal,
          );
          const config = isRecord(result.runtime) ? result.runtime.config : undefined;
          if (
            result.rejected ||
            !isRecord(config) ||
            !isRecord(config.activeModel) ||
            config.activeModel.alias !== params.modelId
          ) {
            throw vibeRefusal("Vibe could not switch to the requested model.");
          }
        }
        if (params.thinkLevel) {
          await applyThinking(session, params.thinkLevel, signal);
        }
        session.attempt = {
          tools,
          afterTool: () => {
            if (yieldState) {
              void stop();
            }
          },
          approve: createApprovalHandler(params, managed || readOnly, signal, assertCurrent),
          onNotification: (method, event) => {
            if (
              method === "session/statsUpdated" &&
              event.sessionId === session.vibeSessionId &&
              isRecord(event.stats)
            ) {
              contextTokens = tokenCount(event.contextWindow) || contextTokens;
              const update = readTurnUsage(event.stats, session.counters, attemptUsage);
              if (!update) {
                return;
              }
              session.counters = update.counters;
              attemptUsage = update.usage;
              const { outputDelta } = update;
              if (outputDelta && !signal.aborted) {
                try {
                  params.hostCapabilities.reportOutputTokens?.(outputDelta);
                } catch (error) {
                  failure = error;
                  cancellation.abort();
                }
              }
              return;
            }
            projection.handle(method, event);
            const turn = isRecord(event.turn) ? event.turn : undefined;
            if (
              method.startsWith("turn/") &&
              turn &&
              typeof turn.id === "string" &&
              TERMINAL_TURN.has(String(turn.status))
            ) {
              if (turnId === undefined) {
                terminalTurns.set(turn.id, turn);
              } else if (turn.id === turnId) {
                resolveEnd(turn);
              }
            }
          },
        };
        assertCurrent();
        const recorder = params.userTurnTranscriptRecorder;
        const agentId = transcriptTarget.agentId ?? sessionAgentId;
        const readHistory = async () => {
          const retained = await SessionManager.openModelContextAsync(
            { ...transcriptTarget, agentId },
            {
              admission: recorder?.getAdmissionReceipt(),
              signal,
              limits: resolveAgentHarnessHistoryLimits(),
            },
          );
          assertCurrent();
          return retained.buildSessionContext().messages;
        };
        const history = opened.fresh ? await readHistory() : undefined;
        const { sessionContext, workspaceHashes } = await buildSessionContext(
          params,
          history,
          agentId,
          tools.definitions,
          opened.fresh ? undefined : stored?.workspaceHashes,
        );
        assertCurrent();
        await recorder?.persistApproved();
        assertCurrent();
        const currentUserMessage = await recorder?.resolveMessage();
        assertCurrent();
        if (currentUserMessage && recorder?.hasPersisted()) {
          projection.messages.push(currentUserMessage);
        }
        const toolNames = tools.definitions.map((tool) => tool.name);
        const { prompt, developerInstructions } = await resolveAgentHarnessBeforePromptBuildResult({
          prompt: params.prompt,
          currentUserMessage: currentUserMessage ?? params.prompt,
          currentInboundContext: params.currentInboundContext,
          messages: history ?? readHistory,
          ctx: hookContext,
          bootstrapContextRunKind: params.bootstrapContextRunKind,
          toolAuthority: {
            fingerprint: params.toolAuthorityFingerprint,
            activeToolNames: () => toolNames,
            assertActive: assertCurrent,
          },
          developerInstructions: {
            build: ({ hasToolRestrictions }) => {
              if (hasToolRestrictions) {
                throw vibeRefusal(
                  "Vibe cannot apply a prompt-hook tool restriction after session setup. Use the openclaw runtime.",
                );
              }
              return params.extraSystemPrompt;
            },
          },
        });
        assertCurrent();
        const context = [
          guidance && opened.fresh ? guidance : "",
          sessionContext,
          (params.config || recorder) &&
            buildTemporalContextText({
              userMessage: recorder?.message,
              configuredTimezone: params.config?.agents?.defaults?.userTimezone,
              sessionStatusAvailable: toolNames.includes("session_status"),
            }),
          developerInstructions ? `# OpenClaw turn instructions\n\n${developerInstructions}` : "",
        ].filter(Boolean);
        const text = context.length
          ? `${context.join("\n\n")}\n\n# Current user message\n\nEverything above is context. The user's message for this turn is:\n\n${prompt}`
          : prompt;
        lifecycle.emitExecutionPhaseOnce("context", { phase: "context_assembled" });
        const started = await open.server.channel.request(
          "turn/start",
          {
            sessionId: open.vibeSessionId,
            message: vibeMessage(text, params.images),
          },
          signal,
        );
        const startedTurn = isRecord(started.turn) ? started.turn : {};
        if (typeof startedTurn.id !== "string") {
          throw new Error("Vibe accepted the turn without a turn id.");
        }
        turnId = startedTurn.id;
        const finishedEarly = terminalTurns.get(turnId);
        terminalTurns.clear();
        if (finishedEarly) {
          resolveEnd(finishedEarly);
        }
        lifecycle.emitLifecycleStart({ provider: "mistral", model: params.modelId });
        lifecycle.emitExecutionPhaseOnce("accepted", { phase: "turn_accepted" });
        await options.sessionStore.register(params.sessionId, {
          sessionId: open.vibeSessionId,
          compatibility,
          modelId: params.modelId,
          workspaceHashes,
          compactKey: compactKey(workspace, params.modelId, apiKey, params.authProfileId, managed),
        });
        params.onExecutionStarted?.({ backend: "vibe" });
        if (yieldState) {
          void stop();
        }
        if (signal.aborted) {
          onAbort();
        }
        const turn = await Promise.race([
          ended,
          open.server.channel.closed.then((error) => ({
            status: "failed",
            error: { message: error.message },
          })),
        ]);
        settled = true;
        aborted ||= !yieldState && (turn.status === "cancelled" || turn.status === "interrupted");
        const error =
          turn.status === "failed" && !aborted ? turnError(turn, params.authProfileId) : undefined;
        await projection.flush(attemptUsage, aborted, error);
        if (error) {
          throw error;
        }
        if (yieldState && !aborted) {
          await appendSessionYieldContext({
            ...transcriptTarget,
            config: params.config,
            message: yieldState.message,
            assertCurrent,
          });
        }
        lifecycle.emitLifecycleTerminal({ phase: "end" });
        return await finish(yieldState ? [] : projection.texts, projection.lastToolError);
      } catch (error) {
        settled = true;
        if (signal.aborted && !failure) {
          aborted = true;
        } else {
          failure ??= error;
        }
        open?.server.channel.shutdown();
        lifecycle.emitLifecycleTerminal({
          phase: failure ? "error" : "end",
          ...(failure ? { error: failure } : {}),
        });
        return await finish([], undefined);
      } finally {
        await abortPromise?.catch(() => undefined);
        clearTimeout(timer);

        signal.removeEventListener("abort", onAbort);
        active.delete(params.sessionId);
        clearActiveEmbeddedRun(
          params.sessionId,
          handle,
          params.sessionKey,
          params.sessionFile,
          undefined,
          activeAttachment,
        );
        if (open) {
          open.attempt = undefined;
          if (failure || aborted) {
            await release(params.sessionId);
          } else {
            scheduleRelease(params.sessionId, open);
          }
        }
        await Promise.allSettled(cleanups.map((cleanup) => cleanup("attempt-finished")));
        bound?.release();
      }

      async function finish(
        texts: string[],
        nativeToolError: AgentHarnessAttemptResult["lastToolError"],
      ): Promise<AgentHarnessAttemptResult> {
        clearTimeout(timer);
        const failureMessage = failure ? `Mistral Vibe: ${formatErrorMessage(failure)}` : undefined;
        if (failureMessage) {
          options.logger?.warn(failureMessage);
        }
        const interruption = timedOut
          ? { kind: "timeout" as const, phase: "prompt" as const, source: "runtime" as const }
          : aborted
            ? { kind: "aborted" as const, source: "external" as const }
            : { kind: "ok" as const };
        const terminal = failureMessage
          ? agentHarnessAttemptTerminal.setFailure(interruption, {
              source: "prompt",
              error: new Error(failureMessage, { cause: failure }),
            })
          : interruption;
        const { messages, finalKey } = projection;
        const outputCount = messages.filter((message) => message.role !== "user").length;
        const lastAssistant = messages.findLast((message) => message.role === "assistant");
        const clientCalls = new Set(tools?.toolMetas.map((meta) => meta.toolCallId));
        const toolMetas = [
          ...(tools?.toolMetas ?? []),
          ...messages
            .filter((message) => message.role === "toolResult")
            .filter((message) => !clientCalls.has(message.toolCallId))
            .map((message) => ({ toolName: message.toolName, isError: message.isError })),
        ];
        const delivery = tools?.delivery;
        const agentEnd = {
          event: {
            runId: params.runId,
            messages,
            success: terminal.kind === "ok",
            error: failureMessage ?? (timedOut ? "Vibe turn timed out." : undefined),
            durationMs: Date.now() - startedAtMs,
          },
          ctx: {
            ...hookContext,
            foregroundPromptContext,
            toolNames: tools?.definitions.map((tool) => tool.name) ?? [],
            compacted: false,
          },
          completedTurnSource:
            terminal.kind === "ok" && projection.finalEntryId
              ? {
                  ...transcriptTarget,
                  agentId: transcriptTarget.agentId ?? sessionAgentId,
                  entryId: projection.finalEntryId,
                }
              : undefined,
        };
        const dispatch =
          params.messageChannel || params.messageProvider
            ? runAgentEndSideEffectsAsync
            : awaitAgentEndSideEffects;
        await dispatch(agentEnd).catch((error: unknown) =>
          embeddedAgentLog.warn(`Vibe agent_end failed: ${formatErrorMessage(error)}`),
        );
        return {
          terminal,
          attemptUsage,
          ...(contextTokens ? { contextTokens, contextTokensSource: "runtime" as const } : {}),
          assistantTexts: texts.length ? [texts.join("\n\n")] : [],
          messagesSnapshot: messages,
          lastAssistant,
          currentAttemptAssistant: lastAssistant,
          currentAttemptCompletedAssistant: failure || aborted ? undefined : lastAssistant,
          assistantTranscriptOwned: finalKey !== undefined,
          assistantTranscriptIdempotencyKey: finalKey,
          toolMetas,
          lastToolError: tools?.lastToolError ?? nativeToolError,
          cloudCodeAssistFormatError: false,
          didSendViaMessagingTool: delivery?.didSendViaMessagingTool ?? false,
          messagingToolSentTexts: delivery?.messagingToolSentTexts ?? [],
          messagingToolSentTargets: delivery?.messagingToolSentTargets ?? [],
          messagingToolSentMediaUrls: delivery?.messagingToolSentMediaUrls ?? [],
          ...(delivery?.messagingToolSourceReplyPayloads?.length
            ? { messagingToolSourceReplyPayloads: delivery.messagingToolSourceReplyPayloads }
            : {}),
          ...(delivery?.toolMediaUrls?.length ? { toolMediaUrls: delivery.toolMediaUrls } : {}),
          ...(delivery?.didDeliverSourceReplyViaMessageTool
            ? { didDeliverSourceReplyViaMessageTool: true }
            : {}),
          ...(delivery?.sourceReplyDelivered ? { sourceReplyDelivered: true } : {}),
          ...(delivery?.toolTrustedLocalMedia ? { toolTrustedLocalMedia: true } : {}),
          ...(tools?.runtimeFacts.acceptedSessionSpawns?.length
            ? { acceptedSessionSpawns: tools.runtimeFacts.acceptedSessionSpawns }
            : {}),
          itemLifecycle: {
            activeCount: 0,
            completedCount: outputCount,
            startedCount: outputCount,
          },
          sessionIdUsed: params.sessionId,
          sessionFileUsed: params.sessionFile,
          yieldDetected: terminal.kind === "ok" && Boolean(yieldState),
          ...(terminal.kind === "ok" && yieldState
            ? {
                yieldAcknowledgment: yieldState.acknowledgment,
                yieldMessageWaitRegistered: yieldState.messageWaitRegistered,
                yieldExecWakeArmed: yieldState.execWakeArmed,
              }
            : {}),
          replayMetadata: {
            replaySafe:
              !failure && !params.initialReplayState?.replayInvalid && toolMetas.length === 0,
            hadPotentialSideEffects:
              params.initialReplayState?.hadPotentialSideEffects === true || toolMetas.length > 0,
          },
        };
      }
    });
    return track(operation);
  }

  async function runSideQuestion(params: AgentHarnessSideQuestionParamsV2) {
    const { sessionId, sessionKey, storePath, agentId, hostCapabilities, opts } = params;
    hostCapabilities.assertActive();
    if (
      disposed ||
      params.sandbox ||
      !params.workspaceDir ||
      !sessionKey ||
      !agentId ||
      !storePath ||
      params.images?.length
    ) {
      throw vibeRefusal(
        "Vibe side questions require an existing, unsandboxed Vibe chat and text only.",
      );
    }
    const workspace = await realpath(params.workspaceDir);
    const apiKey =
      params.preparedRuntimeAuth.resolvedApiKey ??
      (process.env.MISTRAL_API_KEY?.trim() || undefined);
    const signal = opts?.abortSignal;
    const binding = await options.sessionStore.lookup(sessionId);
    hostCapabilities.assertActive();
    if (
      !binding ||
      binding.compactKey !==
        compactKey(workspace, params.model, apiKey, params.authProfileId, managed)
    ) {
      throw vibeRefusal("Send a message in this Vibe chat before asking a side question.");
    }
    const retained = await SessionManager.openModelContextAsync(
      { sessionId, sessionKey, storePath, agentId },
      { signal, limits: resolveAgentHarnessHistoryLimits() },
    );
    const previous: Array<{ question: string; answer: string }> = [];
    for (const { role, text } of conversationText(retained.buildSessionContext().messages)) {
      if (role === "user") {
        previous.push({ question: text, answer: "" });
      } else {
        const last = previous.at(-1);
        if (last) {
          last.answer = last.answer ? last.answer + "\n" + text : text;
        }
      }
    }
    hostCapabilities.assertActive();
    const requestId = randomUUID();
    const { open } = await openSession({
      sessionId: requestId,
      workspace,
      apiKey,
      modelId: params.model,
      key: "side",
      scope:
        sessions.get(sessionId)?.scope ?? JSON.stringify(["side", agentId, params.authProfileId]),
      ephemeral: true,
      definitions: [],
      nativeSearch: false,
      approvalPolicy: "ask",
      signal,
    });
    let progress = Promise.resolve();
    try {
      hostCapabilities.assertActive();
      open.server.channel.onNotification = (method, event) => {
        const { text } = event;
        if (
          method === "session/sideQuestion/delta" &&
          event.requestId === requestId &&
          event.sessionId === open.vibeSessionId &&
          typeof text === "string"
        ) {
          progress = progress
            .then(async () => {
              hostCapabilities.assertActive();
              signal?.throwIfAborted();
              await opts?.onPartialReply?.({ text, replace: true });
            })
            .catch(() => undefined);
        }
      };
      const { answer } = await open.server.channel.request(
        "session/sideQuestion",
        {
          sessionId: open.vibeSessionId,
          question: params.question,
          requestId,
          previous: previous.slice(-10),
        },
        signal,
      );
      await progress;
      hostCapabilities.assertActive();
      signal?.throwIfAborted();
      if (typeof answer !== "string" || !answer.trim()) {
        throw new Error("Vibe returned no side answer.");
      }
      return { text: answer };
    } finally {
      await open.server.close();
    }
  }

  async function compact(
    params: AgentHarnessCompactParams &
      Partial<Pick<AgentHarnessCompactParams<2>, "hostCapabilities">>,
  ): Promise<AgentHarnessCompactResult> {
    const { sessionId, hostCapabilities } = params;
    if (!sessionId || !hostCapabilities || disposed) {
      return { ok: false, compacted: false, reason: "missing-required-params" };
    }
    const operation = queue.enqueue(sessionId, async () => {
      hostCapabilities.assertActive();
      params.abortSignal?.throwIfAborted();
      const existing = sessions.get(sessionId);
      const workspace = await realpath(params.workspaceDir);
      const apiKey = params.resolvedApiKey ?? (process.env.MISTRAL_API_KEY?.trim() || undefined);
      const binding = await options.sessionStore.lookup(sessionId);
      if (
        disposed ||
        !params.model ||
        !binding?.sessionId ||
        binding.compactKey !==
          compactKey(workspace, params.model, apiKey, params.authProfileId, managed) ||
        (existing && existing.vibeSessionId !== binding.sessionId)
      ) {
        return { ok: false, compacted: false, reason: "missing_thread_binding" };
      }
      const ctx = {
        runId: params.runId,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionId,
        workspaceDir: workspace,
        modelProviderId: params.provider,
        modelId: params.model,
        trigger: params.trigger,
        ...buildAgentHookContextChannelFields(params),
      };
      const timeout = AbortSignal.timeout(resolveCompactionTimeoutMs(params.config));
      const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, timeout]) : timeout;
      hostCapabilities.assertActive();
      const warm = existing?.server.channel.isOpen() ? existing : undefined;
      const open =
        warm ??
        (
          await openSession({
            sessionId,
            workspace,
            apiKey,
            modelId: params.model,
            key: "compact",
            scope: JSON.stringify(["compact", params.agentId, params.authProfileId]),
            resumeId: binding.sessionId,
            compactOnly: true,
            definitions: [],
            nativeSearch: false,
            approvalPolicy: "ask",
            signal,
          })
        ).open;
      clearTimeout(open.idle);
      open.server.setIdle(false);
      try {
        hostCapabilities.assertActive();
        await runAgentHarnessBeforeCompactionHook({ sessionFile: params.sessionFile, ctx });
        hostCapabilities.assertActive();
        const { summary, state } = await open.server.channel.request(
          "session/compact",
          {
            sessionId: open.vibeSessionId,
            extraInstructions: params.customInstructions ?? "",
          },
          signal,
        );
        hostCapabilities.assertActive();
        if (
          !isRecord(state) ||
          !isRecord(state.session) ||
          state.session.id !== open.vibeSessionId ||
          typeof summary !== "string" ||
          !summary.trim()
        ) {
          throw new Error("Vibe did not confirm compaction of this session.");
        }
        open.counters = usageCounters(state.session);
        await options.sessionStore.register(sessionId, { ...binding, workspaceHashes: undefined });
        await runAgentHarnessAfterCompactionHook({
          sessionFile: params.sessionFile,
          ctx,
          compactedCount: 0,
        });
        return {
          ok: true,
          compacted: true,
          compactionKind: "native-harness" as const,
          ...(params.currentTokenCount !== undefined
            ? {
                result: {
                  summary,
                  tokensBefore: params.currentTokenCount,
                  sessionId,
                  sessionFile: params.sessionFile,
                },
              }
            : {}),
        };
      } catch (error) {
        if (signal.aborted) {
          open.server.channel.shutdown();
        }
        throw error;
      } finally {
        if (warm) {
          scheduleRelease(sessionId, open);
        } else {
          await release(sessionId);
        }
      }
    });
    return track(operation);
  }

  return {
    id: "vibe",
    label: "Mistral Vibe",
    autoSelection: { providerIds: [] },
    authBootstrap: "harness",
    modelCatalogProviderIds: ["mistral"],
    async verifySetup(ctx) {
      ctx.assertCurrent();
      const entries = await readCatalog(ctx.signal);
      ctx.assertCurrent();
      if (!entries.some((entry) => entry.provider === ctx.provider && entry.id === ctx.modelId)) {
        throw new Error(`${ctx.provider}/${ctx.modelId} is not available on this Vibe plan.`);
      }
    },
    async loadModelCatalog({ config }) {
      if (hasConfiguredSecretInput(config.models?.providers?.mistral?.apiKey)) {
        try {
          await access(join(resolveStateDir(), "vibe", "login", "oidc_tokens.json"));
        } catch (error) {
          if (extractErrorCode(error) === "ENOENT") {
            return [];
          }
        }
      }
      return track(
        readCatalog(AbortSignal.any([catalogAbort.signal, AbortSignal.timeout(30_000)])),
      );
    },
    ...(managed
      ? { conversationToolPolicySupport: "exact" as const }
      : {
          executionEnvironment: "host-only" as const,
          conversationToolPolicyNativeTools: ["exec", "read", "write", "edit"],
        }),
    supports: (ctx) =>
      ctx.requestedRuntime === "vibe" &&
      ctx.provider === "mistral" &&
      ctx.modelProvider?.requestTransportOverrides !== "present" &&
      (ctx.modelProvider?.endpointOverrides !== "present" ||
        ctx.modelProvider.baseUrl?.replace(/\/+$/u, "") === "https://api.mistral.ai/v1")
        ? { supported: true, priority: 100 }
        : {
            supported: false,
            reason: "Vibe requires an explicit vibe runtime and Mistral's official API endpoint.",
          },
    runAttempt,
    runSideQuestion: (params) => track(runSideQuestion(params)),
    compact,
    async withSessionContextReset(params, run) {
      params.assertCurrent();
      await active.get(params.sessionId)?.();
      return queue.enqueue(params.sessionId, async () => {
        params.assertCurrent();
        let committed = false;
        const result = await run(
          createNativeSessionCommitFinalizer({
            commit: () => {
              committed = true;
            },
            rollback: () => undefined,
          }),
        );
        if (committed) {
          params.assertCurrent();
          await release(params.sessionId);
          await options.sessionStore.delete(params.sessionId);
        }
        return result;
      });
    },
    async reset(params) {
      const sessionId = params.sessionId;
      if (!sessionId) {
        return;
      }
      await active.get(sessionId)?.();
      await queue.enqueue(sessionId, async () => {
        await release(sessionId);
        await options.sessionStore.delete(sessionId);
      });
    },
    async dispose() {
      disposed = true;
      catalogAbort.abort();
      await Promise.allSettled([...active.values()].map((abort) => abort()));
      await Promise.allSettled(inFlight);
      await Promise.allSettled([...sessions.keys()].map((sessionId) => release(sessionId)));
    },
  };
}
