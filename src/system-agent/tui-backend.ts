import { randomUUID } from "node:crypto";
import type {
  SessionsPatchParams,
  SessionsPatchResult,
} from "../../packages/gateway-protocol/src/index.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import {
  agentSessionKeysMatchByRequestKey,
  buildAgentMainSessionKey,
} from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { notifyListeners } from "../shared/listeners.js";
import { resolveModelRefOverride } from "../shared/model-ref-override.js";
import type {
  ChatSendOptions,
  TuiAgentsList,
  TuiBackend,
  TuiEvent,
  TuiModelChoice,
  TuiSessionList,
  TuiSessionCreateOptions,
} from "../tui/tui-backend.js";
import { SYSTEM_AGENT_ID } from "./agent-id.js";
import { SystemAgentChatEngine, type SystemAgentChatEngineOptions } from "./chat-engine.js";
import type { SystemAgentChatReply } from "./chat-wizard-host.js";
import {
  SYSTEM_AGENT_ERROR_HISTORY_TEXT,
  systemAgentErrorPasteOffset,
} from "./error-explanation.js";
import {
  SystemAgentInferenceUnavailableError,
  isSystemAgentInferenceUnavailableError,
} from "./inference-error.js";
import { requireSystemAgentPersistentApplyInference } from "./inference-guard.js";
import { buildOnboardingWelcome } from "./onboarding-welcome.js";
import { loadOverviewForOperation } from "./operations-execution-helpers.js";
import { executeSystemAgentOperation, type SystemAgentOperation } from "./operations.js";
import { formatSystemAgentStartupMessage } from "./overview.js";
import {
  resolveSystemAgentVerifiedInferenceState,
  type SystemAgentVerifiedInferenceBinding,
} from "./verified-inference.js";

type RunTui = typeof import("../tui/tui.js").runTui;

async function loadHostedSetupForTui() {
  const [{ createClackPrompter }, hostedSetup] = await Promise.all([
    import("../wizard/clack-prompter.js"),
    import("./hosted-setup.runtime.js"),
  ]);
  return { createClackPrompter, hostedSetup };
}

export type SystemAgentTuiOptions = Pick<SystemAgentChatEngineOptions, "yes" | "deps"> & {
  readonly verifiedInference: SystemAgentVerifiedInferenceBinding;
  runTui?: RunTui;
  welcomeVariant?: "onboarding";
  setupWorkspace?: string;
  setupAgentName?: string;
};

type SystemAgentHistoryMessage = ReturnType<typeof message>;
type SystemAgentTuiRoute = Awaited<ReturnType<typeof requireTuiVerifiedInference>>;

const SYSTEM_AGENT_SESSION_KEY = buildAgentMainSessionKey({ agentId: SYSTEM_AGENT_ID });
const SYSTEM_AGENT_HISTORY_LIMIT = 200;

function createChatEngine(opts: SystemAgentTuiOptions): SystemAgentChatEngine {
  return new SystemAgentChatEngine({
    yes: opts.yes,
    deps: opts.deps,
    surface: "cli",
    verifiedInference: opts.verifiedInference,
  });
}

function message(role: "assistant" | "user", text: string, runId?: string) {
  return {
    role,
    content: [{ type: "text" as const, text }],
    timestamp: Date.now(),
    ...(runId ? { __openclaw: { id: `${runId}:${role}`, runId } } : {}),
  };
}

class SystemAgentTuiBackend implements TuiBackend {
  readonly connection = { url: "openclaw local" };

  onEvent?: (evt: TuiEvent) => void;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  onGap?: (info: { expected: number; received: number }) => void;

  private seq = 0;
  private engine: SystemAgentChatEngine;
  private engineDisposal: Promise<void> | null = null;
  private inferenceFailure: SystemAgentInferenceUnavailableError | null = null;
  private handoff: SystemAgentOperation | null = null;
  private requestExit: (() => void) | null = null;
  private responseQueue: Promise<void> = Promise.resolve();
  private readonly messages: SystemAgentHistoryMessage[] = [];

  constructor(
    private readonly opts: SystemAgentTuiOptions,
    welcome: string,
    engine: SystemAgentChatEngine,
    private readonly route: SystemAgentTuiRoute,
  ) {
    this.engine = engine;
    this.appendMessage(message("assistant", welcome));
  }

  setRequestExitHandler(handler: () => void): void {
    this.requestExit = handler;
    if (this.inferenceFailure) {
      queueMicrotask(handler);
    }
  }

  consumeHandoff(): SystemAgentOperation | null {
    const handoff = this.handoff;
    this.handoff = null;
    return handoff;
  }

  start(): void {
    queueMicrotask(() => {
      this.onConnected?.();
    });
  }

  stop(): void {}

  async sendChat(opts: ChatSendOptions): Promise<{ runId: string }> {
    const runId = opts.runId ?? randomUUID();
    const { sessionKey, message: input } = opts;
    const response = this.responseQueue.then(() => this.respond(runId, sessionKey, input));
    this.responseQueue = response.catch(() => undefined);
    return { runId };
  }

  async abortChat(): Promise<{ ok: boolean; aborted: boolean }> {
    return { ok: true, aborted: false };
  }

  async loadHistory(opts: Parameters<TuiBackend["loadHistory"]>[0]) {
    const limit = Math.min(opts.limit ?? SYSTEM_AGENT_HISTORY_LIMIT, SYSTEM_AGENT_HISTORY_LIMIT);
    return {
      sessionId: "openclaw",
      messages: limit > 0 ? this.messages.slice(-limit) : [],
      thinkingLevel: this.route.thinkingLevel,
      verboseLevel: "off",
    };
  }

  async listSessions(): Promise<TuiSessionList> {
    return {
      ts: Date.now(),
      path: "openclaw",
      count: 1,
      defaults: {
        model: this.route.model ?? null,
        modelProvider: this.route.modelProvider ?? null,
        contextTokens: null,
      },
      sessions: [
        {
          key: SYSTEM_AGENT_SESSION_KEY,
          sessionId: "openclaw",
          displayName: "OpenClaw",
          updatedAt: Date.now(),
          thinkingLevel: this.route.thinkingLevel,
          verboseLevel: "off",
          model: this.route.model,
          modelProvider: this.route.modelProvider,
        },
      ],
    };
  }

  async describeSession(opts: Parameters<TuiBackend["describeSession"]>[0]) {
    const { sessions, defaults } = await this.listSessions();
    return {
      session:
        sessions.find((row) => agentSessionKeysMatchByRequestKey(row.key, opts.sessionKey)) ?? null,
      defaults,
    };
  }

  async listAgents(): Promise<TuiAgentsList> {
    return {
      defaultId: SYSTEM_AGENT_ID,
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: SYSTEM_AGENT_ID, kind: "system", name: "OpenClaw" }],
    };
  }

  async patchSession(opts: SessionsPatchParams): Promise<SessionsPatchResult> {
    if (opts.model !== undefined) {
      throw new Error(
        "OpenClaw cannot change the model inside its active verified session. Exit and run `openclaw onboard`, then start OpenClaw again.",
      );
    }
    return {
      ok: true,
      path: "openclaw",
      key: SYSTEM_AGENT_SESSION_KEY,
      entry: {
        sessionId: "openclaw",
        displayName: "OpenClaw",
        updatedAt: Date.now(),
      },
      resolved: {},
    };
  }

  async resetSession(): Promise<{ ok: boolean }> {
    if (this.inferenceFailure) {
      throw this.inferenceFailure;
    }
    await this.disposeEngine();
    this.engine = createChatEngine(this.opts);
    this.engineDisposal = null;
    const overview = await loadOverviewForOperation(this.opts.deps);
    this.messages.length = 0;
    this.appendMessage(message("assistant", formatSystemAgentStartupMessage(overview)));
    return { ok: true };
  }

  async createSession(_opts: TuiSessionCreateOptions) {
    await this.resetSession();
    return {
      ok: true as const,
      key: SYSTEM_AGENT_SESSION_KEY,
      entry: { sessionId: "openclaw", updatedAt: Date.now() },
    };
  }

  async getGatewayStatus(): Promise<string> {
    const overview = await loadOverviewForOperation(this.opts.deps);
    return overview.gateway.reachable ? "Gateway reachable" : "Gateway unreachable";
  }

  async listModels(): Promise<TuiModelChoice[]> {
    return [];
  }

  async dispose(): Promise<void> {
    try {
      await this.disposeEngine();
    } catch (error) {
      if (!this.inferenceFailure) {
        throw error;
      }
    }
  }

  private disposeEngine(): Promise<void> {
    this.engineDisposal ??= this.engine.dispose();
    return this.engineDisposal;
  }

  private appendMessage(entry: SystemAgentHistoryMessage): void {
    this.messages.push(entry);
    if (this.messages.length > SYSTEM_AGENT_HISTORY_LIMIT) {
      this.messages.splice(0, this.messages.length - SYSTEM_AGENT_HISTORY_LIMIT);
    }
  }

  private emit(event: string, payload: unknown): void {
    const listener = this.onEvent;
    if (!listener) {
      return;
    }
    notifyListeners([listener], {
      event,
      payload,
      seq: ++this.seq,
    });
  }

  private emitFinal(runId: string, sessionKey: string, reply: SystemAgentChatReply): void {
    const assistant = message(
      "assistant",
      reply.text || "OpenClaw listened and found nothing to change.",
      runId,
    );
    this.appendMessage(assistant);
    this.emit("chat", {
      runId,
      sessionKey,
      state: "final",
      message: assistant,
      ...(reply.policyBlocked ? { localPolicyBlocked: true } : {}),
    });
  }

  private emitError(runId: string, sessionKey: string, error: unknown): void {
    const errorMessage = error instanceof Error ? error.message : String(error);
    this.emit("chat", {
      runId,
      sessionKey,
      state: "error",
      errorMessage,
    });
  }

  private async respond(runId: string, sessionKey: string, input: string): Promise<void> {
    if (this.inferenceFailure) {
      this.emitError(runId, sessionKey, this.inferenceFailure);
      queueMicrotask(() => this.requestExit?.());
      return;
    }
    try {
      const text = input.trim();
      const reply = await this.engine.handle(text);
      if (!reply.policyBlocked) {
        this.appendMessage(
          message(
            "user",
            systemAgentErrorPasteOffset(text) === undefined
              ? input
              : SYSTEM_AGENT_ERROR_HISTORY_TEXT,
            runId,
          ),
        );
      }
      if ((reply.action === "open-tui" || reply.action === "open-setup") && reply.handoff) {
        this.handoff = reply.handoff;
        queueMicrotask(() => this.requestExit?.());
      } else if (reply.action === "exit") {
        queueMicrotask(() => this.requestExit?.());
      }
      this.emitFinal(runId, sessionKey, reply);
    } catch (error) {
      if (isSystemAgentInferenceUnavailableError(error)) {
        materializeErrorStack(error);
        this.inferenceFailure = error;
        this.handoff = null;
        try {
          await this.disposeEngine();
        } catch {}
        this.emitError(runId, sessionKey, error);
        queueMicrotask(() => this.requestExit?.());
        return;
      }
      this.emitError(runId, sessionKey, error);
    }
  }
}

async function runSetupHandoff(
  handoff: Extract<SystemAgentOperation, { kind: "open-setup" }>,
  opts: SystemAgentTuiOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  if (
    handoff.target !== "channels" &&
    handoff.target !== "search" &&
    handoff.target !== "gateway"
  ) {
    runtime.error(
      "Setup cannot replace the inference route powering OpenClaw. Exit and run `openclaw onboard`, then start OpenClaw again.",
    );
    return;
  }
  const beforePersistentEffect = async () => {
    await requireSystemAgentPersistentApplyInference(
      { binding: opts?.verifiedInference, runtime },
      (failures) => {
        if (isSystemAgentInferenceUnavailableError(failures[0])) {
          throw failures[0];
        }
        throw new SystemAgentInferenceUnavailableError("conversation", failures, "route-changed");
      },
    );
  };
  if (handoff.target === "gateway" || handoff.target === "search") {
    const { createClackPrompter, hostedSetup } = await loadHostedSetupForTui();
    const runHosted =
      handoff.target === "gateway"
        ? hostedSetup.runHostedGatewaySetup
        : hostedSetup.runHostedSearchSetup;
    await runHosted(createClackPrompter(), beforePersistentEffect, runtime);
    if (handoff.target === "gateway") {
      runtime.log(
        `Done — gateway settings saved. Run \`${formatRecoveryCommand("openclaw gateway restart")}\` to apply them.`,
      );
    }
    return;
  }
  const { channelsAddCommand } = await import("../commands/channels/add.js");
  await channelsAddCommand(handoff.channel ? { channel: handoff.channel } : {}, runtime, {
    hasFlags: false,
    beforePersistentEffect,
  });
}

export async function runSystemAgentTui(
  opts: SystemAgentTuiOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  const binding = opts?.verifiedInference;
  if (!binding) {
    throw new SystemAgentInferenceUnavailableError("conversation");
  }
  const boundOpts: SystemAgentTuiOptions = { ...opts, verifiedInference: binding };
  let nextInput: string | undefined;
  let welcomeVariant = boundOpts.welcomeVariant;
  for (;;) {
    const route = await requireTuiVerifiedInference(boundOpts);
    const initialMessage = nextInput;
    const engine = createChatEngine(boundOpts);
    let welcome: string;
    const onboarding = welcomeVariant === "onboarding";
    if (onboarding) {
      welcome = (
        await buildOnboardingWelcome({
          engine,
          localRecovery: true,
          ...(boundOpts.setupWorkspace ? { workspace: boundOpts.setupWorkspace } : {}),
          ...(boundOpts.setupAgentName ? { agentName: boundOpts.setupAgentName } : {}),
        })
      ).text;
    } else {
      welcome = formatSystemAgentStartupMessage(await loadOverviewForOperation(boundOpts.deps));
      engine.noteAssistantMessage(welcome);
    }
    welcomeVariant = undefined;
    const backend = new SystemAgentTuiBackend(boundOpts, welcome, engine, route);
    const runTui = boundOpts.runTui ?? (await import("../tui/tui.js")).runTui;
    try {
      await runTui({
        local: true,
        session: SYSTEM_AGENT_SESSION_KEY,
        historyLimit: SYSTEM_AGENT_HISTORY_LIMIT,
        backend,
        config: {},
        title: "openclaw setup",
        ...(initialMessage ? { message: initialMessage } : {}),
      });
    } finally {
      await backend.dispose();
    }

    const handoff = backend.consumeHandoff();
    if (!handoff) {
      return;
    }
    if (handoff.kind === "open-setup") {
      await runSetupHandoff(handoff, boundOpts, runtime);
      return;
    }
    const result = await executeSystemAgentOperation(handoff, runtime, {
      approved: true,
      deps: boundOpts.deps,
      onboarding,
    });
    nextInput = result.nextInput;
    if (!nextInput?.trim() && !result.returnToShell) {
      return;
    }
  }
}

async function requireTuiVerifiedInference(opts: SystemAgentTuiOptions) {
  const binding = opts?.verifiedInference;
  if (!binding) {
    throw new SystemAgentInferenceUnavailableError("conversation");
  }
  try {
    const verified = await resolveSystemAgentVerifiedInferenceState(binding);
    if (verified) {
      const { config, route } = verified;
      const [{ getPreparedModelCatalogSnapshot }, { resolveThinkingDefault }] = await Promise.all([
        import("../agents/prepared-model-catalog.js"),
        import("../agents/model-thinking-default.js"),
      ]);
      const catalog = getPreparedModelCatalogSnapshot({
        config,
        agentId: route.agentId,
        agentDir: route.agentDir,
        readOnly: true,
      })?.entries;
      const model = resolveModelRefOverride(route.modelLabel);
      return {
        model: model.model,
        modelProvider: model.provider,
        thinkingLevel: resolveThinkingDefault({
          cfg: route.runConfig,
          agentId: route.agentId,
          provider: route.provider,
          model: route.model,
          catalog,
        }),
      };
    }
  } catch (error) {
    throw new SystemAgentInferenceUnavailableError("conversation", [error], "route-changed");
  }
  throw new SystemAgentInferenceUnavailableError("conversation", [], "route-changed");
}
