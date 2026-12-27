import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  type TalkCatalogParams,
  validateTalkCatalogParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import {
  resolveAgentDir,
  resolveEffectiveAgentDir,
  tryResolveAmbientOwnerAgentId,
} from "../../../agents/agent-scope-config.js";
import { AgentSelectionRequiredError } from "../../../agents/agent-scope.js";
import {
  DEFAULT_OAUTH_REFRESH_MARGIN_MS,
  hasUsableOAuthCredential,
  hasRefreshableOAuthGrant,
} from "../../../agents/auth-profiles/credential-state.js";
import { resolveAuthProfileEligibility } from "../../../agents/auth-profiles/order.js";
import {
  getRuntimeAuthProfileStoreSnapshotsRevision,
  getRuntimeAuthProfileStoreCredentialsRevision,
  prepareRuntimeAuthProfileStoreSnapshotReader,
} from "../../../agents/auth-profiles/runtime-snapshots.js";
import { loadAuthProfileStoreForRuntimeAsync } from "../../../agents/auth-profiles/store-runtime.js";
import { resolveLegacyInheritedAuthAgentId } from "../../../agents/legacy-inherited-auth-dir.js";
import { resolveProviderIdForAuth } from "../../../agents/provider-auth-aliases.js";
import { signInNeedsApiKeyForVoice } from "../../../agents/voice-sign-in-policy.js";
import { collectConfigRuntimeEnvVars, envSnapshotKey } from "../../../config/config-env-values.js";
import { getRuntimeConfigSnapshotMetadata } from "../../../config/runtime-snapshot.js";
import { resolveActiveTalkProviderConfig } from "../../../config/talk.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { isUnresolvedSecretInputError } from "../../../config/types.secrets.js";
import { resolveConfiguredMediaEntryCapabilities } from "../../../media-understanding/entry-capabilities.js";
import { resolveProviderRawConfig } from "../../../plugin-sdk/provider-selection-runtime.js";
import { getCurrentPluginMetadataSnapshot } from "../../../plugins/current-plugin-metadata-snapshot.js";
import { getPluginRegistryVersion } from "../../../plugins/runtime-state.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  getPluginRegistryForContext,
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import { tryBeginGatewayIndependentRootWorkAdmission } from "../../../process/gateway-work-admission.js";
import {
  assertSecretOwnerAvailable,
  isSecretOwnerAvailable,
} from "../../../secrets/runtime-degraded-state.js";
import { getActiveSecretsRuntimeSnapshotRevisionState } from "../../../secrets/runtime-state.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import { operatorScopeSatisfied } from "../../../shared/operator-scope-compat.js";
import { resolveTalkSessionAgentId } from "../../../talk/agent-target.js";
import {
  projectInternalRealtimeVoicePublicProjection,
  readInternalRealtimeVoiceProviderApi,
  resolveRealtimeVoiceProviderBrain,
  type InternalRealtimeVoiceProviderCapabilities,
} from "../../../talk/provider-internal.js";
import {
  canonicalizeRealtimeVoiceProviderId,
  listRealtimeVoiceProviders,
} from "../../../talk/provider-registry.js";
import {
  isRealtimeVoiceProviderConfiguredAsync,
  resolveConfiguredRealtimeVoiceProviderAsync,
  resolveRealtimeVoiceProviderCapabilitiesAsync,
} from "../../../talk/provider-resolver.js";
import {
  canonicalizeSpeechProviderId,
  listSpeechProviders,
} from "../../../tts/provider-registry.js";
import { isTtsProviderConfiguredAsync, resolveTtsConfig } from "../../../tts/tts.js";
import { READ_SCOPE } from "../../operator-scopes.js";
import { isStartableMainSession } from "../../server-methods/session-scoped-read.js";
import type { GatewayRequestContext, GatewayRequestHandler } from "../../server-methods/types.js";
import { assertValidParams } from "../../server-methods/validation.js";
import { getSessionRowProjection } from "../../session-row-projection-access.js";
import { withPreparedSessionResolve } from "../../sessions-resolve.js";
import { formatForLog } from "../../ws-log.js";
import { buildTalkRealtimeConfig } from "../session-config.js";
import {
  buildTalkTranscriptionCatalog,
  type TalkTranscriptionMetadata,
  resolveCatalogProviderSelection,
  settleTalkCatalogTasks,
} from "./provider-catalog.js";
import { buildTalkTtsConfig } from "./speech-config.js";

type TalkCatalogSnapshot = Awaited<ReturnType<typeof buildTalkCatalog>>;
type TalkCatalogEntry = {
  route: readonly unknown[];
  ownerConfig: OpenClawConfig;
  owners: ReturnType<typeof dictationOwners>;
  cached?: {
    catalog: TalkCatalogSnapshot;
    validity?: {
      config: OpenClawConfig;
      metadata: ReturnType<typeof getCurrentPluginMetadataSnapshot>;
      profileChange?: () => boolean;
    };
  };
  revision?: readonly unknown[];
  voiceInputs?: readonly unknown[];
  refreshAfter: number;
  pending?: Promise<void>;
  voicePending?: Promise<void>;
  transcriptionSettled?: boolean;
  superseded?: boolean;
  ready?: Promise<void>;
};
const talkCatalogs = new WeakMap<object, Map<string, TalkCatalogEntry>>();
const CATALOG_REFRESH_MS = 30_000;
const CATALOG_REFRESH_DEADLINE_MS = 5_000;

function dictationProviders(
  snapshot: TalkCatalogSnapshot,
  config: OpenClawConfig,
  metadata: ReturnType<typeof getCurrentPluginMetadataSnapshot>,
  kind?: "streaming" | "media",
) {
  const metadataSnapshot = metadata ?? { plugins: [] };
  const group = snapshot.transcription;
  const file = group.source === "media-understanding";
  const ids = new Set<string>();
  for (const provider of [
    ...(kind === "media" ? [] : file ? (group.streamingProviders ?? []) : group.providers),
    ...(kind === "streaming" ? [] : file ? group.providers : (group.mediaProviders ?? [])),
  ]) {
    ids.add(resolveProviderIdForAuth(String(provider.id), { config, metadataSnapshot }));
    if ("aliases" in provider && Array.isArray(provider.aliases)) {
      for (const alias of provider.aliases) {
        ids.add(String(alias).toLowerCase());
      }
    }
  }
  return (id: string, storedCredential = false) =>
    ids.has(resolveProviderIdForAuth(id, { config, storedCredential, metadataSnapshot }));
}

function dictationOwners(config: OpenClawConfig, agentId: string) {
  const owner = tryResolveAmbientOwnerAgentId(config);
  return {
    owner,
    streaming: owner && resolveEffectiveAgentDir(config, owner),
    media: resolveEffectiveAgentDir(config, agentId),
    inherited: resolveEffectiveAgentDir(config, resolveLegacyInheritedAuthAgentId(config)),
  };
}

function captureDictationProfiles(owners: ReturnType<typeof dictationOwners>) {
  const capture = (dir: string | undefined) => {
    if (!dir) {
      return undefined;
    }
    const read = prepareRuntimeAuthProfileStoreSnapshotReader(
      dir,
      () => owners.inherited,
      process.env,
    );
    return { read, store: read() };
  };
  return {
    now: Date.now(),
    version: getRuntimeAuthProfileStoreSnapshotsRevision(),
    streaming: capture(owners.streaming),
    media: capture(owners.media),
  };
}

function watchDictationProfiles(
  snapshot: TalkCatalogSnapshot,
  baseline: ReturnType<typeof captureDictationProfiles>,
  config: OpenClawConfig,
  metadata: ReturnType<typeof getCurrentPluginMetadataSnapshot>,
) {
  const group = snapshot.transcription;
  const file = group.source === "media-understanding";
  let expiresAt = Infinity;
  const readers = (["streaming", "media"] as const).flatMap((kind) => {
    const source = baseline[kind];
    const rows =
      kind === "media"
        ? file
          ? group.providers
          : group.mediaProviders
        : file
          ? group.streamingProviders
          : group.providers;
    if (!source || !rows?.length) {
      return [];
    }
    const relevant = dictationProviders(snapshot, config, metadata, kind);
    const metadataSnapshot = metadata ?? { plugins: [] };
    const { read } = source;
    const facts = (store: ReturnType<typeof read>, now: number) => {
      if (!store) {
        return [[], []];
      }
      return [
        Object.entries(store.order ?? {}).filter(([id]) => relevant(id)),
        Object.entries(store.profiles)
          .filter(([, profile]) => relevant(profile.provider, true))
          .map(([profileId, profile]) => {
            const deadline =
              profile.type === "token"
                ? profile.expires
                : profile.type === "oauth"
                  ? profile.refreshExpiresAt
                  : undefined;
            if (kind === "media" && profile.type === "oauth" && profile.expires !== undefined) {
              const accessDeadline = profile.expires - DEFAULT_OAUTH_REFRESH_MARGIN_MS;
              if (accessDeadline > now) {
                expiresAt = Math.min(expiresAt, accessDeadline);
              }
            }
            if (deadline !== undefined && deadline > now) {
              expiresAt = Math.min(expiresAt, deadline);
            }
            return [
              profileId,
              profile.provider,
              profile.type,
              profile.type === "oauth" ? profile.authFlow : undefined,
              kind === "media" && profile.type === "oauth"
                ? [
                    hasUsableOAuthCredential(profile, { now }),
                    hasRefreshableOAuthGrant(profile, now),
                  ]
                : undefined,
              resolveAuthProfileEligibility({
                cfg: config,
                authAliasLookupParams: { metadataSnapshot },
                now,
                store,
                provider: resolveProviderIdForAuth(profile.provider, {
                  config,
                  storedCredential: true,
                  metadataSnapshot,
                }),
                profileId,
              }).eligible,
            ];
          }),
      ];
    };
    return [
      { original: facts(source.store, baseline.now), current: () => facts(read(), Date.now()) },
    ];
  });
  if (!readers.length) {
    return undefined;
  }
  let version = baseline.version;
  const original = readers.map((reader) => reader.original);
  return () => {
    const next = getRuntimeAuthProfileStoreSnapshotsRevision();
    if (version === next && Date.now() < expiresAt) {
      return false;
    }
    version = next;
    expiresAt = Infinity;
    return !isDeepStrictEqual(
      original,
      readers.map((reader) => reader.current()),
    );
  };
}

function dictationSettingsChanged(entry: TalkCatalogEntry, config: OpenClawConfig) {
  if (!entry.cached?.validity || entry.cached.validity.config === config) {
    return false;
  }
  const { catalog: snapshot, validity } = entry.cached;
  const previous = validity.config;
  const metadata = getCurrentPluginMetadataSnapshot({ config, allowSynchronousPolicyRead: false });
  if (
    (!metadata || !validity.metadata) &&
    !isDeepStrictEqual(previous.plugins?.load, config.plugins?.load)
  ) {
    return true;
  }
  const registry = getPluginRegistryForContext();
  const pluginIds = new Set([
    ...(metadata?.owners.contracts.get("realtimeTranscriptionProviders") ?? []),
    ...(metadata?.owners.contracts.get("mediaUnderstandingProviders") ?? []),
    ...(registry?.realtimeTranscriptionProviders ?? []).map((row) => row.pluginId),
    ...(registry?.mediaUnderstandingProviders ?? []).map((row) => row.pluginId),
  ]);
  const active = snapshot.transcription.activeProvider;
  if (active) {
    pluginIds.add(active);
  }
  const relevantPlugin = (id: string) => pluginIds.has(id);
  const envNames = new Set<string>();
  for (const prepared of [validity.metadata, metadata]) {
    if (!prepared) {
      continue;
    }
    const relevant = dictationProviders(snapshot, config, prepared);
    for (const id of pluginIds) {
      for (const provider of prepared.byPluginId.get(id)?.setup?.providers ?? []) {
        if (relevant(provider.id)) {
          for (const name of provider.envVars ?? []) {
            envNames.add(envSnapshotKey(name));
          }
        }
      }
    }
  }
  const settings = (cfg: OpenClawConfig) => {
    const prepared = cfg === previous ? validity.metadata : metadata;
    const relevant = dictationProviders(snapshot, cfg, prepared);
    const media = dictationProviders(snapshot, cfg, prepared, "media");
    const allow = cfg.plugins?.allow;
    return [
      Object.entries(collectConfigRuntimeEnvVars(cfg))
        .map(([name, value]) => [envSnapshotKey(name), value] as const)
        .filter(([key]) => {
          if (envNames.has(key)) {
            return true;
          }
          const provider = /^(.+?)(?:_REALTIME_BASE_URL|_BASE_URL|_API_KEY)$/.exec(key)?.[1];
          return provider && relevant(provider.toLowerCase().replaceAll("_", "-"));
        }),
      cfg.plugins?.enabled,
      allow?.length ? allow.filter(relevantPlugin).toSorted() : undefined,
      (cfg.plugins?.deny ?? []).filter(relevantPlugin).toSorted(),
      [...pluginIds].map((id) => cfg.plugins?.entries?.[id]),
      Object.entries(cfg.auth?.order ?? {}).filter(([id]) => relevant(id)),
      Object.entries(cfg.auth?.profiles ?? {}).filter(([, profile]) =>
        relevant(profile.provider, true),
      ),
      Object.entries(cfg.models?.providers ?? {})
        .filter(([id]) => relevant(id))
        .map(([id, provider]) => [
          id,
          provider.apiKey,
          provider.auth,
          media(id) ? [provider.baseUrl, provider.headers, provider.request] : undefined,
        ]),
    ];
  };
  return !isDeepStrictEqual(settings(previous), settings(config));
}

function supersedeCatalog(entry: TalkCatalogEntry) {
  entry.superseded = true;
  if (entry.cached) {
    entry.cached.validity = undefined;
  }
}

function readTalkCatalog(
  context: GatewayRequestContext,
  config: OpenClawConfig,
  params: TalkCatalogParams,
): TalkCatalogEntry | undefined {
  const agentId = resolveTalkSessionAgentId(config, params.sessionKey);
  const resolver = context.resolveGatewayContext
    ? getCanonicalGatewayContextResolver(context.resolveGatewayContext)
    : undefined;
  const owner = resolver ?? context.getRuntimeConfig;
  const lifetime = resolver ? getGatewayContextLifetime(resolver).signal : undefined;
  if (lifetime?.aborted) {
    return undefined;
  }
  let entries = talkCatalogs.get(owner);
  if (!entries) {
    const ownedEntries = new Map<string, TalkCatalogEntry>();
    entries = ownedEntries;
    talkCatalogs.set(owner, entries);
    lifetime?.addEventListener("abort", () => ownedEntries.clear(), { once: true });
  }
  const key = JSON.stringify([agentId, params.provider?.trim(), params.model?.trim()]);
  let entry = entries.get(key);
  const owners = entry?.ownerConfig === config ? entry.owners : dictationOwners(config, agentId);
  const route = [
    owners,
    config.talk?.transcription?.provider,
    config.plugins?.entries?.["voice-call"]?.config?.streaming,
    config.agents?.defaults?.voiceModel,
    config.tools?.media?.audio,
    (config.tools?.media?.models ?? []).filter(
      (model) => resolveConfiguredMediaEntryCapabilities(model)?.includes("audio") ?? true,
    ),
  ];
  const pendingVoice =
    entry?.transcriptionSettled && entry.cached && !entry.voicePending ? entry.pending : undefined;
  const invalidated =
    entry &&
    (entry.superseded ||
      !isDeepStrictEqual(entry.route, route) ||
      dictationSettingsChanged(entry, config) ||
      entry.cached?.validity?.profileChange?.());
  if (!entry || invalidated || (pendingVoice && Date.now() >= entry.refreshAfter)) {
    if (entry && pendingVoice) {
      entry.voicePending = pendingVoice;
      entry.pending = undefined;
      void pendingVoice.then(() => {
        const current = entries.get(key);
        if (current?.voicePending === pendingVoice) {
          current.voicePending = undefined;
          if (!current.cached?.validity) {
            current.refreshAfter = 0;
          }
        }
      });
    }
    if (entry?.pending) {
      supersedeCatalog(entry);
      return entry;
    }
    if (!entry && entries.size >= 64) {
      const oldest = [...entries].find(
        ([, candidate]) => !candidate.pending && !candidate.voicePending,
      );
      if (!oldest) {
        return undefined;
      }
      entries.delete(oldest[0]);
    }
    entry = {
      route,
      owners,
      ownerConfig: config,
      cached: invalidated && entry?.cached ? { catalog: entry.cached.catalog } : entry?.cached,
      voicePending: entry?.voicePending,
      refreshAfter: 0,
    };
    entries.set(key, entry);
  }
  entry.ownerConfig = config;
  const registry = getPluginRegistryForContext();
  const metadataSnapshot = getCurrentPluginMetadataSnapshot({
    config,
    allowSynchronousPolicyRead: false,
  });
  const voiceInputs = [
    registry,
    getPluginRegistryVersion(registry),
    getRuntimeAuthProfileStoreCredentialsRevision(),
    getActiveSecretsRuntimeSnapshotRevisionState(),
    isSecretOwnerAvailable("capability", "talk:speech"),
    isSecretOwnerAvailable("capability", "talk:realtime"),
  ];
  const revision = [
    config,
    getRuntimeConfigSnapshotMetadata()?.revision,
    metadataSnapshot,
    ...voiceInputs,
  ];
  if (
    !entry.pending &&
    (Date.now() >= entry.refreshAfter ||
      !entry.revision?.every((value, index) => value === revision[index]))
  ) {
    const retained = entry;
    retained.transcriptionSettled = false;
    const started = Date.now();
    const phases: Record<string, number> = {};
    const running = new Set<string>();
    const measure = async <T>(phase: string, run: () => Promise<T>): Promise<T> => {
      const start = Date.now();
      running.add(phase);
      try {
        return await run();
      } finally {
        running.delete(phase);
        phases[phase] = Date.now() - start;
      }
    };
    retained.revision = revision;
    retained.voiceInputs = voiceInputs;
    retained.refreshAfter = started + CATALOG_REFRESH_MS;
    let reachDeadline = () => {};
    const deadlineReached = new Promise<void>((resolve) => {
      reachDeadline = resolve;
    });
    retained.pending = runInDetachedAsyncContext(async () => {
      const admission = tryBeginGatewayIndependentRootWorkAdmission("talk-catalog-refresh", {
        detachedWork: true,
      });
      if (!admission) {
        retained.refreshAfter = 0;
        return;
      }
      let expired = false;
      const logSlow = (outcome: string) => {
        const elapsedMs = Date.now() - started;
        if (elapsedMs >= 1_000 || outcome === "failed") {
          context.logGateway?.warn(
            `talk.catalog refresh ${outcome} elapsedMs=${elapsedMs} phases=${JSON.stringify(phases)} waiting=${[...running].join(",")}`,
          );
        }
      };
      const deadline = setTimeout(() => {
        expired = true;
        logSlow("deadline");
        reachDeadline();
      }, CATALOG_REFRESH_DEADLINE_MS);
      deadline.unref();
      try {
        const metadataRead =
          metadataSnapshot ??
          (config.plugins?.enabled === false
            ? undefined
            : admission.run(async () => {
                const { resolvePluginMetadataSnapshotAsync } =
                  await import("../../../plugins/plugin-metadata-snapshot.js");
                return resolvePluginMetadataSnapshotAsync({ config });
              }));
        const pendingMetadata = Promise.resolve(metadataRead);
        pendingMetadata.catch(() => undefined);
        let preparedMetadata = metadataSnapshot;
        const baseline = captureDictationProfiles(owners);
        const dictationOnly = retained.voicePending ? retained.cached?.catalog : undefined;
        const publish = (snapshot: TalkCatalogSnapshot) => {
          if (lifetime?.aborted || retained.superseded || entries.get(key) !== retained) {
            return;
          }
          const changed = watchDictationProfiles(snapshot, baseline, config, preparedMetadata);
          if (changed?.()) {
            supersedeCatalog(retained);
            return;
          }
          const current = retained.cached?.catalog;
          const next =
            dictationOnly && current
              ? { ...current, transcription: snapshot.transcription }
              : snapshot;
          retained.cached = {
            catalog: current && isDeepStrictEqual(current, next) ? current : next,
            validity: { config, metadata: preparedMetadata, profileChange: changed },
          };
        };
        const build = () =>
          buildTalkCatalog(
            config,
            params,
            measure,
            Boolean(retained.cached?.validity),
            async (transcription) => {
              preparedMetadata = await pendingMetadata;
              retained.transcriptionSettled = true;
              const previous = retained.cached?.catalog;
              if (!previous || lifetime?.aborted || entries.get(key) !== retained) {
                return;
              }
              if (transcription) {
                publish({ ...previous, transcription });
              }
              if (retained.superseded && !retained.voicePending) {
                const replacement = readTalkCatalog(context, context.getRuntimeConfig(), params);
                if (replacement && replacement !== retained && replacement.ready) {
                  void replacement.ready.then(reachDeadline, reachDeadline);
                  return;
                }
              }
              reachDeadline();
            },
            dictationOnly,
            Boolean(retained.cached && !retained.cached.validity),
            pendingMetadata,
          );
        const snapshot = await admission.run(() =>
          withPluginRuntimeGatewayContextResolver(
            resolver,
            () =>
              metadataSnapshot
                ? withPluginRuntimeGenerationScope(
                    { metadataSnapshot, pluginRegistry: registry ?? undefined },
                    build,
                  )
                : withPluginRuntimeRegistryScope(registry ?? undefined, build),
            { inheritRequestScope: false },
          ),
        );
        const latest = entries.get(key);
        if (
          latest &&
          latest !== retained &&
          retained.voicePending &&
          latest.voicePending === retained.voicePending &&
          !lifetime?.aborted
        ) {
          const withoutDictation = (cfg: OpenClawConfig) => ({
            ...cfg,
            talk: { ...cfg.talk, transcription: undefined },
          });
          if (
            isDeepStrictEqual(withoutDictation(config), withoutDictation(latest.ownerConfig)) &&
            voiceInputs.every((value, index) => value === latest.voiceInputs?.[index])
          ) {
            if (latest.cached) {
              latest.cached.catalog = {
                ...latest.cached.catalog,
                speech: snapshot.speech,
                realtime: snapshot.realtime,
              };
            }
          } else {
            latest.refreshAfter = 0;
          }
        } else {
          publish(snapshot);
        }
        if (!expired) {
          logSlow("completed");
        }
      } catch {
        logSlow("failed");
      } finally {
        clearTimeout(deadline);
        admission.release();
      }
    }).finally(() => {
      if (entries.get(key) !== retained) {
        return;
      }
      retained.pending = undefined;
      if (retained.superseded && !lifetime?.aborted) {
        retained.superseded = false;
        retained.refreshAfter = 0;
        try {
          readTalkCatalog(context, context.getRuntimeConfig(), params);
        } catch {
          context.logGateway?.warn("talk.catalog could not schedule a replacement refresh");
        }
      } else if (!retained.cached?.validity) {
        retained.refreshAfter = Date.now() + 1_000;
      }
    });
    retained.ready = Promise.race([retained.pending, deadlineReached]);
  }
  return entry;
}

async function buildTalkCatalog(
  config: OpenClawConfig,
  params: TalkCatalogParams,
  measure: <T>(phase: string, run: () => Promise<T>) => Promise<T>,
  hasSnapshot: boolean,
  onTranscription: (
    value?: Awaited<ReturnType<typeof buildTalkTranscriptionCatalog>>,
  ) => Promise<void>,
  warm: Omit<Awaited<ReturnType<typeof assembleVoiceCatalog>>, "transcription"> | undefined,
  hasWarmSiblings: boolean,
  metadata: Promise<TalkTranscriptionMetadata | undefined>,
) {
  const onReadinessError = (error: unknown): false => {
    if (hasSnapshot) {
      throw error;
    }
    return false;
  };
  const onSiblingError = (error: unknown): false => {
    if (hasWarmSiblings) {
      throw error;
    }
    return onReadinessError(error);
  };
  const realtimeAgentId = resolveTalkSessionAgentId(config, params.sessionKey);
  const pendingAuthStore = loadAuthProfileStoreForRuntimeAsync(
    resolveAgentDir(config, realtimeAgentId),
    { readOnly: true, allowKeychainPrompt: false },
  );
  const transcriptionRead = measure("transcription", async () => {
    let current: Awaited<ReturnType<typeof buildTalkTranscriptionCatalog>> | undefined;
    try {
      const [result, store] = await settleTalkCatalogTasks([
        buildTalkTranscriptionCatalog(config, realtimeAgentId, onReadinessError, metadata),
        pendingAuthStore,
      ]);
      current = { ...result, providers: markApiKeyRequired(store, result.providers) };
      return current;
    } finally {
      await onTranscription(current);
    }
  });
  if (warm) {
    const [transcription] = await settleTalkCatalogTasks([transcriptionRead, pendingAuthStore]);
    return { ...warm, transcription };
  }
  const [transcription, siblings, authStore] = await settleTalkCatalogTasks([
    transcriptionRead,
    discoverTalkVoiceProviders(config, params, realtimeAgentId, measure, onSiblingError),
    pendingAuthStore,
  ]);
  return assembleVoiceCatalog(siblings, transcription, authStore);
}

function markApiKeyRequired<T extends Record<string, unknown>>(
  authStore: Awaited<ReturnType<typeof loadAuthProfileStoreForRuntimeAsync>>,
  entries: T[],
): T[] {
  return entries.map((entry) =>
    entry.configured === false && signInNeedsApiKeyForVoice(authStore, String(entry.id))
      ? { ...entry, apiKeyRequired: true }
      : entry,
  );
}

function assembleVoiceCatalog(
  siblings: Awaited<ReturnType<typeof discoverTalkVoiceProviders>>,
  transcription: Awaited<ReturnType<typeof buildTalkTranscriptionCatalog>>,
  authStore: Awaited<ReturnType<typeof loadAuthProfileStoreForRuntimeAsync>>,
) {
  const {
    speechProviders,
    realtimeProviders,
    realtimeSelection,
    activeSpeechProvider,
    activeRealtimeProvider,
  } = siblings;
  return {
    modes: ["realtime", "stt-tts", "transcription"],
    transports: ["webrtc", "provider-websocket", "gateway-relay", "managed-room"],
    brains: ["agent-consult", "direct-tools", "none"],
    speech: {
      ready:
        speechProviders.find((provider) => provider.id === activeSpeechProvider)?.configured ===
        true,
      ...(activeSpeechProvider ? { activeProvider: activeSpeechProvider } : {}),
      providers: markApiKeyRequired(authStore, speechProviders),
    },
    transcription,
    realtime: {
      ready: realtimeSelection.ready,
      ...(activeRealtimeProvider ? { activeProvider: activeRealtimeProvider } : {}),
      providers: markApiKeyRequired(authStore, realtimeProviders),
    },
  };
}

async function discoverTalkVoiceProviders(
  config: OpenClawConfig,
  params: TalkCatalogParams,
  realtimeAgentId: string,
  measure: <T>(phase: string, run: () => Promise<T>) => Promise<T>,
  onSiblingError: (error: unknown) => false,
) {
  const talkResolved = resolveActiveTalkProviderConfig(config.talk);
  const activeSpeechProvider = canonicalizeSpeechProviderId(talkResolved?.provider, config);
  const requestedProvider = normalizeOptionalString(params.provider);
  const requestedModel = normalizeOptionalString(params.model);
  const realtimeConfig = await measure("realtimeConfig", () =>
    buildTalkRealtimeConfig(config, requestedProvider, requestedModel),
  );
  const realtimeProviderIds = [
    ...(requestedProvider ? [requestedProvider] : []),
    ...Object.keys(realtimeConfig.providers),
  ];
  const realtimeSurface =
    realtimeConfig.transport === "gateway-relay" ? "gateway-relay" : "browser-session";
  const realtimeResolveContext = {
    cfg: config,
    agentId: realtimeAgentId,
    surface: realtimeSurface,
    ...(realtimeSurface === "gateway-relay"
      ? { autoRespondToAudio: realtimeConfig.consultRouting !== "force-agent-consult" }
      : {}),
  } as const;
  const realtimeModel = requestedModel ?? realtimeConfig.model;
  const realtimeModelOverride = realtimeModel
    ? { providerConfigOverrides: { model: realtimeModel } }
    : {};
  const realtimeSelection = await measure("realtimeSelection", () =>
    resolveCatalogProviderSelection(
      canonicalizeRealtimeVoiceProviderId(realtimeConfig.provider, config),
      async () => {
        assertSecretOwnerAvailable("capability", "talk:realtime");
        return resolveConfiguredRealtimeVoiceProviderAsync({
          ...realtimeResolveContext,
          configuredProviderId: realtimeConfig.provider,
          providerConfigs: realtimeConfig.providers,
          ...realtimeModelOverride,
          defaultModel: realtimeConfig.model,
        });
      },
    ),
  );
  const activeRealtimeProvider = realtimeSelection.activeProvider;
  const speechAvailable = isSecretOwnerAvailable("capability", "talk:speech");

  const [speechProviders, realtimeProviders] = await settleTalkCatalogTasks([
    measure("speech", () =>
      settleTalkCatalogTasks(
        listSpeechProviders(config).map(async (provider) => {
          let configured = false;
          if (speechAvailable) {
            const setup =
              provider.id === activeSpeechProvider ? buildTalkTtsConfig(config) : undefined;
            const effectiveConfig = setup && !("error" in setup) ? setup.cfg : config;
            const effectiveTts = resolveTtsConfig(effectiveConfig);
            effectiveTts.timeoutMs = Math.min(effectiveTts.timeoutMs, CATALOG_REFRESH_DEADLINE_MS);
            effectiveTts.timeoutMsSource = "config";
            configured = await isTtsProviderConfiguredAsync(
              effectiveTts,
              provider,
              undefined,
              onSiblingError,
            );
          }
          const entry: Record<string, unknown> = {
            id: provider.id,
            label: provider.label,
            configured,
            modes: ["stt-tts"],
            transports: ["managed-room"],
            brains: ["agent-consult"],
          };
          if (provider.models) {
            entry.models = [...provider.models];
          }
          if (provider.aliases?.length) {
            entry.aliases = [...provider.aliases];
          }
          if (provider.voices) {
            entry.voices = [...provider.voices];
          }
          return entry;
        }),
      ),
    ),
    measure("realtimeProviders", () =>
      settleTalkCatalogTasks(
        listRealtimeVoiceProviders(config, realtimeProviderIds).map(async (provider) => {
          let available = isSecretOwnerAvailable("capability", "talk:realtime");
          const selected =
            available && provider.id === activeRealtimeProvider
              ? realtimeSelection.resolved
              : undefined;
          const rawConfig = resolveProviderRawConfig({
            providerConfigs: realtimeConfig.providers ?? {},
            providerId: provider.id,
            providerAliases: provider.aliases,
            configuredProviderId:
              provider.id === activeRealtimeProvider ? realtimeConfig.provider : undefined,
          });
          const model =
            provider.id === activeRealtimeProvider ? realtimeModel : realtimeConfig.model;
          const rawConfigWithModel = model ? { ...rawConfig, model } : rawConfig;
          const resolveConfig = async (rawInput: typeof rawConfig) => {
            if (!available) {
              return rawInput;
            }
            const context = { ...realtimeResolveContext, rawConfig: rawInput };
            try {
              return (
                (await (provider.resolveConfigAsync?.(context) ??
                  provider.resolveConfig?.(context))) ?? rawInput
              );
            } catch (error) {
              if (selected || !isUnresolvedSecretInputError(error)) {
                throw error;
              }
              available = false;
              return rawInput;
            }
          };
          const providerConfig =
            selected?.providerConfig ?? (await resolveConfig(rawConfigWithModel));
          const hints = projectInternalRealtimeVoicePublicProjection({
            provider,
            providerId: provider.id,
            providerConfig,
            config: { model: providerConfig.model },
          }).clientHints;
          const gatewayControlsModel =
            hints?.control === "gateway-control-v1" && hints.modelSource === "gateway";
          const capabilities: InternalRealtimeVoiceProviderCapabilities | undefined = selected
            ? selected.capabilities
            : available
              ? await resolveRealtimeVoiceProviderCapabilitiesAsync({
                  provider,
                  providerConfig,
                  cfg: config,
                  agentId: realtimeAgentId,
                  surface: realtimeSurface,
                })
              : gatewayControlsModel
                ? undefined
                : provider.capabilities;
          const supportsBrowserSession = Boolean(
            capabilities?.supportsBrowserSession ?? provider.createBrowserSession,
          );
          const entry: Record<string, unknown> = {
            id: provider.id,
            label: provider.label,
            configured:
              available &&
              (selected !== undefined ||
                (await isRealtimeVoiceProviderConfiguredAsync({
                  provider,
                  cfg: config,
                  providerConfig,
                  agentId: realtimeAgentId,
                  surface: realtimeSurface,
                }).catch(onSiblingError))),
            modes: ["realtime"],
            brains: [
              resolveRealtimeVoiceProviderBrain(
                capabilities,
                supportsBrowserSession ? realtimeSurface : "gateway-relay",
              ),
            ],
            supportsBrowserSession,
          };
          if (entry.configured && realtimeSurface === "browser-session") {
            const authRoute = await readInternalRealtimeVoiceProviderApi(provider)
              ?.resolveBrowserSessionAuthRoute?.({
                cfg: config,
                providerConfig,
                agentId: realtimeAgentId,
              })
              .catch(() => undefined);
            if (authRoute) {
              entry.authRoute = authRoute;
            }
          }
          // Gateway-controlled agent calls require their configured model and have a
          // model-specific voice catalog. The provider's discovery defaults describe other routes.
          if (!gatewayControlsModel) {
            const { model: _model, ...defaultRawConfig } = rawConfig;
            const defaultProviderConfig =
              rawConfigWithModel.model === undefined
                ? providerConfig
                : await resolveConfig(defaultRawConfig);
            const defaultModel =
              normalizeOptionalString(defaultProviderConfig.model) ?? provider.defaultModel;
            if (defaultModel) {
              entry.defaultModel = defaultModel;
            }
            if (provider.models?.length) {
              entry.models = [...provider.models];
            }
            if (provider.voices) {
              entry.voices = [...provider.voices];
            }
          }
          if (capabilities?.voices) {
            entry.activeVoices = [...capabilities.voices];
            if (gatewayControlsModel) {
              // Config editors with the explicit private selector consume the public voice list.
              entry.voices = entry.activeVoices;
            }
          }
          if (capabilities?.voiceSelectionPolicy) {
            entry.activeVoiceSelectionPolicy = capabilities.voiceSelectionPolicy;
          }
          if (capabilities?.voicesByModel) {
            entry.voicesByModel = capabilities.voicesByModel;
          }
          if (capabilities?.modelFamilySettings) {
            entry.modelFamilySettings = capabilities.modelFamilySettings;
          }
          if (provider.aliases?.length) {
            entry.aliases = [...provider.aliases];
          }
          if (capabilities?.transports) {
            entry.transports = [...capabilities.transports];
          }
          for (const key of ["inputAudioFormats", "outputAudioFormats"] as const) {
            const formats = capabilities?.[key];
            if (formats) {
              entry[key] = formats.map((format) => Object.assign({}, format));
            }
          }
          for (const key of [
            "supportsBargeIn",
            "supportsToolCalls",
            "supportsVideoFrames",
            "supportsSessionResumption",
          ] as const) {
            if (capabilities?.[key] !== undefined) {
              entry[key] = capabilities[key];
            }
          }
          return entry;
        }),
      ),
    ),
  ]);
  return {
    speechProviders,
    realtimeProviders,
    realtimeSelection,
    activeSpeechProvider,
    activeRealtimeProvider,
  };
}

export const talkCatalogHandler: GatewayRequestHandler = async ({
  params,
  respond,
  context,
  client,
}) => {
  const catalogParams = params ?? {};
  if (!assertValidParams(catalogParams, validateTalkCatalogParams, "talk.catalog", respond)) {
    return;
  }

  try {
    const config = context.getRuntimeConfig();
    const respondCatalog = (resolvedParams: TalkCatalogParams) => {
      const current = context.getRuntimeConfig();
      const result =
        resolvedParams.sessionKey && current !== config && !isDeepStrictEqual(current, config)
          ? undefined
          : readTalkCatalog(context, current, resolvedParams);
      const catalog = result?.cached?.validity ? result.cached.catalog : undefined;
      if (catalog) {
        respond(
          true,
          operatorScopeSatisfied("operator.read", client?.connect.scopes ?? [])
            ? catalog
            : {
                modes: ["transcription"],
                transports: ["gateway-relay"],
                brains: ["none"],
                speech: { ready: false, providers: [] },
                realtime: { ready: false, providers: [] },
                transcription: { ready: catalog.transcription.ready, providers: [] },
              },
          undefined,
        );
      } else {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "Talk catalog is warming; retry shortly", {
            retryable: true,
            retryAfterMs: 250,
            details: { reason: "talk-catalog-warming" },
          }),
        );
      }
    };
    const awaitFirstSnapshot = async () => {
      const entry = readTalkCatalog(context, config, catalogParams);
      if (entry && !entry.cached?.validity) {
        await entry.ready;
      }
    };
    if (!catalogParams.sessionKey) {
      if (!operatorScopeSatisfied("operator.read", client?.connect.scopes ?? [])) {
        respond(
          false,
          undefined,
          missingScopeErrorShape({ missingScope: READ_SCOPE, requiredScopes: [READ_SCOPE] }),
        );
        return;
      }
      await awaitFirstSnapshot();
      respondCatalog(catalogParams);
      return;
    }
    const projection = getSessionRowProjection(context);
    if (!projection) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Session rows are initializing; try again"),
      );
      return;
    }
    const sessionKey = catalogParams.sessionKey;
    const agentId = resolveTalkSessionAgentId(config, sessionKey);
    await awaitFirstSnapshot();
    const resolveStarted = Date.now();
    await withPreparedSessionResolve(
      {
        projection,
        client,
        isCurrent: () => getSessionRowProjection(context) === projection,
        p: {
          key: sessionKey,
          agentId,
          includeGlobal: true,
          includeUnknown: true,
          allowMissing: true,
        },
      },
      (session) => {
        if (!session.ok) {
          respond(false, undefined, session.error);
        } else if (
          "missing" in session &&
          isStartableMainSession({
            cfg: config,
            client,
            sessionKey,
            agentId,
          })
        ) {
          respondCatalog(catalogParams);
        } else if ("missing" in session || "ambiguous" in session) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, `No session found: ${catalogParams.sessionKey}`),
          );
        } else {
          respondCatalog({ ...catalogParams, sessionKey: session.key });
        }
      },
    );
    const resolveMs = Date.now() - resolveStarted;
    if (resolveMs >= 1_000) {
      context.logGateway?.warn(`talk.catalog sessionResolve elapsedMs=${resolveMs}`);
    }
  } catch (err) {
    respond(
      false,
      undefined,
      errorShape(
        err instanceof AgentSelectionRequiredError
          ? ErrorCodes.INVALID_REQUEST
          : ErrorCodes.UNAVAILABLE,
        err instanceof AgentSelectionRequiredError ? err.message : formatForLog(err),
      ),
    );
  }
};
