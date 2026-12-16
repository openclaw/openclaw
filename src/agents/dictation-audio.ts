import { AsyncLocalStorage } from "node:async_hooks";
import { resolveAudioInputApi, type AudioInputApi } from "@openclaw/ai/internal/model-request-body";
import type { Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEnabledDebugProxySettings } from "../proxy-capture/env.js";
import { resolveSessionAuthProfilePreference } from "./auth-profiles/selection-preference.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import type { resolveEffectiveAgentRuntime } from "./thinking-runtime.js";

type Selection = { provider: string; model: string; sessionKey: string };
type Turn = Selection & { runId: string; wavBase64: string };
type Run = { runId?: string; sessionKey?: string };
type Attempt = Run &
  Pick<EmbeddedRunAttemptParams, "replayCurrentTranscript" | "skipPreparedUserTurnMessage">;
type Delivery = { confirmed: boolean };
type Route = Pick<Model, "api" | "baseUrl" | "provider" | "id">;
type Pending = Turn & { delivery: Delivery; route?: Route; phase?: "started" | "continuing" };
const turns = new Map<string, Pending>();
const request = new AsyncLocalStorage<{
  turn: Pending;
  transcript: string;
  body?: Uint8Array;
  onBytes?: (bytes: number) => void;
  sent?: boolean;
}>();

function unavailable(): never {
  throw new Error("Dictation audio could not be delivered. Send the transcript again as text.");
}

function current(run: Run) {
  const turn = run.runId && turns.get(run.runId);
  return turn && turn.sessionKey === run.sessionKey ? turn : undefined;
}

export function isDictationRun(run: Run) {
  return current(run) !== undefined;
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
  transport: unknown,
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
    modelTransportRoutesPhysicallyMatch(entry, model) &&
    (model.api === "openai-completions" ||
      model.api === "google-generative-ai" ||
      (model.api === "openai-responses" && (transport === undefined || transport === "sse")))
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
    sessionEntry?: Parameters<typeof resolveEffectiveAgentRuntime>[0]["sessionEntry"] &
      Parameters<typeof resolveSessionAuthProfileOverrideSource>[0] & {
        sessionId?: string;
      };
  },
): Promise<boolean> {
  try {
    const { cfg, agentId, provider, model: modelId, sessionKey, sessionEntry } = params;
    if (params.thinking === "persistent" || resolveEnabledDebugProxySettings()) {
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
    let transport: unknown;
    if (model.api === "openai-responses") {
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
      transport =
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
    }
    if (!(await supportedRoute(cfg, agentId, model, entry, transport))) {
      return false;
    }
    const { registerProviderStreamForModel } = await import("./provider-stream.js");
    const { createBoundaryAwareStreamFnForModel } = await import("@openclaw/ai/transports");
    const stream =
      registerProviderStreamForModel({ model, cfg, agentDir, workspaceDir }) ??
      createBoundaryAwareStreamFnForModel(model, { cfg, agentDir, workspaceDir });
    return resolveAudioInputApi(stream, model) === model.api;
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
  if (
    run.thinkLevel === "persistent" ||
    audioInputApi !== run.model.api ||
    !(await supportedRoute(run.config ?? {}, agentId, run.model, entry, transport))
  ) {
    unavailable();
  }
  const { api, baseUrl, provider, id } = run.model;
  turn.route = { api, baseUrl, provider, id };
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
  return request.run({ turn, transcript: transcript.trim() }, send);
}

export function dictationBodyObserver() {
  const scope = request.getStore();
  return scope
    ? (body: Uint8Array, state: { onBytes?: (bytes: number) => void }) => {
        scope.body = body;
        scope.onBytes = state.onBytes;
        delete state.onBytes;
      }
    : undefined;
}

function encodeAudio(body: Uint8Array, api: string, data: string, transcript: string) {
  const payload: unknown = JSON.parse(new TextDecoder().decode(body));
  const google = api === "google-generative-ai";
  const responses = api === "openai-responses";
  const rows = isRecord(payload) && payload[google ? "contents" : responses ? "input" : "messages"];
  const row: unknown = Array.isArray(rows) && rows.at(-1);
  if (!isRecord(row) || row.role !== "user") {
    unavailable();
  }
  const key = google ? "parts" : "content";
  const textType = responses ? "input_text" : "text";
  const content = row[key];
  const parts =
    typeof content === "string" && !google ? [{ type: textType, text: content }] : content;
  if (
    !Array.isArray(parts) ||
    !parts.some(
      (part) => isRecord(part) && typeof part.text === "string" && part.text.includes(transcript),
    ) ||
    !parts.every(
      (part) =>
        isRecord(part) && typeof part.text === "string" && (google || part.type === textType),
    )
  ) {
    unavailable();
  }
  row[key] = [
    ...parts,
    google
      ? { inlineData: { mimeType: "audio/wav", data } }
      : { type: "input_audio", input_audio: { format: "wav", data } },
  ];
  return new TextEncoder().encode(JSON.stringify(payload));
}

export function claimDictationBody(model: Model, init: RequestInit | undefined) {
  const scope = request.getStore();
  if (!scope) {
    return undefined;
  }
  const { turn, body } = scope;
  if (
    resolveEnabledDebugProxySettings() ||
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
  const encoded = encodeAudio(body, model.api, turn.wavBase64, scope.transcript);
  turn.wavBase64 = "";
  scope.onBytes?.(encoded.byteLength);
  return {
    body: encoded,
    confirm: () => {
      if (current(turn) === turn) {
        turn.delivery.confirmed = true;
      }
    },
  };
}
