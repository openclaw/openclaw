import {
  audioInputRequestLimit,
  resolveAudioInputApi,
  resolveAudioInputCapability,
  type AudioInputApi,
} from "@openclaw/ai/internal/model-request-body";
import type { AssistantMessage, Model } from "@openclaw/llm-core";
import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasGlobalHooks } from "../plugins/hook-runner-global.js";
import { resolveEnabledDebugProxySettings } from "../proxy-capture/env.js";
import { AsyncContext } from "../shared/async-context.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";

type Selection = { provider: string; model: string; sessionKey: string };
type Turn = Selection & { runId: string; wavBase64: string };
type Run = { runId?: string; sessionKey?: string };
type Attempt = Run & {
  replayCurrentTranscript?: true | "with_tool_failure_instruction";
  skipPreparedUserTurnMessage?: boolean;
};
type Delivery = { confirmed: boolean; sizeFailure?: "context" | "audio" };
export type DictationAudioSupport = false | { maxRequestBytes?: number };
type Route = Pick<Model, "api" | "baseUrl" | "provider" | "id"> & {
  audio: NonNullable<ReturnType<typeof resolveAudioInputCapability>>;
};
type Pending = Turn & { delivery: Delivery; route?: Route; phase?: "started" | "continuing" };
const turns = new Map<string, Pending>();
const request = new AsyncContext<{
  turn: Pending;
  confirm: () => void;
  transcript: string;
  body?: Uint8Array;
  onBytes?: (bytes: number) => void;
  sent?: boolean;
}>(Symbol.for("openclaw.dictationRequest"));

function unavailable(): never {
  throw new Error("Dictation audio could not be delivered. Send the transcript again as text.");
}

function canAttachDictationAudio() {
  return !resolveEnabledDebugProxySettings() && !hasGlobalHooks("before_model_request");
}

function current(run: Run) {
  const turn = run.runId && turns.get(run.runId);
  return turn && turn.sessionKey === run.sessionKey ? turn : undefined;
}

export function isDictationRun(run: Run) {
  return current(run) !== undefined;
}

export function dictationSizeFailure(run: Run) {
  const turn = current(run);
  if (!turn?.delivery.sizeFailure) {
    return undefined;
  }
  return {
    provider: turn.provider,
    providerRuntimeFailureKind:
      turn.delivery.sizeFailure === "context"
        ? "dictation_context_too_large"
        : "dictation_too_large",
  } as const;
}

export function allowDictationRecovery(run: Run, settledRunTools: boolean) {
  const turn = current(run);
  if (!turn?.phase) {
    return true;
  }
  if (!turn.delivery.confirmed || !settledRunTools) {
    return false;
  }
  turn.phase = "continuing";
  return true;
}

function matchesRoute(route: Route | undefined, model: Model) {
  return (
    route &&
    model.id === route.id &&
    model.provider === route.provider &&
    modelTransportRoutesPhysicallyMatch(route, model)
  );
}

function pendingAudio(attempt: Attempt, model: Model) {
  const turn = current(attempt);
  if (!turn?.phase) {
    return turn;
  }
  if (
    turn.phase !== "continuing" ||
    !(attempt.replayCurrentTranscript || attempt.skipPreparedUserTurnMessage) ||
    !matchesRoute(turn.route, model)
  ) {
    unavailable();
  }
  return undefined;
}

export async function withDictationAudio<T>(
  turn: Turn,
  dispatch: (state: Delivery) => Promise<T>,
): Promise<T> {
  if (turns.has(turn.runId)) {
    unavailable();
  }
  const delivery = { confirmed: false };
  const pending = { ...turn, delivery };
  turns.set(turn.runId, pending);
  try {
    return await dispatch(delivery);
  } finally {
    pending.wavBase64 = "";
    turns.delete(turn.runId);
  }
}

async function supportedRoute(
  cfg: OpenClawConfig,
  agentId: string,
  model: Model & { endpointCapabilities?: Pick<ModelCatalogEntry, "api" | "baseUrl" | "input"> },
  entry: ModelCatalogEntry | undefined,
) {
  if (!model.endpointCapabilities) {
    const { shouldCompareProviderRuntimeResolvedModel } =
      await import("./embedded-agent-runner/model.registry-resolution.js");
    const { resolveRuntimeHooks } = await import("./embedded-agent-runner/model.provider-hooks.js");
    const { resolveAgentDir, resolveAgentWorkspaceDir } = await import("./agent-scope.js");
    if (
      shouldCompareProviderRuntimeResolvedModel({
        cfg,
        provider: model.provider,
        modelId: model.id,
        agentDir: resolveAgentDir(cfg, agentId),
        workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
        runtimeHooks: resolveRuntimeHooks({ skipAgentDiscovery: true }),
      })
    ) {
      return false;
    }
  }
  const capabilities = model.endpointCapabilities ?? entry;
  return (
    entry &&
    capabilities?.input?.includes("text") &&
    capabilities.input.includes("audio") &&
    modelTransportRoutesPhysicallyMatch(capabilities, model) &&
    entry.inference?.chat !== false &&
    !entry.compat?.requiresStringContent &&
    !(
      model.compat &&
      "requiresStringContent" in model.compat &&
      model.compat.requiresStringContent
    ) &&
    !model.remote &&
    modelTransportRoutesPhysicallyMatch(entry, model)
  );
}

async function selectedEntry(cfg: OpenClawConfig, agentId: string, selection: Selection) {
  const { getPublishedPreparedModelCatalogOwnerSnapshot, materializePreparedModelCatalogOwner } =
    await import("./prepared-model-catalog.js");
  const owner = getPublishedPreparedModelCatalogOwnerSnapshot({ config: cfg, agentId });
  const runtime = owner && materializePreparedModelCatalogOwner(owner);
  const entry = runtime?.modelCatalog.entries.find(
    (row) => row.provider === selection.provider && row.id === selection.model,
  );
  if (entry || runtime?.modelCatalog.authoritative) {
    return { entry, runtime };
  }
  const provider = cfg.models?.providers?.[selection.provider];
  const configured = provider?.models?.find((row) => row.id === selection.model);
  return {
    runtime,
    entry: configured && {
      ...configured,
      provider: selection.provider,
      api: configured.api ?? provider?.api,
      baseUrl: configured.baseUrl ?? provider?.baseUrl,
    },
  };
}

export async function supportsDictationAudio(
  params: Selection & {
    cfg: OpenClawConfig;
    agentId: string;
    thinking?: string;
    sessionEntry?: Partial<
      Pick<
        SessionEntry,
        | "sessionId"
        | "agentHarnessId"
        | "agentRuntimeOverride"
        | "modelSelectionLocked"
        | "authProfileOverride"
        | "authProfileOverrideSource"
        | "authProfileOverrideCompactionCount"
      >
    >;
  },
): Promise<DictationAudioSupport> {
  try {
    const { cfg, agentId, provider, model: modelId, sessionKey, sessionEntry } = params;
    if (params.thinking === "persistent" || !canAttachDictationAudio()) {
      return false;
    }
    const { entry, runtime } = await selectedEntry(cfg, agentId, params);
    if (!entry) {
      return false;
    }
    const { resolveEffectiveAgentRuntime } = await import("./thinking-runtime.js");
    if (
      resolveEffectiveAgentRuntime({
        cfg,
        agentId,
        sessionKey,
        sessionEntry,
        provider,
        modelId,
        modelApi: entry.api,
        modelBaseUrl: entry.baseUrl,
      }) !== "openclaw"
    ) {
      return false;
    }
    const { resolveAgentDir, resolveAgentWorkspaceDir } = await import("./agent-scope.js");
    const agentDir = resolveAgentDir(cfg, agentId);
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    const { resolveCliBackendForDispatch } =
      await import("./embedded-agent-runner/cli-backend-dispatch-eligibility.js");
    if (
      resolveCliBackendForDispatch({
        config: cfg,
        provider,
        model: modelId,
        agentId,
        agentDir,
        workspaceDir,
      })
    ) {
      return false;
    }
    const { resolveSessionAuthProfilePreference } =
      await import("./auth-profiles/selection-preference.js");
    const profile = resolveSessionAuthProfilePreference({
      cfg,
      agentId,
      provider,
      modelId,
      sessionProfileId: sessionEntry?.authProfileOverride?.trim(),
      sessionProfileSource: resolveSessionAuthProfileOverrideSource(sessionEntry),
    });
    const { resolveModelAsync } = await import("./embedded-agent-runner/model.js");
    const { captureProviderCatalogExpiries } =
      await import("../plugins/provider-catalog-expiry.js");
    const {
      value: { model },
    } = await captureProviderCatalogExpiries(
      () =>
        resolveModelAsync(provider, modelId, agentDir, cfg, {
          agentId,
          workspaceDir,
          authProfileId: profile?.profileId,
          preparedModelRuntime: runtime,
          skipAgentDiscovery: true,
          selectedModelStores: true,
          modelIdSource: "selected",
        }),
      { refresh: true, providerIds: [provider] },
    );
    if (!model) {
      return false;
    }
    if (!(await supportedRoute(cfg, agentId, model, entry))) {
      return false;
    }
    const { registerProviderStreamForModel } = await import("./provider-stream.js");
    const { createBoundaryAwareStreamFnForModel } = await import("@openclaw/ai/transports");
    const stream =
      registerProviderStreamForModel({ model, cfg, agentDir, workspaceDir }) ??
      createBoundaryAwareStreamFnForModel(model, { cfg, agentDir, workspaceDir });
    const audio = resolveAudioInputCapability(resolveAudioInputApi(stream, model), model);
    if (!audio) {
      return false;
    }
    if (audio.acceptsTransport) {
      const { resolveAgentRunCwd } = await import("./agent-scope.js");
      if (!sessionEntry?.sessionId) {
        return false;
      }
      const { createPreparedEmbeddedAgentSettingsManager } =
        await import("./agent-project-settings.js");
      const { resolveExplicitSettingsTransport, resolvePreparedExtraParams } =
        await import("./embedded-agent-runner/extra-params.js");
      const settingsManager = createPreparedEmbeddedAgentSettingsManager({
        sessionId: sessionEntry.sessionId,
        agentId,
        pluginMetadataSnapshot: runtime?.metadataSnapshot,
        cfg,
        agentDir,
        cwd: resolveAgentRunCwd(cfg, agentId) ?? workspaceDir,
      });
      const transport =
        resolveExplicitSettingsTransport({
          settingsManager,
          sessionTransport: settingsManager.getTransport(),
        }) ??
        resolvePreparedExtraParams({
          cfg,
          agentId,
          provider,
          modelId,
          agentDir,
          workspaceDir,
          model,
        }).transport;
      if (!audio.acceptsTransport(transport)) {
        return false;
      }
    }
    const maxRequestBytes = audioInputRequestLimit(stream);
    return maxRequestBytes !== undefined && maxRequestBytes > 0 ? { maxRequestBytes } : {};
  } catch {
    return false;
  }
}

export function assertDictationSelection(
  run: Run,
  provider: string,
  model: string,
  harness: string,
) {
  const turn = current(run);
  if (
    turn &&
    (turn.phase || harness !== "openclaw" || turn.provider !== provider || turn.model !== model)
  ) {
    unavailable();
  }
}

export async function prepareDictationRoute(
  run: Attempt & { model: Model; config?: OpenClawConfig; thinkLevel?: string },
  agentId: string,
  audioInputApi: AudioInputApi | undefined,
  transport: unknown,
) {
  const turn = pendingAudio(run, run.model);
  if (!turn) {
    return;
  }
  const { entry } = await selectedEntry(run.config ?? {}, agentId, turn);
  const audio = resolveAudioInputCapability(audioInputApi, run.model);
  if (
    run.thinkLevel === "persistent" ||
    !audio ||
    (audio.acceptsTransport && !audio.acceptsTransport(transport)) ||
    !(await supportedRoute(run.config ?? {}, agentId, run.model, entry))
  ) {
    unavailable();
  }
  const { api, baseUrl, provider, id } = run.model;
  turn.route = { api, baseUrl, provider, id, audio };
}

export function withDictationRequest<T>(
  run: Attempt,
  model: Model,
  transcript: string,
  send: () => T,
): T {
  const turn = pendingAudio(run, model);
  if (!turn) {
    return send();
  }
  if (!transcript.trim() || !matchesRoute(turn.route, model)) {
    unavailable();
  }
  turn.phase = "started";
  return request.run(
    {
      turn,
      transcript: transcript.trim(),
      confirm: () => {
        if (current(turn) === turn) {
          turn.delivery.confirmed = true;
        }
      },
    },
    send,
  );
}

export function dictationBodyObserver() {
  const scope = request.getStore();
  if (!scope) {
    return undefined;
  }
  return {
    onEncoded(body: Uint8Array, state: { onBytes?: (bytes: number) => void }) {
      scope.body = body;
      scope.onBytes = state.onBytes;
      delete state.onBytes;
    },
    onResult(this: void, result: Pick<AssistantMessage, "stopReason" | "errorCode">) {
      if (
        result.stopReason === "error" &&
        result.errorCode === "model_request_body_too_large" &&
        !scope.turn.delivery.confirmed
      ) {
        scope.turn.delivery.sizeFailure = scope.sent ? "audio" : "context";
      }
    },
  };
}

export function claimDictationBody(model: Model, init: RequestInit | undefined) {
  const scope = request.getStore();
  if (!scope) {
    return undefined;
  }
  const { turn, body } = scope;
  if (
    !canAttachDictationAudio() ||
    !turn.wavBase64 ||
    !body ||
    body !== init?.body ||
    scope.sent ||
    !turn.route ||
    model.provider !== turn.route.provider ||
    !modelTransportRoutesPhysicallyMatch(turn.route, model) ||
    init?.method?.toUpperCase() !== "POST"
  ) {
    unavailable();
  }
  scope.sent = true;
  const encoded = turn.route.audio.encode(body, turn.wavBase64, scope.transcript) ?? unavailable();
  turn.wavBase64 = "";
  scope.onBytes?.(encoded.byteLength);
  return {
    body: encoded,
    confirm: scope.confirm,
  };
}
