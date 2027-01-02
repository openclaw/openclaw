import { ensureAuthProfileStoreAsync, type AuthProfileStore } from "../agents/auth-profiles.js";
import {
  describeIneligibleProviderAuth,
  INELIGIBLE_PROVIDER_AUTH_LABELS,
} from "../agents/auth-profiles/order.js";
import { resolveEnvApiKey, resolveUsableCustomProviderApiKey } from "../agents/model-auth.js";
import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import { getRuntimeConfig, type OpenClawConfig } from "../config/config.js";
import {
  listProviderUsagePluginDescriptors,
  resolveProviderUsageSnapshotWithPlugin,
  type ProviderUsagePluginDescriptor,
} from "../plugins/provider-runtime.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { formatErrorMessage } from "./errors.js";
import { wrapFetchWithAbortSignal } from "./fetch.js";
import { resolveProxyFetchFromEnv } from "./net/proxy-fetch.js";
import { fetchWithRuntimeDispatcherOrMockedGlobal } from "./net/runtime-fetch.js";
import { type ProviderAuth, resolveProviderAuths } from "./provider-usage.auth.js";
import {
  PROVIDER_USAGE_TIMEOUT_MS,
  ignoredErrors,
  raceUsageTimeout,
  resolveUsageProviderId,
} from "./provider-usage.shared.js";
import type {
  ProviderUsageSnapshot,
  UsageProviderId,
  UsageSummary,
} from "./provider-usage.types.js";

export async function loadProviderUsageSummary(
  opts: {
    timeoutMs?: number;
    providers?: UsageProviderId[];
    auth?: ProviderAuth[];
    requiredAuthProfileId?: string;
    allowProviderScopedUsage?: boolean;
    onResolvedOAuthFingerprint?: (fingerprint: string) => void;
    authStore?: AuthProfileStore;
    agentDir?: string;
    workspaceDir?: string;
    config?: OpenClawConfig;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<UsageSummary> {
  const now = Date.now();
  const timeoutMs = opts.timeoutMs ?? PROVIDER_USAGE_TIMEOUT_MS;
  const config = opts.config ?? getRuntimeConfig();
  const env = opts.env ?? process.env;
  const requestedProviders = opts.providers ?? opts.auth?.map(({ provider }) => provider);
  const descriptors: ProviderUsagePluginDescriptor[] = requestedProviders
    ? requestedProviders.map((provider) => ({
        provider,
        displayName: resolveProviderDisplayName(provider, { config }),
      }))
    : listProviderUsagePluginDescriptors({
        config,
        workspaceDir: opts.workspaceDir,
        env,
      });
  const failureSnapshot = (provider: UsageProviderId, error: string): ProviderUsageSnapshot => ({
    provider,
    displayName: resolveProviderDisplayName(provider, { config }),
    windows: [],
    error,
  });
  if (timeoutMs <= 0) {
    return {
      updatedAt: now,
      providers: descriptors.map(({ provider }) => failureSnapshot(provider, "Timeout")),
    };
  }
  const fetchFn =
    resolveProxyFetchFromEnv(env) ??
    wrapFetchWithAbortSignal(fetchWithRuntimeDispatcherOrMockedGlobal);
  let authStore: Promise<AuthProfileStore> | undefined;
  const getAuthStore = () =>
    opts.authStore ??
    (authStore ??= ensureAuthProfileStoreAsync(opts.agentDir, { allowKeychainPrompt: false }));
  const tasks = descriptors.map(({ provider }) => {
    return raceUsageTimeout(
      (signal) =>
        trackAsyncWork(async () => {
          let authError: unknown;
          const auth =
            opts.auth?.find((candidate) => candidate.provider === provider) ??
            (
              await resolveProviderAuths({
                providers: [provider],
                requiredAuthProfileId: opts.requiredAuthProfileId,
                onResolvedOAuthFingerprint: opts.onResolvedOAuthFingerprint,
                agentDir: opts.agentDir,
                config,
                env,
                signal,
                getStore: getAuthStore,
                store: opts.authStore,
                onError: (_provider, error) => {
                  authError = error;
                },
              })
            )[0];
          signal.throwIfAborted();
          if (authError) {
            const message = formatErrorMessage(authError);
            return failureSnapshot(provider, message.trim() || "Auth failed");
          }
          if (
            !auth ||
            (opts.requiredAuthProfileId && auth.authProfileId !== opts.requiredAuthProfileId)
          ) {
            if (
              !opts.requiredAuthProfileId &&
              (resolveEnvApiKey(provider, env, { config, workspaceDir: opts.workspaceDir })
                ?.apiKey ||
                resolveUsableCustomProviderApiKey({ cfg: config, provider, env })?.apiKey)
            ) {
              return undefined;
            }
            const unavailable = describeIneligibleProviderAuth({
              cfg: config,
              store: await getAuthStore(),
              provider,
              requiredAuthProfileId: opts.requiredAuthProfileId,
            });
            return unavailable
              ? {
                  ...failureSnapshot(
                    provider,
                    INELIGIBLE_PROVIDER_AUTH_LABELS[unavailable.reasonCode],
                  ),
                  usageSource: "profile",
                }
              : undefined;
          }
          const saved = auth.authProfileId
            ? (opts.authStore ?? (await authStore))?.profiles[auth.authProfileId]
            : undefined;
          const profile =
            saved &&
            resolveUsageProviderId(saved.provider, { credentialType: saved.type }) === auth.provider
              ? saved
              : undefined;
          const request = {
            provider: auth.hookProvider ?? auth.provider,
            config,
            workspaceDir: opts.workspaceDir,
            env,
            context: {
              config,
              agentDir: opts.agentDir,
              workspaceDir: opts.workspaceDir,
              env,
              provider: auth.provider,
              token: auth.token,
              accountId: auth.accountId,
              authProfileId: auth.authProfileId,
              authProfileProvider: profile?.provider,
              authProfileTokenEndpoint:
                profile?.type === "oauth" ? profile.tokenEndpoint : undefined,
              requiredAuthProfileId: opts.requiredAuthProfileId,
              subscriptionType: auth.subscriptionType,
              authFlow: auth.authFlow,
              rateLimitTier: auth.rateLimitTier,
              email: auth.email,
              timeoutMs,
              signal,
              fetchFn: (input, init) => {
                signal.throwIfAborted();
                const callerSignal =
                  init?.signal === undefined && input instanceof Request
                    ? input.signal
                    : init?.signal;
                return fetchFn(input, {
                  ...init,
                  signal: callerSignal ? AbortSignal.any([signal, callerSignal]) : signal,
                });
              },
            },
          } satisfies Parameters<typeof resolveProviderUsageSnapshotWithPlugin>[0];
          let snapshot = await resolveProviderUsageSnapshotWithPlugin(request);
          const transport = config.models?.providers?.[provider]?.request;
          if (
            !snapshot &&
            opts.requiredAuthProfileId &&
            opts.allowProviderScopedUsage &&
            ((transport?.auth && transport.auth.mode !== "provider-default") ||
              Object.keys(transport?.headers ?? {}).some((key) => /^authorization$/i.test(key)))
          ) {
            signal.throwIfAborted();
            const balance = await resolveProviderUsageSnapshotWithPlugin({
              ...request,
              context: { ...request.context, requiredAuthProfileId: undefined },
            });
            if (balance?.usageSource === "provider") {
              snapshot = balance;
            }
          }
          return snapshot
            ? {
                ...snapshot,
                updatedAt: snapshot.updatedAt ?? Date.now(),
                displayName: resolveProviderDisplayName(snapshot.provider, {
                  config,
                  fallbackName: snapshot.displayName,
                }),
                authProfileId: snapshot.usageSource === "provider" ? undefined : auth.authProfileId,
              }
            : {
                provider: auth.provider,
                displayName: resolveProviderDisplayName(auth.provider, { config }),
                windows: [],
                error: "Unsupported provider",
              };
        }),
      timeoutMs,
      failureSnapshot(provider, "Timeout"),
    ).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return failureSnapshot(provider, message.trim() || "Fetch failed");
    });
  });

  const snapshots = (await Promise.all(tasks)).filter(
    (snapshot): snapshot is ProviderUsageSnapshot => snapshot !== undefined,
  );
  const providers = snapshots.filter(
    (entry) =>
      entry.windows.length > 0 ||
      (entry.billing?.length ?? 0) > 0 ||
      entry.costHistory?.daily.length ||
      entry.summary?.trim() ||
      !entry.error ||
      !ignoredErrors.has(entry.error),
  );

  return { updatedAt: now, providers };
}
