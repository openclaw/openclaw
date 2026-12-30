import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AcpxRuntime as BaseAcpxRuntime,
  decodeAcpxRuntimeHandleState,
  type AcpSessionRecord,
  type AcpAgentRegistry,
  type AcpPermissionHandler,
  type AcpRuntimeDoctorReport,
  type AcpRuntimeEvent,
  type AcpRuntimeOptions,
  type AcpProcessLaunch,
  type AcpProcessStarted,
  type AcpRuntimeStatus,
  type AcpRuntimeTurnResult,
} from "acpx/runtime";
import { logError } from "openclaw/plugin-sdk/logging-core";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import {
  asOptionalRecord,
  normalizeOptionalLowercaseString as normalizeAgentName,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCodeRegions, isInsideCode } from "openclaw/plugin-sdk/text-chunking";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  ACPX_STALE_HANDLE,
  AcpRuntimeError,
  type AcpRuntime,
  type AcpRuntimeCapabilities,
  type AcpRuntimeErrorCode,
} from "../runtime-api.js";
import { OPENCLAW_CODEX_CONFIG_ARG } from "./codex-adapter.js";
import {
  isClaudeAcpCommand,
  isCodexAcpCommand,
  isOpenClawBridgeCommand,
  resolveAgentCommand,
  splitCommandParts,
  withNpmPackagePrefix,
  type AcpxAgentCommand,
} from "./command-line.js";
import {
  ensureSessionWithModelRef,
  withAcpxSessionOptions,
  withOpenClawModelRef,
} from "./model-ref.js";
import {
  hasAgentWarning,
  resolveAcpPermissionRequest,
  type AcpTurnApprovals,
} from "./permission-approval.js";
import {
  ACPX_PROBE_LEASE_SESSION_KEY,
  hashAcpxProcessCommand,
  readAcpxProcessLeaseIdentity,
  withAcpxLeaseArgs,
  withoutAcpxLeaseArgs,
  type AcpxProcessLeaseStore,
} from "./process-lease.js";
import {
  cleanupOpenClawOwnedAcpxPendingLease,
  forceStopAcpxWorker,
  isOpenClawLeaseAwareAcpxProcessCommand,
  terminateChildAcpxProcessTree,
} from "./process-reaper.js";
import { AcpxGenerationRegistry } from "./runtime-generations.js";
import { AcpxRuntimeProbe } from "./runtime-probe.js";
import { prepareAcpxProcessCleanup } from "./runtime-process-cleanup.js";
import type { CompleteAcpRuntime, CompleteAcpRuntimeTurn } from "./runtime-proxy.js";
import {
  type AcpLoadedSessionRecord,
  type ResetAwareSessionStore,
  type AcpxLaunchLeaseContext,
  type AcpxGeneration,
  captureGenerationRecord,
  recordBelongsToBackendSession,
  acpxGenerationKey,
  type GenerationHandle,
  acpxOperationScope,
  readRecordAgentCommand,
  extractGeneratedWrapperPath,
  createResetAwareSessionStore,
} from "./runtime-session-store.js";
import {
  assertAcpxSessionOwnerLocator,
  resolveAcpxSessionResource,
  toAcpxResourceInput,
} from "./session-owner.js";

type BaseAcpxRuntimeTestOptions = ConstructorParameters<typeof BaseAcpxRuntime>[1];
type OpenClawAcpxRuntimeOptions = AcpRuntimeOptions & {
  getProbeAgent?: () => string | undefined;
  openclawLegacyBareSessionKeys?: ReadonlySet<string>;
  openclawWrapperRoot?: string;
  openclawGatewayInstanceId?: string;
  openclawProcessLeaseStore?: AcpxProcessLeaseStore;
  pluginToolsMcpBridgeEnabled?: boolean;
  openclawToolsMcpBridgeEnabled?: boolean;
};
type OpenClawRuntimeTurnInput = Parameters<NonNullable<AcpRuntime["startTurn"]>>[0] &
  Pick<Parameters<BaseAcpxRuntime["startTurn"]>[0], "onPermissionRequest" | "assertActive">;
type BridgeSession = {
  sessionKey: string;
  agentId?: string;
  native?: boolean;
  contained?: boolean;
  mcpServers?: readonly AcpxMcpServer[];
};
type OpenClawRuntimeEnsureInput = Parameters<CompleteAcpRuntime["ensureSession"]>[0] & {
  agentCommand?: string[];
  bridgeSession?: BridgeSession | null;
};
type OpenClawRuntimeHandle = Awaited<ReturnType<AcpRuntime["ensureSession"]>> & {
  bridgeSession?: BridgeSession | null;
};
type AcpxMcpServers = Extract<NonNullable<AcpRuntimeOptions["mcpServers"]>, unknown[]>;
type AcpxMcpServer = AcpxMcpServers[number];

const ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME = "openclaw-plugin-tools";
const ACPX_OPENCLAW_TOOLS_MCP_SERVER_NAME = "openclaw-tools";
const OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV = "OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY";
const ACPX_IDLE_WORKER_TIMEOUT_MS = 15 * 60_000;
const ACPX_MAX_IDLE_WORKERS = 4;
const ACPX_NATIVE_CANCEL_GRACE_MS = 10_000;
type AcpxHandleOperationSnapshot = Readonly<{
  generation: AcpxGeneration;
  record: AcpLoadedSessionRecord;
  command: AcpxAgentCommand | undefined;
}>;

const CODEX_WRAPPER_STDERR_LOG_PREFIX = "codex-acp-wrapper.stderr";
const CODEX_WRAPPER_ERROR_TAIL_MAX_CHARS = 6_000;
const AGY_COMPLETION_MARKER = "<!-- GOAL_COMPLETE -->";
const AGY_TURN_FAILURE_NOTICE =
  /^(?:failed to construct executor: .+|agent executor error: .+|[A-Z][A-Z_]* \(code \d{3}\): .+)$/;
const AGY_TURN_TEXT_TAIL_MAX_CHARS = 8_192;

// Classic Antigravity streams terminal executor failures as assistant text before a normal
// end_turn. Native chats handle these in harness-attempt.ts; background turns need the same
// standing failure signal so the parent does not see a completed run.
function findAntigravityTurnFailureNotice(text: string): string | undefined {
  const cleaned = text.replaceAll(AGY_COMPLETION_MARKER, "").trimEnd();
  const start = cleaned.lastIndexOf("\n⚠") + 1;
  if (cleaned[start] !== "⚠" || isInsideCode(start, findCodeRegions(cleaned))) {
    return undefined;
  }
  const body = cleaned.slice(start + 1).trim();
  return AGY_TURN_FAILURE_NOTICE.test(body) ? body : undefined;
}

function safeDiagnosticFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

function codexWrapperStderrLogFileName(leaseId: string): string {
  return `${CODEX_WRAPPER_STDERR_LOG_PREFIX}.${safeDiagnosticFilePart(leaseId)}.log`;
}

function compactDiagnosticText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isGenericInternalAcpErrorMessage(message: string): boolean {
  return message.trim() === "Internal error";
}

function isGenericInternalAcpError(error: unknown): error is Error {
  return error instanceof Error && isGenericInternalAcpErrorMessage(error.message);
}

async function readCodexWrapperStderrTail(params: {
  wrapperRoot: string | undefined;
  leaseId: string | undefined;
}): Promise<string> {
  if (!params.wrapperRoot || !params.leaseId) {
    return "";
  }
  try {
    const text = await fs.readFile(
      path.join(params.wrapperRoot, codexWrapperStderrLogFileName(params.leaseId)),
      "utf8",
    );
    return compactDiagnosticText(
      redactSensitiveText(sliceUtf16Safe(text, -CODEX_WRAPPER_ERROR_TAIL_MAX_CHARS)),
    );
  } catch {
    return "";
  }
}

const CODEX_ACP_AGENT_ID = "codex";
const CODEX_ACP_OPENCLAW_PREFIX = "openai/";
const CLAUDE_ACP_OPENCLAW_PREFIX = /^(?:anthropic|amazon-bedrock)\//i;
const CODEX_ACP_THINKING_ALIASES = new Map<string, string | undefined>([
  ["off", undefined],
  ["minimal", "low"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["x-high", "xhigh"],
  ["x_high", "xhigh"],
  ["extra-high", "xhigh"],
  ["extra_high", "xhigh"],
  ["extra high", "xhigh"],
  ["xhigh", "xhigh"],
]);

type CodexAcpModelOverride = {
  model?: string;
  reasoningEffort?: string;
};

type CodexAcpModelClassification =
  | { kind: "override"; override: CodexAcpModelOverride }
  | { kind: "unsupported"; thinkingOverride?: CodexAcpModelOverride };

function readAgentFromSessionKey(sessionKey: string | undefined): string | undefined {
  const normalized = sessionKey?.trim();
  if (!normalized) {
    return undefined;
  }
  const match = /^agent:(?<agent>[^:]+):/i.exec(normalized);
  return normalizeAgentName(match?.groups?.agent);
}

function readAgentFromHandle(handle: OpenClawRuntimeHandle): string | undefined {
  const decoded = decodeAcpxRuntimeHandleState(handle.runtimeSessionName);
  return normalizeAgentName(decoded?.agent) ?? readAgentFromSessionKey(handle.sessionKey);
}

function failUnsupportedCodexAcpModel(rawModel: string): never {
  throw new AcpRuntimeError(
    "ACP_INVALID_RUNTIME_OPTION",
    `Codex ACP model "${rawModel}" is not supported. Use openai/<model> or <model>/<reasoning-effort>.`,
  );
}

const WIRE_TIMEOUT_CONFIG_KEYS = new Set(["timeout", "timeout_seconds"]);

function assertSupportedRuntimeSessionMode(
  mode: unknown,
): asserts mode is "persistent" | "oneshot" {
  if (mode === "persistent" || mode === "oneshot") {
    return;
  }
  throw new AcpRuntimeError(
    "ACP_INVALID_RUNTIME_OPTION",
    `Unsupported ACP runtime session mode ${JSON.stringify(mode)}. Expected one of: persistent, oneshot.`,
  );
}

function failUnsupportedCodexAcpThinking(rawThinking: string): never {
  throw new AcpRuntimeError(
    "ACP_INVALID_RUNTIME_OPTION",
    `Codex ACP thinking level "${rawThinking}" is not supported. Use off, minimal, low, medium, high, or xhigh.`,
  );
}

function normalizeCodexAcpReasoningEffort(rawThinking: string | undefined): string | undefined {
  const normalized = rawThinking?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (!CODEX_ACP_THINKING_ALIASES.has(normalized)) {
    failUnsupportedCodexAcpThinking(rawThinking ?? "");
  }
  return CODEX_ACP_THINKING_ALIASES.get(normalized);
}

function isCodexAcpReasoningEffortAlias(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && CODEX_ACP_THINKING_ALIASES.has(normalized));
}

function classifyCodexAcpModelRequest(
  rawModel: string | undefined,
  rawThinking?: string,
): CodexAcpModelClassification {
  const raw = rawModel?.trim();
  const thinkingReasoningEffort = normalizeCodexAcpReasoningEffort(rawThinking);
  const thinkingOnlyOverride = thinkingReasoningEffort
    ? { reasoningEffort: thinkingReasoningEffort }
    : undefined;
  if (!raw) {
    return { kind: "override", override: thinkingOnlyOverride ?? {} };
  }

  let value = raw;
  let hadOpenAiQualifier = false;
  if (value.toLowerCase().startsWith(CODEX_ACP_OPENCLAW_PREFIX)) {
    value = value.slice(CODEX_ACP_OPENCLAW_PREFIX.length);
    hadOpenAiQualifier = true;
  }

  let model = value.trim();
  let modelReasoningEffort: string | undefined;
  const slashIndex = value.lastIndexOf("/");
  if (slashIndex >= 0 && isCodexAcpReasoningEffortAlias(value.slice(slashIndex + 1))) {
    modelReasoningEffort = normalizeCodexAcpReasoningEffort(value.slice(slashIndex + 1));
    model = value.slice(0, slashIndex).trim();
  }

  if (hadOpenAiQualifier && (!model || model.includes("/"))) {
    failUnsupportedCodexAcpModel(raw);
  }
  if (!model || model.includes("/")) {
    return thinkingOnlyOverride
      ? { kind: "unsupported", thinkingOverride: thinkingOnlyOverride }
      : { kind: "unsupported" };
  }

  const reasoningEffort = rawThinking?.trim() ? thinkingReasoningEffort : modelReasoningEffort;
  return {
    kind: "override",
    override: {
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
}

function withCodexSessionModel<T extends { model?: string }>(
  input: T,
  override: CodexAcpModelOverride | undefined,
): T {
  const next = { ...input };
  if (override?.model) {
    next.model = override.model;
  } else {
    delete next.model;
  }
  return next;
}

function normalizeClaudeAcpModelOverride(rawModel: string | undefined): string | undefined {
  const raw = rawModel?.trim();
  if (!raw) {
    return undefined;
  }
  const prefix = raw.match(CLAUDE_ACP_OPENCLAW_PREFIX);
  if (!prefix) {
    return raw;
  }
  return raw.slice(prefix[0].length).trim() || undefined;
}

function appendCodexAcpConfigOverrides(
  command: AcpxAgentCommand,
  override: CodexAcpModelOverride,
): AcpxAgentCommand {
  const config = {
    ...(override.model ? { model: override.model } : {}),
    ...(override.reasoningEffort ? { model_reasoning_effort: override.reasoningEffort } : {}),
  };
  if (Object.keys(config).length === 0) {
    return command;
  }
  return [...splitCommandParts(command), OPENCLAW_CODEX_CONFIG_ARG, JSON.stringify(config)];
}

function resolveBridgeSession(
  handle: BridgeSession & { bridgeSession?: BridgeSession | null },
): BridgeSession | null {
  return handle.bridgeSession === undefined ? handle : handle.bridgeSession;
}

function readBridgeSessionOverride(
  handle: BridgeSession & { bridgeSession?: BridgeSession | null },
): BridgeSession | null | undefined {
  return handle.bridgeSession;
}

function followTurnBackendSession(
  input: OpenClawRuntimeTurnInput,
  snapshot: AcpxHandleOperationSnapshot,
): ((record: AcpSessionRecord) => void) | undefined {
  const handle = input.handle;
  const { acpxRecordId, backendSessionId } = handle;
  if (!acpxRecordId || !backendSessionId || !snapshot.record) {
    return undefined;
  }
  const { createdAt, name } = snapshot.record;
  let sawPrepared = false;
  return (record) => {
    if (
      record.closed ||
      record.acpxRecordId !== acpxRecordId ||
      record.createdAt !== createdAt ||
      record.name !== name
    ) {
      return;
    }
    if (recordBelongsToBackendSession(record, backendSessionId)) {
      sawPrepared = true;
    } else if (
      sawPrepared &&
      record.lastRequestId === input.requestId &&
      record.acpSessionId &&
      handle.backendSessionId === backendSessionId
    ) {
      handle.backendSessionId = record.acpSessionId;
      handle.agentSessionId = record.agentSessionId;
    }
    if (
      record.lastRequestId === input.requestId &&
      recordBelongsToBackendSession(record, handle.backendSessionId)
    ) {
      handle.lastRequestId = record.lastRequestId.trim() || null;
    }
  };
}

export class AcpxRuntime implements CompleteAcpRuntime {
  readonly ownerAwareSessions = 1 as const;
  private readonly legacyBareSessionKeys: Set<string>;
  private readonly sessionStore: ResetAwareSessionStore;
  private readonly agentRegistry: AcpAgentRegistry;
  private readonly scopedAgentRegistry: AcpAgentRegistry;
  private readonly launchCommandScope = new AsyncLocalStorage<{
    agent: string;
    command: AcpxAgentCommand | undefined;
  }>();
  private readonly delegate: BaseAcpxRuntime;
  private readonly generationRegistry: AcpxGenerationRegistry;
  private readonly sessionScope = new AsyncLocalStorage<BridgeSession | null>();
  private readonly probe: AcpxRuntimeProbe;
  private readonly pluginToolsMcpBridgeEnabled: boolean;
  private readonly openclawToolsMcpBridgeEnabled: boolean;
  private readonly managedToolsMcpBridgeEnabled: boolean;
  private readonly wrapperRoot: string | undefined;
  private readonly gatewayInstanceId: string | undefined;
  private readonly processLeaseStore: AcpxProcessLeaseStore | undefined;
  private readonly launchLeaseScope = new AsyncLocalStorage<AcpxLaunchLeaseContext | undefined>();
  private readonly cwd: string;
  private readonly permissionMode: AcpRuntimeOptions["permissionMode"];
  private readonly idleWorkers = new Map<
    string,
    { handle: OpenClawRuntimeHandle; generation: AcpxGeneration; timer: NodeJS.Timeout }
  >();
  private readonly liveWorkers = new Map<number, AcpProcessStarted>();
  private readonly reapingWorkers = new Map<string, Promise<void>>();
  /** Sessions whose live agent still holds the servers of an earlier turn's grants. */
  private readonly turnToolAttachments = new Set<string>();
  private readonly exactResumeGenerations = new WeakSet<AcpxGeneration>();

  constructor(options: OpenClawAcpxRuntimeOptions, testOptions?: Record<string, unknown>) {
    this.legacyBareSessionKeys = new Set(options.openclawLegacyBareSessionKeys);
    this.wrapperRoot = options.openclawWrapperRoot;
    this.gatewayInstanceId = options.openclawGatewayInstanceId;
    this.processLeaseStore = options.openclawProcessLeaseStore;
    this.pluginToolsMcpBridgeEnabled = options.pluginToolsMcpBridgeEnabled === true;
    this.openclawToolsMcpBridgeEnabled = options.openclawToolsMcpBridgeEnabled === true;
    this.managedToolsMcpBridgeEnabled =
      this.pluginToolsMcpBridgeEnabled || this.openclawToolsMcpBridgeEnabled;
    this.cwd = options.cwd;
    this.permissionMode = options.permissionMode;
    this.sessionStore = createResetAwareSessionStore(options.sessionStore, {
      gatewayInstanceId: this.gatewayInstanceId,
      leaseStore: this.processLeaseStore,
      launchScope: this.launchLeaseScope,
      wrapperRoot: this.wrapperRoot,
    });
    const wrapperRoot = this.wrapperRoot;
    this.agentRegistry = wrapperRoot
      ? {
          resolve: (agentName) =>
            withNpmPackagePrefix(options.agentRegistry.resolve(agentName), wrapperRoot),
          list: () => options.agentRegistry.list(),
        }
      : options.agentRegistry;
    this.scopedAgentRegistry = {
      resolve: (agentName) => {
        const launch = this.launchCommandScope.getStore();
        return launch && launch.agent === normalizeAgentName(agentName) && launch.command
          ? launch.command
          : this.agentRegistry.resolve(agentName);
      },
      list: () => this.agentRegistry.list(),
    };
    const createBase = (overrides: Partial<Pick<AcpRuntimeOptions, "cwd" | "probeAgent">> = {}) =>
      new BaseAcpxRuntime(
        {
          ...options,
          ...overrides,
          sessionStore: this.sessionStore,
          agentRegistry: this.scopedAgentRegistry,
          sessionPermissions: (context) => {
            const permissions = options.sessionPermissions?.(context);
            const session = this.sessionScope.getStore();
            return {
              ...permissions,
              ...(session?.native ? { permissionMode: "approve-all" as const } : {}),
              ...(session === null || session?.native
                ? { onPermissionRequest: async () => ({ outcome: "cancel" as const }) }
                : {}),
            };
          },
          mcpServers: (context) => {
            const servers =
              typeof options.mcpServers === "function"
                ? options.mcpServers(context)
                : (options.mcpServers ?? []);
            if (isOpenClawBridgeCommand(context.agentArgv ?? context.agentCommand)) {
              return [];
            }
            const target = this.sessionScope.getStore();
            if (target === null) {
              return [];
            }
            if (target?.contained) {
              return [...(target.mcpServers ?? [])];
            }
            const replaced = new Set([
              ...(this.pluginToolsMcpBridgeEnabled ? [ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME] : []),
              ...(this.openclawToolsMcpBridgeEnabled ? [ACPX_OPENCLAW_TOOLS_MCP_SERVER_NAME] : []),
            ]);
            if (target?.mcpServers) {
              const configured = servers.filter((server) => !replaced.has(server.name));
              const collision = configured.find((server) =>
                target.mcpServers?.some((offered) => offered.name === server.name),
              );
              if (collision) {
                throw new AcpRuntimeError(
                  "ACP_SESSION_INIT_FAILED",
                  `The acpx mcpServers setting defines "${collision.name}", the name OpenClaw uses for this turn's tools. Rename that server in plugins.entries.acpx.config.mcpServers.`,
                );
              }
              return [...configured, ...target.mcpServers];
            }
            if (!this.managedToolsMcpBridgeEnabled) {
              return servers;
            }
            if (!target) {
              throw new AcpRuntimeError(
                "ACP_SESSION_INIT_FAILED",
                "ACP tool bridge has no session owner",
              );
            }
            if (!target.native) {
              // Each classic turn attaches these servers from its own grant.
              return servers.filter((server) => !replaced.has(server.name));
            }
            const sessionKey = target.sessionKey.trim();
            if (
              (!this.pluginToolsMcpBridgeEnabled && !this.openclawToolsMcpBridgeEnabled) ||
              !sessionKey ||
              !servers?.length
            ) {
              return servers;
            }
            let changed = false;
            const nextServers = servers.map((server): AcpxMcpServer => {
              const isManagedPluginTools =
                this.pluginToolsMcpBridgeEnabled &&
                server.name === ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME;
              const isManagedOpenClawTools =
                this.openclawToolsMcpBridgeEnabled &&
                server.name === ACPX_OPENCLAW_TOOLS_MCP_SERVER_NAME;
              if ((!isManagedPluginTools && !isManagedOpenClawTools) || !("command" in server)) {
                return server;
              }
              changed = true;
              const env = [
                ...server.env.filter(
                  (entry) => entry.name !== OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV,
                ),
                {
                  name: OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV,
                  value: sessionKey,
                },
              ];
              return {
                ...server,
                env,
                args: target.agentId
                  ? [...server.args, "--openclaw-agent-id", target.agentId]
                  : server.args,
              };
            });
            return changed ? nextServers : servers;
          },
          processLifecycle: {
            onBeforeSpawn: async (launch) => {
              await options.processLifecycle?.onBeforeSpawn?.(launch);
              await this.recordProcessLaunch(launch);
            },
            onSpawned: async (process) => {
              this.liveWorkers.set(process.pid, process);
              try {
                await this.recordProcessLaunch(process);
                await options.processLifecycle?.onSpawned?.(process);
              } catch (error) {
                this.forgetWorker(process);
                throw error;
              }
            },
            onSpawnFailed: options.processLifecycle?.onSpawnFailed,
            onExit: (process) => {
              this.forgetWorker(process);
              return options.processLifecycle?.onExit?.(process);
            },
          },
        },
        testOptions as BaseAcpxRuntimeTestOptions,
      );
    this.delegate = createBase();
    this.generationRegistry = new AcpxGenerationRegistry(
      this.sessionStore,
      this.delegate,
      createBase,
    );
    this.probe = new AcpxRuntimeProbe({
      getAgent: () =>
        normalizeAgentName(options.getProbeAgent?.() ?? options.probeAgent) ?? "codex",
      createRuntime: (probeAgent) => createBase({ probeAgent, cwd: this.wrapperRoot ?? this.cwd }),
      assertRunning: () => this.generationRegistry.assertRunning(),
      runWithLease: (agent, run) =>
        this.runWithLaunchLease({
          agent,
          sessionKey: ACPX_PROBE_LEASE_SESSION_KEY,
          command: resolveAgentCommand({ agentName: agent, agentRegistry: this.agentRegistry }),
          finalizeCompletedProbe: true,
          run,
        }),
    });
  }

  private async runInGeneration<T>(
    target: BridgeSession & { acpxRecordId?: string; bridgeSession?: BridgeSession | null },
    scope: { generation: AcpxGeneration; closeRecord?: AcpLoadedSessionRecord },
    run: () => Promise<T>,
  ): Promise<T> {
    const recordId = target.acpxRecordId ?? scope.generation.resource;
    const release = this.generationRegistry.retainGenerationOperation(
      scope.generation,
      recordId,
      target,
    );
    const idle = this.idleWorkers.get(recordId);
    this.cancelIdleReap(recordId);
    const reaping = this.reapingWorkers.get(recordId);
    try {
      if (reaping) {
        await reaping;
      }
      return await this.sessionScope.run(resolveBridgeSession(target), () =>
        acpxOperationScope.run(scope, run),
      );
    } finally {
      release();
      if (idle) {
        this.scheduleIdleReap(idle.handle, idle.generation);
      }
    }
  }

  private scheduleIdleReap(handle: OpenClawRuntimeHandle, generation: AcpxGeneration): void {
    const recordId = handle.acpxRecordId ?? generation.resource;
    if (
      this.generationRegistry.isStopping ||
      generation.retired ||
      generation.activeRecordOperations.has(recordId) ||
      decodeAcpxRuntimeHandleState(handle.runtimeSessionName)?.mode !== "persistent"
    ) {
      return;
    }
    this.cancelIdleReap(recordId);
    const timer = setTimeout(() => this.reapIdleWorker(recordId), ACPX_IDLE_WORKER_TIMEOUT_MS);
    timer.unref();
    this.idleWorkers.set(recordId, { handle, generation, timer });
    const oldest = this.idleWorkers.keys().next().value;
    if (this.idleWorkers.size > ACPX_MAX_IDLE_WORKERS && oldest) {
      this.reapIdleWorker(oldest);
    }
  }

  private cancelIdleReap(recordId: string): void {
    const idle = this.idleWorkers.get(recordId);
    if (idle) {
      clearTimeout(idle.timer);
      this.idleWorkers.delete(recordId);
    }
  }

  private reapIdleWorker(recordId: string): void {
    const idle = this.idleWorkers.get(recordId);
    this.cancelIdleReap(recordId);
    if (
      !idle ||
      this.generationRegistry.isStopping ||
      idle.generation.retired ||
      idle.generation.activeRecordOperations.has(recordId)
    ) {
      return;
    }
    const reap = this.stopIdleWorker(idle.handle, idle.generation)
      .catch(() => {})
      .finally(() => this.reapingWorkers.delete(recordId));
    this.reapingWorkers.set(recordId, reap);
  }

  private async stopIdleWorker(
    handle: OpenClawRuntimeHandle,
    generation: AcpxGeneration,
  ): Promise<void> {
    const { record } = await this.loadOperationSnapshotForHandle(handle, generation);
    const capabilities = record?.agentCapabilities;
    if (
      !record?.pid ||
      record.closed ||
      (!capabilities?.loadSession && !capabilities?.sessionCapabilities?.resume)
    ) {
      return;
    }
    await terminateChildAcpxProcessTree(record.pid);
  }

  private generationForHandle(handle: OpenClawRuntimeHandle): AcpxGeneration {
    const resource = assertAcpxSessionOwnerLocator(
      { ...handle, persistedHandle: handle },
      this.legacyBareSessionKeys,
    );
    const capturedGeneration = (handle as GenerationHandle)[acpxGenerationKey];
    return this.generationRegistry.fromCaptured(resource, capturedGeneration);
  }

  private async loadOperationSnapshotForHandle(
    handle: OpenClawRuntimeHandle,
    generation: AcpxGeneration,
    allowRetired = false,
  ): Promise<AcpxHandleOperationSnapshot> {
    const resource = generation.resource;
    const ownedRecord = generation.records.get(handle.acpxRecordId ?? resource);
    const record = allowRetired
      ? generation.retired
        ? ownedRecord
        : await this.sessionStore.loadForClose(handle.acpxRecordId ?? resource)
      : await acpxOperationScope.run({ generation }, () =>
          this.sessionStore.load(handle.acpxRecordId ?? resource),
        );
    if (allowRetired && record) {
      captureGenerationRecord(generation, record);
    }
    if (
      record &&
      ((handle.acpxRecordId && handle.acpxRecordId !== record.acpxRecordId) ||
        (handle.backendSessionId &&
          record.acpSessionId &&
          !recordBelongsToBackendSession(record, handle.backendSessionId)))
    ) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        "ACP handle no longer owns this runtime record.",
        { detailCode: ACPX_STALE_HANDLE },
      );
    }
    const command =
      readRecordAgentCommand(record) ??
      resolveAgentCommand({
        agentName: readAgentFromHandle(handle),
        agentRegistry: this.agentRegistry,
      });
    const identity = readAcpxProcessLeaseIdentity(command);
    if (identity && this.processLeaseStore && this.gatewayInstanceId && this.wrapperRoot) {
      const lease = await this.processLeaseStore.load(identity.leaseId);
      if (identity.gatewayInstanceId !== this.gatewayInstanceId) {
        throw new AcpRuntimeError(
          "ACP_TURN_FAILED",
          `ACPX process lease ${identity.leaseId} belongs to another gateway`,
        );
      }
      if (
        lease &&
        (lease.gatewayInstanceId !== identity.gatewayInstanceId ||
          lease.sessionKey !== resolveAcpxSessionResource(handle) ||
          lease.wrapperRoot !== this.wrapperRoot)
      ) {
        throw new AcpRuntimeError(
          "ACP_TURN_FAILED",
          `ACPX process lease ${identity.leaseId} belongs to another session`,
        );
      }
    }
    return { record, command, generation };
  }

  private async runWithOperationSnapshot<T>(
    handle: OpenClawRuntimeHandle,
    run: (snapshot: AcpxHandleOperationSnapshot) => Promise<T>,
  ): Promise<T> {
    const generation = this.generationForHandle(handle);
    return await this.runInGeneration(handle, { generation }, async () => {
      const snapshot = await this.loadOperationSnapshotForHandle(handle, generation);
      this.generationRegistry.assertCurrentGeneration(generation);
      return await run(snapshot);
    });
  }

  private resolveDelegateForOperationSnapshot(
    handle: OpenClawRuntimeHandle,
    snapshot: AcpxHandleOperationSnapshot,
  ): BaseAcpxRuntime {
    return this.generationRegistry.resolveDelegate(
      snapshot.generation,
      snapshot.generation.nativeTools ?? resolveBridgeSession(handle)?.native === true,
    );
  }

  private async readReusableSession(
    input: OpenClawRuntimeEnsureInput,
    command: AcpxAgentCommand | undefined,
  ): Promise<{ reusableCommand?: AcpxAgentCommand; resumeSessionId?: string } | undefined> {
    const { persistedHandle, sessionKey, resumeSessionId } = input;
    const oneShot = input.mode === "oneshot";
    const decoded =
      persistedHandle && decodeAcpxRuntimeHandleState(persistedHandle.runtimeSessionName);
    if (
      !command ||
      (oneShot &&
        (resumeSessionId ||
          persistedHandle?.backend !== "acpx" ||
          !persistedHandle.acpxRecordId ||
          decoded?.mode !== "oneshot" ||
          decoded.name !== sessionKey ||
          decoded.acpxRecordId !== persistedHandle.acpxRecordId ||
          decoded.agent !== normalizeAgentName(input.agent)))
    ) {
      return undefined;
    }
    const recordId = oneShot ? persistedHandle?.acpxRecordId : sessionKey;
    if (!recordId) {
      return undefined;
    }
    const record = await this.sessionStore.load(recordId);
    if (!record || record.acpx?.reset_on_next_ensure === true) {
      return undefined;
    }
    if (
      oneShot &&
      (record.acpxRecordId !== recordId ||
        record.name !== sessionKey ||
        !recordBelongsToBackendSession(
          record,
          persistedHandle?.backendSessionId ?? decoded?.backendSessionId,
        ) ||
        (!record.agentCapabilities?.loadSession &&
          !record.agentCapabilities?.sessionCapabilities?.resume))
    ) {
      return undefined;
    }
    const recordCwd = record.cwd?.trim();
    const recordCommand = readRecordAgentCommand(record);
    if (
      !recordCwd ||
      !recordCommand ||
      path.resolve(recordCwd) !== path.resolve(input.cwd?.trim() || this.cwd) ||
      (!oneShot && resumeSessionId && !recordBelongsToBackendSession(record, resumeSessionId))
    ) {
      return undefined;
    }
    const lease = readAcpxProcessLeaseIdentity(recordCommand);
    const ownLease = !lease || lease.gatewayInstanceId === this.gatewayInstanceId;
    if (!oneShot && !ownLease) {
      return undefined;
    }
    const expectedCommand = lease
      ? withAcpxLeaseArgs({
          command,
          leaseId: lease.leaseId,
          gatewayInstanceId: lease.gatewayInstanceId,
        })
      : command;
    if (!isDeepStrictEqual(splitCommandParts(recordCommand), splitCommandParts(expectedCommand))) {
      return undefined;
    }
    return {
      reusableCommand: ownLease ? recordCommand : undefined,
      resumeSessionId: oneShot ? record.acpSessionId : undefined,
    };
  }

  private async runWithLaunchLease<T>(params: {
    agent: string;
    sessionKey: string;
    command: AcpxAgentCommand | undefined;
    reusableCommand?: AcpxAgentCommand;
    finalizeCompletedProbe?: boolean;
    run: () => Promise<T>;
  }): Promise<T> {
    if (
      !params.command ||
      !this.wrapperRoot ||
      !this.gatewayInstanceId ||
      !this.processLeaseStore ||
      !isOpenClawLeaseAwareAcpxProcessCommand({
        command: params.command,
        wrapperRoot: this.wrapperRoot,
      })
    ) {
      return await this.launchCommandScope.run(
        {
          agent: normalizeAgentName(params.agent) ?? params.agent,
          command: params.reusableCommand ?? params.command,
        },
        params.run,
      );
    }
    const reusableIdentity = readAcpxProcessLeaseIdentity(params.reusableCommand);
    const canReuseLeaseIdentity = reusableIdentity?.gatewayInstanceId === this.gatewayInstanceId;
    const leaseId = canReuseLeaseIdentity
      ? reusableIdentity.leaseId
      : params.finalizeCompletedProbe
        ? `probe-${hashAcpxProcessCommand(
            `${this.gatewayInstanceId}\0${extractGeneratedWrapperPath(params.command)}`,
          )}`
        : randomUUID();
    const leasedCommand = withAcpxLeaseArgs({
      command: params.command,
      leaseId,
      gatewayInstanceId: this.gatewayInstanceId,
    });
    const launch: AcpxLaunchLeaseContext = {
      leaseId,
      gatewayInstanceId: this.gatewayInstanceId,
      sessionKey: params.sessionKey,
      wrapperRoot: this.wrapperRoot,
      resolvedCommand: params.reusableCommand ?? leasedCommand,
      leasedCommand,
    };
    const result = await this.launchLeaseScope.run(launch, () =>
      this.launchCommandScope.run(
        {
          agent: normalizeAgentName(params.agent) ?? params.agent,
          command: launch.resolvedCommand,
        },
        params.run,
      ),
    );
    if (params.finalizeCompletedProbe) {
      await cleanupOpenClawOwnedAcpxPendingLease({
        leaseId,
        gatewayInstanceId: launch.gatewayInstanceId,
        wrapperRoot: launch.wrapperRoot,
        wrapperPath: extractGeneratedWrapperPath(leasedCommand),
      });
    }
    return result;
  }

  private forgetWorker(process: AcpProcessStarted): void {
    if (this.liveWorkers.get(process.pid)?.launchId === process.launchId) {
      this.liveWorkers.delete(process.pid);
    }
  }

  private async recordProcessLaunch(process: AcpProcessLaunch | AcpProcessStarted): Promise<void> {
    const command = [process.command, ...process.args];
    const identity = readAcpxProcessLeaseIdentity(command);
    if (!identity || !this.processLeaseStore || !this.wrapperRoot) {
      return;
    }
    const sessionKey =
      process.scope.kind === "runtime-session"
        ? process.scope.sessionKey
        : ACPX_PROBE_LEASE_SESSION_KEY;
    const existing = await this.processLeaseStore.load(identity.leaseId);
    if (
      identity.gatewayInstanceId !== this.gatewayInstanceId ||
      (existing &&
        (existing.gatewayInstanceId !== identity.gatewayInstanceId ||
          existing.sessionKey !== sessionKey ||
          existing.wrapperRoot !== this.wrapperRoot))
    ) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        "ACP process lease belongs to another owner",
      );
    }
    if (!isOpenClawLeaseAwareAcpxProcessCommand({ command, wrapperRoot: this.wrapperRoot })) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        "ACP process lease has no owned wrapper",
      );
    }
    await this.processLeaseStore.save({
      ...identity,
      sessionKey,
      wrapperRoot: this.wrapperRoot,
      wrapperPath: extractGeneratedWrapperPath(command),
      rootPid: "pid" in process ? process.pid : 0,
      commandHash: hashAcpxProcessCommand(command),
      startedAt: "startedAt" in process ? Date.parse(process.startedAt) : Date.now(),
      state: "open",
    });
  }

  private async withCodexWrapperDiagnostics<T>(params: {
    command: AcpxAgentCommand | undefined;
    fallbackCode: AcpRuntimeErrorCode;
    handle?: OpenClawRuntimeHandle;
    run: () => Promise<T>;
  }): Promise<T> {
    try {
      return await params.run();
    } catch (error) {
      if (!isCodexAcpCommand(params.command) || !isGenericInternalAcpError(error)) {
        throw error;
      }
      const stderrTail = params.handle
        ? await this.readCodexTurnFailureStderr({ handle: params.handle })
        : await readCodexWrapperStderrTail({
            wrapperRoot: this.wrapperRoot,
            leaseId: this.launchLeaseScope.getStore()?.leaseId,
          });
      if (!stderrTail) {
        throw error;
      }
      throw new AcpRuntimeError(params.fallbackCode, `Internal error: ${stderrTail}`, {
        cause: error,
      });
    }
  }

  private async readCodexTurnFailureStderr(params: {
    handle: OpenClawRuntimeHandle;
  }): Promise<string> {
    const record = await this.sessionStore.load(
      params.handle.acpxRecordId ?? resolveAcpxSessionResource(params.handle),
    );
    return readCodexWrapperStderrTail({
      wrapperRoot: this.wrapperRoot,
      leaseId: record?.openclawLeaseId,
    });
  }

  async findSession(
    input: Parameters<CompleteAcpRuntime["findSession"]>[0],
  ): Promise<OpenClawRuntimeHandle | undefined> {
    const resource = assertAcpxSessionOwnerLocator(input, this.legacyBareSessionKeys);
    const generation = this.generationRegistry.currentGeneration(resource);
    return this.runInGeneration(input, { generation }, async () => {
      const handle = await (generation.delegate ?? this.delegate).findSession({
        sessionKey: resource,
        agent: input.agent,
      });
      generation.admitted ||= Boolean(handle);
      return handle
        ? {
            ...handle,
            sessionKey: input.sessionKey,
            agentId: input.agentId,
            [acpxGenerationKey]: generation,
          }
        : undefined;
    });
  }

  async shutdown(): Promise<void> {
    const [sessions] = await Promise.allSettled([
      this.generationRegistry.shutdown(),
      this.probe.shutdown(),
    ]);
    if (sessions.status === "rejected") {
      throw sessions.reason;
    }
  }

  isHealthy(): boolean {
    return this.probe.isHealthy();
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    return await this.probe.doctor();
  }

  async ensureSession(input: OpenClawRuntimeEnsureInput): Promise<OpenClawRuntimeHandle> {
    const resource = assertAcpxSessionOwnerLocator(input, this.legacyBareSessionKeys);
    const { onPreflightRelease, ...target } = input;
    const generation = this.generationRegistry.currentGeneration(resource);
    let owner: object = target;
    const ensured = await this.generationRegistry
      .runAdmission(generation, () =>
        this.runInGeneration(target, { generation }, async () => {
          this.generationRegistry.assertCurrentGeneration(generation);
          if (
            onPreflightRelease &&
            target.bridgeSession?.native &&
            !generation.delegate &&
            !generation.admitted &&
            generation.activeOperations === 1 &&
            generation.pendingAdmissions === 1
          ) {
            generation.provisionalOwner = target;
          }
          const resolved = await this.ensureSessionUnlocked(target, generation);
          if (target.resumeSessionId) {
            this.exactResumeGenerations.add(generation);
          }
          const record = generation.records.get(resolved.acpxRecordId ?? resource);
          const handle = {
            ...resolved,
            ...(record && recordBelongsToBackendSession(record, resolved.backendSessionId)
              ? { lastRequestId: record.lastRequestId?.trim() || null }
              : {}),
            [acpxGenerationKey]: generation,
          };
          if (generation.retired && !this.generationRegistry.isStopping) {
            await this.close({
              handle,
              reason: "superseded-initialization",
              discardPersistentState: true,
            });
          }
          this.generationRegistry.assertCurrentGeneration(generation);
          if (onPreflightRelease && generation.provisionalOwner === target) {
            owner = generation.provisionalOwner = handle;
            onPreflightRelease(async () => {
              const id = handle.acpxRecordId ?? resource;
              await this.generationRegistry.abandonPreflight(generation, handle);
              if (generation.retired && this.idleWorkers.get(id)?.handle === handle) {
                this.cancelIdleReap(id);
              }
            });
          }
          return handle;
        }),
      )
      .catch(async (error: unknown) => {
        await this.generationRegistry.abandonPreflight(generation, owner);
        throw error;
      });
    this.scheduleIdleReap(ensured, generation);
    return ensured;
  }

  private async ensureSessionUnlocked(
    logicalInput: OpenClawRuntimeEnsureInput,
    generation: AcpxGeneration,
  ): Promise<OpenClawRuntimeHandle> {
    assertSupportedRuntimeSessionMode(logicalInput.mode);
    const resolvedCommand =
      logicalInput.agentCommand ??
      resolveAgentCommand({
        agentName: logicalInput.agent,
        agentRegistry: this.agentRegistry,
      });
    // Reuse checks and the launch must agree on the npm-prefixed command.
    const command =
      resolvedCommand && this.wrapperRoot
        ? withNpmPackagePrefix(resolvedCommand, this.wrapperRoot)
        : resolvedCommand;
    const delegate = this.generationRegistry.resolveDelegate(
      generation,
      resolveBridgeSession(logicalInput)?.native === true,
      generation.provisionalOwner === logicalInput,
    );
    const logicalTarget = {
      sessionKey: logicalInput.sessionKey,
      agentId: logicalInput.agentId,
      bridgeSession: logicalInput.bridgeSession,
    };
    const input = { ...logicalInput, sessionKey: resolveAcpxSessionResource(logicalInput) };
    const isCodexAcp =
      normalizeAgentName(input.agent) === CODEX_ACP_AGENT_ID && isCodexAcpCommand(command);
    const dropInheritedCodexMax =
      isCodexAcp && input.thinking === "max" && input.thinkingExplicit === false;
    const effectiveInput = dropInheritedCodexMax ? { ...input } : input;
    if (dropInheritedCodexMax) {
      delete effectiveInput.thinking;
    }
    const claudeModelOverride = isClaudeAcpCommand(command)
      ? normalizeClaudeAcpModelOverride(input.model)
      : undefined;
    const codexClassification = isCodexAcp
      ? classifyCodexAcpModelRequest(effectiveInput.model, effectiveInput.thinking)
      : undefined;
    if (codexClassification?.kind === "unsupported" && input.modelExplicit) {
      failUnsupportedCodexAcpModel(input.model ?? "");
    }
    const classifiedCodexOverride =
      codexClassification?.kind === "override"
        ? codexClassification.override
        : codexClassification?.thinkingOverride;
    const codexModelOverride =
      classifiedCodexOverride && Object.keys(classifiedCodexOverride).length > 0
        ? classifiedCodexOverride
        : undefined;
    const requestedModel = effectiveInput.model?.trim();
    const appliedModel: OpenClawRuntimeHandle["appliedModel"] =
      isCodexAcp && requestedModel
        ? codexModelOverride?.model
          ? { kind: "applied", model: requestedModel }
          : { kind: "dropped" }
        : undefined;
    const ensureInput = isCodexAcp
      ? withCodexSessionModel(effectiveInput, codexModelOverride)
      : claudeModelOverride
        ? { ...effectiveInput, model: claudeModelOverride }
        : effectiveInput;
    const stableLaunchCommand =
      codexModelOverride && command
        ? appendCodexAcpConfigOverrides(command, codexModelOverride)
        : command;
    const restoration = await this.readReusableSession(input, stableLaunchCommand);

    this.generationRegistry.assertCurrentGeneration(generation);
    const restoredInput = restoration?.resumeSessionId
      ? { ...ensureInput, resumeSessionId: restoration.resumeSessionId }
      : ensureInput;
    const handle = await this.runWithLaunchLease({
      agent: restoredInput.agent,
      sessionKey: ensureInput.sessionKey,
      command: stableLaunchCommand,
      reusableCommand: restoration?.reusableCommand,
      run: () =>
        this.withCodexWrapperDiagnostics({
          command: stableLaunchCommand,
          fallbackCode: "ACP_SESSION_INIT_FAILED",
          run: () => {
            this.generationRegistry.assertCurrentGeneration(generation);
            return codexModelOverride
              ? delegate.ensureSession(withAcpxSessionOptions(restoredInput))
              : ensureSessionWithModelRef((request) => {
                  this.generationRegistry.assertCurrentGeneration(generation);
                  return delegate.ensureSession(request);
                }, restoredInput);
          },
        }),
    });
    return {
      ...handle,
      ...logicalTarget,
      ...(appliedModel ? { appliedModel } : {}),
      ...(dropInheritedCodexMax ? { appliedThinking: { kind: "dropped" as const } } : {}),
    };
  }

  async *runTurn(input: Parameters<AcpRuntime["runTurn"]>[0]): AsyncIterable<AcpRuntimeEvent> {
    const turn = this.startTurn(input);
    void turn.result.catch(() => {});
    let completed = false;
    try {
      yield* turn.events;
      const result = await turn.result;
      completed = true;
      yield result.status === "failed"
        ? { type: "error", ...result.error }
        : { type: "done", ...(result.stopReason ? { stopReason: result.stopReason } : {}) };
    } finally {
      if (!completed) {
        await turn.cancel({ reason: "stream-closed" }).catch(() => {});
        await turn.closeStream({ reason: "stream-closed" }).catch(() => {});
        await turn.result.catch(() => {});
      }
    }
  }

  private createApprovalPermissionHandler(
    approvals: AcpTurnApprovals,
    input: OpenClawRuntimeTurnInput,
  ): AcpPermissionHandler | undefined {
    if (this.permissionMode === "approve-all" || this.permissionMode === "deny-all") {
      return undefined;
    }
    return async (request, context) => {
      if (
        (request.inferredKind === "read" || request.inferredKind === "search") &&
        !hasAgentWarning(request)
      ) {
        return undefined;
      }
      return await resolveAcpPermissionRequest({
        approvals,
        label: "ACP agent",
        request,
        signal: input.signal ? AbortSignal.any([input.signal, context.signal]) : context.signal,
        onUnresolved: "fallback",
      });
    };
  }

  private async attachTurnTools(
    input: OpenClawRuntimeTurnInput,
  ): Promise<BridgeSession | undefined> {
    const open = input.host?.openToolLoopback;
    const bridge = resolveBridgeSession(input.handle);
    if (!this.managedToolsMcpBridgeEnabled || !bridge || bridge.native) {
      return undefined;
    }
    const attachment = input.handle.acpxRecordId ?? input.handle.sessionKey;
    const { capabilities, launchCommand } = await this.runWithOperationSnapshot(
      input.handle,
      async ({ record, command }) => ({
        capabilities: record?.agentCapabilities,
        launchCommand: command,
      }),
    );
    // Reattaching restarts the agent; without load or resume it would lose the conversation.
    if (!capabilities?.loadSession && !capabilities?.sessionCapabilities?.resume) {
      return undefined;
    }
    // The OpenClaw ACP bridge discards supplied MCP servers.
    if (!launchCommand || isOpenClawBridgeCommand(launchCommand)) {
      return undefined;
    }
    const http = capabilities.mcpCapabilities?.http === true;
    const selections = [
      ...(this.pluginToolsMcpBridgeEnabled
        ? [{ tools: "plugin" as const, name: ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME }]
        : []),
      ...(this.openclawToolsMcpBridgeEnabled
        ? [{ tools: "openclaw" as const, name: ACPX_OPENCLAW_TOOLS_MCP_SERVER_NAME }]
        : []),
    ];
    const mcpServers: AcpxMcpServers = [];
    for (const { tools, name } of selections) {
      const loopback = open ? await open({ tools }) : undefined;
      if (!loopback) {
        continue;
      }
      const entries = (values: Readonly<Record<string, string>>) =>
        Object.entries(values).map(([key, value]) => ({ name: key, value }));
      mcpServers.push(
        http
          ? { type: "http", name, url: loopback.url, headers: entries(loopback.headers) }
          : {
              name,
              command: loopback.stdio.command,
              args: [...loopback.stdio.args],
              env: entries(loopback.stdio.env),
            },
      );
    }
    // Servers from an earlier turn outlive its grants; replace them even when this turn has none.
    if (mcpServers.length === 0 && !this.turnToolAttachments.has(attachment)) {
      return undefined;
    }
    input.signal?.throwIfAborted();
    const state = decodeAcpxRuntimeHandleState(input.handle.runtimeSessionName);
    if (!state) {
      return undefined;
    }
    const turnBridge = { agentId: bridge.agentId, sessionKey: bridge.sessionKey, mcpServers };
    const persisted = readBridgeSessionOverride(input.handle);
    await this.closeSession(
      { handle: input.handle, reason: "turn-tools-reattach", discardPersistentState: false },
      "turn-tools-reattach",
    );
    input.signal?.throwIfAborted();
    const reattached = await this.ensureSession({
      sessionKey: input.handle.sessionKey,
      agentId: input.handle.agentId,
      persistedHandle: input.handle,
      agent: state.agent,
      // Relaunch the recorded command so launch-time model and reasoning overrides survive.
      agentCommand: withoutAcpxLeaseArgs(launchCommand),
      mode: state.mode,
      cwd: input.handle.cwd ?? state.cwd,
      bridgeSession: turnBridge,
    });
    Object.assign(input.handle, { ...reattached, bridgeSession: persisted });
    this.turnToolAttachments.delete(attachment);
    if (mcpServers.length > 0) {
      // A oneshot reattach can move the handle to a new record; close reads the current one.
      this.turnToolAttachments.add(input.handle.acpxRecordId ?? input.handle.sessionKey);
    }
    return turnBridge;
  }

  startTurn(input: OpenClawRuntimeTurnInput): CompleteAcpRuntimeTurn {
    const withTurnDiagnostics = <T>(command: AcpxAgentCommand | undefined, run: () => Promise<T>) =>
      this.withCodexWrapperDiagnostics({
        command,
        handle: input.handle,
        fallbackCode: "ACP_TURN_FAILED",
        run,
      });
    const turnPromise = this.attachTurnTools(input).then((turnBridge) =>
      this.runWithOperationSnapshot(input.handle, (snapshot) => {
        const { command, generation } = snapshot;
        const delegate = this.resolveDelegateForOperationSnapshot(input.handle, snapshot);
        const scope = { generation, onRecordSaved: followTurnBackendSession(input, snapshot) };
        return this.sessionScope.run(turnBridge ?? resolveBridgeSession(input.handle), () =>
          acpxOperationScope.run(scope, () =>
            withTurnDiagnostics(command, async () => {
              const recordId =
                snapshot.record?.acpxRecordId ?? input.handle.acpxRecordId ?? generation.resource;
              const { host, ...turnInput } = input;
              const request = toAcpxResourceInput(turnInput);
              const release = this.generationRegistry.retainGenerationOperation(
                generation,
                recordId,
              );
              let turn: ReturnType<typeof delegate.startTurn>;
              try {
                const onPermissionRequest =
                  input.onPermissionRequest ??
                  (host?.approvals && this.createApprovalPermissionHandler(host.approvals, input));
                turn = delegate.startTurn({
                  ...request,
                  ...(request.onElicitation
                    ? { onElicitation: AsyncLocalStorage.bind(request.onElicitation) }
                    : {}),
                  ...(onPermissionRequest ? { onPermissionRequest } : {}),
                  timeoutMs: 0,
                });
              } catch (error) {
                scope.onRecordSaved = undefined;
                release();
                throw error;
              }
              const signal = resolveBridgeSession(input.handle)?.native ? input.signal : undefined;
              let deadline: NodeJS.Timeout | undefined;
              const cancelPrompt = () => {
                deadline = setTimeout(() => {
                  const record = generation.records.get(recordId);
                  const worker = record?.pid ? this.liveWorkers.get(record.pid) : undefined;
                  if (
                    worker?.scope.kind === "runtime-session" &&
                    worker.scope.sessionKey === request.handle.sessionKey &&
                    record?.lastRequestId === input.requestId &&
                    worker.startedAt === record.agentStartedAt
                  ) {
                    void forceStopAcpxWorker(
                      worker.pid,
                      () => deadline !== undefined && this.liveWorkers.get(worker.pid) === worker,
                    ).catch((error: unknown) =>
                      logError(`acpx: worker ${worker.pid} teardown failed: ${String(error)}`),
                    );
                  }
                }, ACPX_NATIVE_CANCEL_GRACE_MS).unref();
                const reason = "native-turn-aborted";
                const cancelled =
                  generation.records.get(recordId)?.lastRequestId === input.requestId
                    ? delegate.cancel({ handle: request.handle, reason })
                    : turn.cancel({ reason });
                void cancelled.catch(() => {});
              };
              if (signal?.aborted) {
                cancelPrompt();
              } else {
                signal?.addEventListener("abort", cancelPrompt, { once: true });
              }
              const settle = () => {
                scope.onRecordSaved = undefined;
                clearTimeout(deadline);
                deadline = undefined;
                signal?.removeEventListener("abort", cancelPrompt);
                release();
                this.scheduleIdleReap(input.handle, generation);
              };
              let eventsStarted = false;
              let resolveEventsDone: () => void = () => {};
              const eventsDone = new Promise<void>((resolve) => {
                resolveEventsDone = resolve;
              });
              let outputTextTail = "";
              const checkAntigravityFailure =
                snapshot.record?.agentCapabilities?._meta?.antigravity != null &&
                resolveBridgeSession(input.handle)?.native !== true;
              const observedResult = turn.result.then(async (result) => {
                await Promise.resolve();
                if (eventsStarted) {
                  await eventsDone;
                }
                if (
                  checkAntigravityFailure &&
                  result.status === "completed" &&
                  result.stopReason === "end_turn"
                ) {
                  const notice = findAntigravityTurnFailureNotice(outputTextTail);
                  if (notice) {
                    return {
                      status: "failed",
                      error: { code: "ACP_TURN_FAILED", message: notice },
                    } satisfies AcpRuntimeTurnResult;
                  }
                }
                return result;
              });
              const observedTurn: typeof turn = {
                requestId: turn.requestId,
                promptStarted: turn.promptStarted,
                events: {
                  async *[Symbol.asyncIterator]() {
                    eventsStarted = true;
                    try {
                      for await (const event of turn.events) {
                        if (event.type === "text_delta" && event.stream !== "thought") {
                          outputTextTail = (outputTextTail + event.text).slice(
                            -AGY_TURN_TEXT_TAIL_MAX_CHARS,
                          );
                        }
                        yield event;
                      }
                    } finally {
                      resolveEventsDone();
                    }
                  },
                },
                result: observedResult,
                cancel: (args) => turn.cancel(args),
                closeStream: (args) => turn.closeStream(args),
              };
              void observedResult.then(settle, settle);
              return { command, turn: observedTurn };
            }),
          ),
        );
      }),
    );

    return {
      requestId: input.requestId,
      get promptStarted() {
        return turnPromise.then(({ turn }) => turn.promptStarted);
      },
      events: {
        async *[Symbol.asyncIterator](): AsyncIterator<AcpRuntimeEvent> {
          const { command, turn } = await turnPromise;
          try {
            yield* turn.events;
          } catch (error) {
            if (!isGenericInternalAcpError(error)) {
              throw error;
            }
            await withTurnDiagnostics(command, () => Promise.reject(error));
          }
        },
      },
      result: turnPromise.then(({ command, turn }) =>
        withTurnDiagnostics(command, async (): Promise<AcpRuntimeTurnResult> => {
          const result = await turn.result;
          if (
            result.status !== "failed" ||
            !isCodexAcpCommand(command) ||
            !isGenericInternalAcpErrorMessage(result.error.message)
          ) {
            return result;
          }
          const stderrTail = await this.readCodexTurnFailureStderr({ handle: input.handle });
          if (!stderrTail) {
            return result;
          }
          return {
            status: "failed",
            error: {
              ...result.error,
              code: "ACP_TURN_FAILED",
              message: `Internal error: ${stderrTail}`,
            },
          };
        }),
      ),
      cancel(inputArgs?: { reason?: string }) {
        return turnPromise.then(({ turn }) => turn.cancel(inputArgs));
      },
      closeStream(inputArgs?: { reason?: string }) {
        return turnPromise.then(({ turn }) => turn.closeStream(inputArgs));
      },
    };
  }

  async getCapabilities(
    input?: Parameters<NonNullable<AcpRuntime["getCapabilities"]>>[0],
  ): Promise<AcpRuntimeCapabilities & { steer?: boolean }> {
    const capabilities = await this.delegate.getCapabilities(
      input?.handle ? toAcpxResourceInput({ handle: input.handle }) : input,
    );
    return {
      ...capabilities,
      controls: capabilities.controls.filter((control) => control !== "session/set_model"),
    };
  }

  async steerTurn(input: Parameters<BaseAcpxRuntime["steerTurn"]>[0]): Promise<void> {
    await this.runWithOperationSnapshot(input.handle, (snapshot) =>
      this.resolveDelegateForOperationSnapshot(input.handle, snapshot).steerTurn(
        toAcpxResourceInput(input),
      ),
    );
  }

  async advertisesHttpMcp(input: { handle: OpenClawRuntimeHandle }): Promise<boolean> {
    return await this.runWithOperationSnapshot(
      input.handle,
      async ({ record }) => record?.agentCapabilities?.mcpCapabilities?.http === true,
    );
  }

  async advertisesAntigravity(input: { handle: OpenClawRuntimeHandle }): Promise<boolean> {
    return await this.runWithOperationSnapshot(
      input.handle,
      async ({ record }) => record?.agentCapabilities?._meta?.antigravity != null,
    );
  }

  async advertisesSystemPromptAppend(input: { handle: OpenClawRuntimeHandle }): Promise<boolean> {
    return await this.runWithOperationSnapshot(input.handle, async ({ record }) => {
      const antigravity = asOptionalRecord(record?.agentCapabilities?._meta?.antigravity);
      return asOptionalRecord(antigravity?.systemPrompt)?.append === true;
    });
  }

  async getStatus(
    input: Parameters<NonNullable<AcpRuntime["getStatus"]>>[0],
  ): Promise<AcpRuntimeStatus> {
    return this.runWithOperationSnapshot(input.handle, (snapshot) =>
      this.resolveDelegateForOperationSnapshot(input.handle, snapshot).getStatus(
        toAcpxResourceInput(input),
      ),
    );
  }

  async setModel(input: Parameters<BaseAcpxRuntime["setModel"]>[0]): Promise<void> {
    await this.runWithOperationSnapshot(input.handle, (snapshot) => {
      input.signal?.throwIfAborted();
      input.assertActive?.();
      return this.resolveDelegateForOperationSnapshot(input.handle, snapshot).setModel(
        toAcpxResourceInput(input),
      );
    });
  }

  async setMode(input: Parameters<NonNullable<AcpRuntime["setMode"]>>[0]): Promise<void> {
    await this.runWithOperationSnapshot(input.handle, (snapshot) =>
      this.resolveDelegateForOperationSnapshot(input.handle, snapshot).setMode(
        toAcpxResourceInput(input),
      ),
    );
  }

  async setConfigOption(
    input: Parameters<CompleteAcpRuntime["setConfigOption"]>[0],
  ): ReturnType<NonNullable<AcpRuntime["setConfigOption"]>> {
    return await this.runWithOperationSnapshot(input.handle, (snapshot) =>
      this.setConfigOptionUnlocked(input, snapshot),
    );
  }

  private async setConfigOptionUnlocked(
    logicalInput: Parameters<CompleteAcpRuntime["setConfigOption"]>[0],
    snapshot: AcpxHandleOperationSnapshot,
  ): ReturnType<NonNullable<AcpRuntime["setConfigOption"]>> {
    const { command } = snapshot;
    const delegate = this.resolveDelegateForOperationSnapshot(logicalInput.handle, snapshot);
    const input = toAcpxResourceInput(logicalInput);
    const key = input.key.trim().toLowerCase();
    const isCodexAcp = isCodexAcpCommand(command);
    if (WIRE_TIMEOUT_CONFIG_KEYS.has(key) && (isCodexAcp || isClaudeAcpCommand(command))) {
      return;
    }
    if (isCodexAcp) {
      if (key === "model") {
        const classification = classifyCodexAcpModelRequest(input.value);
        if (classification.kind === "unsupported") {
          failUnsupportedCodexAcpModel(input.value);
        }
        const { override } = classification;
        const modelResult = override.model
          ? await delegate.setConfigOption({ ...input, key: "model", value: override.model })
          : undefined;
        this.generationRegistry.assertCurrentGeneration(snapshot.generation);
        if (override.reasoningEffort) {
          return await delegate.setConfigOption({
            ...input,
            key: "reasoning_effort",
            value: override.reasoningEffort,
          });
        }
        return modelResult;
      }
      if (key === "thinking" || key === "thought_level" || key === "reasoning_effort") {
        const classification = classifyCodexAcpModelRequest(undefined, input.value);
        const reasoningEffort =
          classification.kind === "override" ? classification.override.reasoningEffort : undefined;
        if (!reasoningEffort) {
          throw new AcpRuntimeError(
            "ACP_BACKEND_UNSUPPORTED_CONTROL",
            "Clearing Codex reasoning effort on an existing session is unsupported. Choose a supported explicit effort; the current effort is unchanged.",
          );
        }
        return await delegate.setConfigOption({
          ...input,
          key: "reasoning_effort",
          value: reasoningEffort,
        });
      }
    }
    if (isClaudeAcpCommand(command) && key === "model") {
      return await delegate.setConfigOption({
        ...input,
        value: normalizeClaudeAcpModelOverride(input.value) ?? input.value,
      });
    }
    if (key === "model") {
      return await withOpenClawModelRef(input.value, (value) => {
        this.generationRegistry.assertCurrentGeneration(snapshot.generation);
        return delegate.setConfigOption({ ...input, value });
      });
    }
    return await delegate.setConfigOption(input);
  }

  async cancel(input: Parameters<AcpRuntime["cancel"]>[0]): Promise<void> {
    await this.runWithOperationSnapshot(input.handle, (snapshot) =>
      this.resolveDelegateForOperationSnapshot(input.handle, snapshot).cancel(
        toAcpxResourceInput(input),
      ),
    );
  }

  async prepareFreshSession(
    input: Parameters<CompleteAcpRuntime["prepareFreshSession"]>[0],
  ): Promise<void> {
    if ("handle" in input) {
      await this.closeSession({ handle: input.handle, reason: "prepare-fresh" }, "prepare-fresh");
      return;
    }
    const resource = assertAcpxSessionOwnerLocator(input, this.legacyBareSessionKeys);
    this.generationRegistry.prepareFresh(resource, input.persistedHandle?.backendSessionId);
    this.legacyBareSessionKeys.delete(resource);
  }

  async close(input: Parameters<AcpRuntime["close"]>[0]): Promise<void> {
    await this.closeSession(input, "close");
  }

  private async closeSession(
    input: Parameters<AcpRuntime["close"]>[0],
    intent: "close" | "prepare-fresh" | "turn-tools-reattach",
  ): Promise<void> {
    const generation = this.generationForHandle(input.handle);
    await this.runInGeneration(input.handle, { generation }, async () => {
      const snapshot = await this.loadOperationSnapshotForHandle(input.handle, generation, true);
      const delegate = this.resolveDelegateForOperationSnapshot(input.handle, snapshot);
      const { record } = snapshot;
      const prepareFresh =
        intent === "prepare-fresh" ||
        (intent === "turn-tools-reattach" &&
          decodeAcpxRuntimeHandleState(input.handle.runtimeSessionName)?.mode === "persistent" &&
          isClaudeAcpCommand(snapshot.command) &&
          !generation.retired &&
          generation.activeOperations === 1 &&
          !this.exactResumeGenerations.has(generation) &&
          record?.acpx?.session_origin === "new" &&
          !record.importedFrom &&
          !record.lastPromptAt &&
          !record.lastRequestId &&
          !record.messages.length &&
          !record.acpx.desired_mode_id &&
          !Object.keys(record.acpx.desired_config_options ?? {}).length &&
          !record.acpx.session_options);
      await acpxOperationScope.run({ generation, closeRecord: snapshot.record }, async () => {
        if (
          (prepareFresh || input.discardPersistentState) &&
          decodeAcpxRuntimeHandleState(input.handle.runtimeSessionName)?.mode !== "oneshot"
        ) {
          this.generationRegistry.retireGeneration(generation, snapshot.record?.acpSessionId);
          this.legacyBareSessionKeys.delete(generation.resource);
        }
        const cleanup = await prepareAcpxProcessCleanup({
          record: snapshot.record,
          command: snapshot.command,
          sessionKey: resolveAcpxSessionResource(input.handle),
          gatewayInstanceId: this.gatewayInstanceId,
          wrapperRoot: this.wrapperRoot,
          leaseStore: this.processLeaseStore,
        }).catch((error: unknown) => async () => {
          throw error;
        });
        try {
          if (prepareFresh) {
            await delegate.prepareFreshSession(toAcpxResourceInput(input));
          } else {
            await delegate.close(toAcpxResourceInput(input));
          }
        } finally {
          await cleanup();
        }
        this.turnToolAttachments.delete(input.handle.acpxRecordId ?? input.handle.sessionKey);
        const recordId =
          snapshot.record?.acpxRecordId ?? input.handle.acpxRecordId ?? generation.resource;
        const currentRecord = generation.records.get(recordId);
        if (
          !currentRecord ||
          (recordBelongsToBackendSession(currentRecord, snapshot.record?.acpSessionId) &&
            currentRecord.createdAt === snapshot.record?.createdAt)
        ) {
          generation.records.delete(recordId);
          if (generation.activeRecordOperations.has(recordId)) {
            generation.closedRecordIds.add(recordId);
          }
        }
        generation.closeCompleted = true;
      });
    });
  }
}
