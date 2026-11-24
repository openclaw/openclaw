import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateTtsSpeakParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  assertSecretOwnerAvailable,
  SecretSurfaceUnavailableError,
} from "../../secrets/runtime-degraded-state.js";
import {
  canonicalizeSpeechProviderId,
  getSpeechProvider,
  listSpeechProviders,
} from "../../tts/provider-registry.js";
import { prepareTtsPreferences } from "../../tts/tts-preferences.js";
import { resolvePreparedTtsProvider } from "../../tts/tts-provider-resolution.js";
import { updateTtsPrefsAsync } from "../../tts/tts-settings-write-worker.js";
import { resolveTtsPersonaList, resolveTtsSettingsSnapshotAsync } from "../../tts/tts-settings.js";
import {
  isTtsProviderConfiguredAsync,
  listTtsPersonas,
  resolveExplicitTtsOverridesAsync,
  resolveTtsConfig,
  resolveTtsPrefsPathAsync,
  resolveTtsProviderOrder,
  synthesizeSpeech,
  textToSpeech,
} from "../../tts/tts.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import { withPreparedSessionResolve } from "../sessions-resolve.js";
import { formatForLog } from "../ws-log.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { isStartableMainSession } from "./session-scoped-read.js";
import { inferSpeechMimeType } from "./speech-mime.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

async function resolveTtsGatewayStatusFacts(cfg: OpenClawConfig) {
  const settings = await resolveTtsSettingsSnapshotAsync({
    cfg,
    preparedTtsPreferences: await prepareTtsPreferences(),
  });
  const speechProviders = listSpeechProviders(cfg);
  const configuredByProvider = new Map(
    await Promise.all(
      speechProviders.map(
        async (provider) =>
          [
            provider.id,
            await isTtsProviderConfiguredAsync(settings.config, provider, cfg),
          ] as const,
      ),
    ),
  );
  const provider = resolvePreparedTtsProvider({
    config: settings.config,
    prefs: settings.prefs,
    configuredByProvider,
  });
  return { configuredByProvider, provider, settings, speechProviders };
}

function setTtsEnabledHandler(enabled: boolean): GatewayRequestHandler {
  return async ({ respond, context }) => {
    await respondUnavailableOnThrow(respond, async () => {
      const config = resolveTtsConfig(context.getRuntimeConfig());
      await updateTtsPrefsAsync(await resolveTtsPrefsPathAsync(config), {
        auto: enabled ? "always" : "off",
      });
      respond(true, { enabled });
    });
  };
}

export const ttsHandlers: GatewayRequestHandlers = {
  "tts.status": async ({ respond, context }) => {
    await respondUnavailableOnThrow(respond, async () => {
      const cfg = context.getRuntimeConfig();
      const { configuredByProvider, provider, settings, speechProviders } =
        await resolveTtsGatewayStatusFacts(cfg);
      const fallbackCandidates = resolveTtsProviderOrder(provider, cfg, speechProviders).slice(1);
      await Promise.all(
        fallbackCandidates.map(async (candidate) => {
          if (!configuredByProvider.has(candidate)) {
            configuredByProvider.set(
              candidate,
              await isTtsProviderConfiguredAsync(settings.config, candidate, cfg),
            );
          }
        }),
      );
      const fallbackProviders = fallbackCandidates.filter(
        (candidate) => configuredByProvider.get(candidate) === true,
      );
      // Report configured state per provider so the UI can explain why fallback
      // order differs from the complete provider registry.
      const providerStates = speechProviders.map((candidate) => ({
        id: candidate.id,
        label: candidate.label,
        configured: configuredByProvider.get(candidate.id) === true,
      }));
      respond(true, {
        enabled: settings.autoMode !== "off",
        auto: settings.autoMode,
        provider,
        persona: settings.persona?.id ?? null,
        personas: listTtsPersonas(settings.config).map((entry) => ({
          id: entry.id,
          label: entry.label,
          description: entry.description,
          provider: entry.provider,
        })),
        fallbackProvider: fallbackProviders[0] ?? null,
        fallbackProviders,
        prefsPath: settings.prefsPath,
        providerStates,
      });
    });
  },
  "tts.enable": setTtsEnabledHandler(true),
  "tts.disable": setTtsEnabledHandler(false),
  "tts.convert": async ({ params, respond, context }) => {
    const text = normalizeOptionalString(params.text) ?? "";
    if (!text) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "tts.convert requires text");
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const cfg = context.getRuntimeConfig();
      const channel = normalizeOptionalString(params.channel);
      const providerRaw = normalizeOptionalString(params.provider);
      const modelId = normalizeOptionalString(params.modelId);
      const voiceId = normalizeOptionalString(params.voiceId);
      const config = resolveTtsConfig(cfg, { channelId: channel });
      const prefsPath = await resolveTtsPrefsPathAsync(config);
      let overrides;
      try {
        // Explicit provider/model/voice requests are validated before synthesis
        // and disable fallback so preview calls fail against the requested target.
        overrides = await resolveExplicitTtsOverridesAsync({
          cfg,
          prefsPath,
          channelId: channel,
          provider: providerRaw,
          modelId,
          voiceId,
        });
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)));
        return;
      }
      const result = await textToSpeech({
        text,
        cfg,
        prefsPath,
        channel,
        overrides,
        disableFallback: Boolean(overrides.provider || modelId || voiceId),
      });
      if (result.success && result.audioPath) {
        respond(true, {
          audioPath: result.audioPath,
          provider: result.provider,
          outputFormat: result.outputFormat,
          voiceCompatible: result.voiceCompatible,
        });
        return;
      }
      respondError(respond, ErrorCodes.UNAVAILABLE, result.error ?? "TTS conversion failed");
    });
  },
  // Unlike tts.convert (gateway-local audioPath) this returns the clip inline,
  // so remote clients (mobile apps) can play it without filesystem access.
  "tts.speak": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateTtsSpeakParams, "tts.speak", respond)) {
      return;
    }
    const text = normalizeOptionalString(params.text);
    if (!text) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "tts.speak requires text");
      return;
    }
    try {
      const cfg = context.getRuntimeConfig();
      let agentId: string | undefined;
      if (params.sessionKey) {
        const sessionKey = params.sessionKey;
        const projection = requireSessionRowProjection(context);
        // The lookup applies the caller's session visibility, so a hidden session
        // is rejected like a missing one and its agent's voice stays out of reach.
        const session = await withPreparedSessionResolve(
          {
            projection,
            client,
            p: { key: sessionKey, allowMissing: true },
            isCurrent: () => getSessionRowProjection(context) === projection,
          },
          (resolved) => {
            if (!resolved.ok || "agentId" in resolved) {
              return resolved;
            }
            // As in talk.catalog, a main conversation the caller may start reads in
            // its agent's voice before the first turn creates it.
            const requested = resolveRequestedSessionAgentId(cfg, sessionKey, undefined, "read");
            return "missing" in resolved &&
              requested.ok &&
              isStartableMainSession({ cfg, client, sessionKey, agentId: requested.agentId })
              ? requested
              : undefined;
          },
        );
        if (!session?.ok) {
          respond(
            false,
            undefined,
            session?.error ??
              errorShape(ErrorCodes.INVALID_REQUEST, `No session found: ${sessionKey}`),
          );
          return;
        }
        agentId = session.agentId;
      }
      // synthesizeSpeech enforces the same tts.maxTextLength bound but
      // reports it as a synthesis failure; pre-check to return a request error.
      const maxTextLength = resolveTtsConfig(cfg, agentId).maxTextLength;
      if (text.length > maxTextLength) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `tts.speak text too long (${text.length} chars, max ${maxTextLength})`,
        );
        return;
      }
      assertSecretOwnerAvailable("capability", "tts");
      const result = await synthesizeSpeech({ text, cfg, agentId });
      const provider = normalizeOptionalString(result.provider);
      if (!result.success || !result.audioBuffer || result.audioBuffer.length === 0 || !provider) {
        const primary = result.attempts?.[0];
        const unconfiguredProvider =
          primary?.reasonCode === "not_configured" &&
          primary.personaBinding !== "missing" &&
          !result.attempts?.some((attempt) => attempt.outcome === "failed")
            ? primary.provider
            : undefined;
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          result.error ?? "TTS synthesis failed",
          unconfiguredProvider
            ? { details: { unconfiguredSpeechProvider: unconfiguredProvider } }
            : undefined,
        );
        return;
      }
      respond(true, {
        audioBase64: result.audioBuffer.toString("base64"),
        provider,
        outputFormat: result.outputFormat,
        mimeType: inferSpeechMimeType(result.outputFormat, result.fileExtension),
        fileExtension: result.fileExtension,
      });
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          formatForLog(err),
          err instanceof SecretSurfaceUnavailableError
            ? {
                details: {
                  reason: err.code,
                  ownerKind: err.ownerKind,
                  ownerId: err.ownerId,
                },
              }
            : undefined,
        ),
      );
    }
  },
  "tts.setProvider": async ({ params, respond, context }) => {
    const cfg = context.getRuntimeConfig();
    const provider = canonicalizeSpeechProviderId(
      normalizeOptionalString(params.provider) ?? "",
      cfg,
    );
    if (!provider || !getSpeechProvider(provider, cfg)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "Invalid provider. Use a registered TTS provider id.",
      );
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const config = resolveTtsConfig(cfg);
      const prefsPath = await resolveTtsPrefsPathAsync(config);
      await updateTtsPrefsAsync(prefsPath, { provider });
      respond(true, { provider });
    });
  },
  "tts.personas": async ({ respond, context }) => {
    await respondUnavailableOnThrow(respond, async () => {
      const cfg = context.getRuntimeConfig();
      respond(true, await resolveTtsPersonaList(cfg));
    });
  },
  "tts.setPersona": async ({ params, respond, context }) => {
    const cfg = context.getRuntimeConfig();
    const rawPersona = normalizeOptionalString(params.persona);
    await respondUnavailableOnThrow(respond, async () => {
      const config = resolveTtsConfig(cfg);
      const prefsPath = await resolveTtsPrefsPathAsync(config);
      if (!rawPersona || ["off", "none", "default"].includes(rawPersona.toLowerCase())) {
        await updateTtsPrefsAsync(prefsPath, { persona: null });
        respond(true, { persona: null });
        return;
      }
      const persona = listTtsPersonas(config).find(
        (entry) => entry.id === rawPersona.toLowerCase(),
      );
      if (!persona) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Invalid persona. Use a configured TTS persona id.",
        );
        return;
      }
      // Persist only the canonical configured id; labels/aliases stay in config
      // so preference files remain stable across copy changes.
      await updateTtsPrefsAsync(prefsPath, { persona: persona.id });
      respond(true, { persona: persona.id });
    });
  },
  "tts.providers": async ({ respond, context }) => {
    await respondUnavailableOnThrow(respond, async () => {
      const cfg = context.getRuntimeConfig();
      const { configuredByProvider, provider, speechProviders } =
        await resolveTtsGatewayStatusFacts(cfg);
      respond(true, {
        providers: speechProviders.map((candidate) => ({
          id: candidate.id,
          name: candidate.label,
          configured: configuredByProvider.get(candidate.id) === true,
          models: [...(candidate.models ?? [])],
          voices: [...(candidate.voices ?? [])],
        })),
        active: provider,
      });
    });
  },
};
