import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import { resolveModelProviderAuthConfig } from "../../agents/model-auth-provider-route.js";
import { buildAllowedModelSet } from "../../agents/model-selection-shared.js";
import {
  resolveProviderAuthAliasMap,
  resolveProviderIdForAuth,
} from "../../agents/provider-auth-aliases.js";
import { resolveScheduledToolCallerContext } from "../../agents/scheduled-tool-policy.js";
import { resolveChannelConfigActivationFacts } from "../../config/channel-config-activation.js";
import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import { serializeConfigResolutionFacts } from "../../config/resolution-facts.js";
import { getRuntimeConfigCapture } from "../../config/runtime-config-capture-state.js";
import { getRuntimeConfigSnapshotMetadata } from "../../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import { SessionWorkStartChangedError } from "../../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobToolPolicyContext } from "../../cron/execution-context-admission.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import type { CronStoredJob } from "../../cron/types.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { parseConcreteConfigPathTokens } from "../../shared/dot-path.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";

type PolicySelection = Omit<
  Parameters<NonNullable<GetReplyOptions["onModelSelected"]>>[0],
  "thinkLevel"
>;

const MAX_CONFIG_READMISSION_ATTEMPTS = 2;

export function captureSessionEventConfigPolicy(
  config: OpenClawConfig,
  agentId: string,
  job?: CronStoredJob,
) {
  const captured = job ? captureRuntimeConfig(config) : config;
  const publication = getRuntimeConfigSnapshotMetadata();
  let checkedConfig = config;
  let checkedPublication = publication;
  let changed = false;
  let started = false;
  let matches = captureSessionEventConfigRelevance(captured, agentId, job);
  return {
    get changed() {
      return changed;
    },
    start() {
      started = true;
    },
    canReadmit(attempt: number) {
      return attempt < MAX_CONFIG_READMISSION_ATTEMPTS;
    },
    selectModel(selection: PolicySelection) {
      if (job) {
        matches = captureSessionEventConfigRelevance(captured, agentId, job, selection);
        checkedConfig = config;
        checkedPublication = publication;
      }
    },
    assertCurrent(current: OpenClawConfig, routeChannels: Array<string | undefined>) {
      const currentPublication = getRuntimeConfigSnapshotMetadata();
      if (started || (current === checkedConfig && currentPublication === checkedPublication)) {
        return;
      }
      if (!matches(current, routeChannels)) {
        changed = true;
        throw new SessionWorkStartChangedError(
          "Session event configuration changed; inspect the run before retrying",
        );
      }
      checkedConfig = current;
      checkedPublication = currentPublication;
    },
  };
}

export function captureSessionEventConfigRelevance(
  config: OpenClawConfig,
  agentId: string,
  job: CronStoredJob | undefined,
  selection?: PolicySelection,
) {
  const captured = captureRuntimeConfig(config);
  const runtimeOwnsMcpServers =
    selection?.agentRuntime === "openclaw" && selection.cliExecution === false;
  const creatorChannel =
    job &&
    resolveScheduledToolCallerContext({
      scheduledToolPolicy: resolveCronJobToolPolicyContext(job, resolveCronRunToolsAllow(job)),
    }).channel;
  const authProvider =
    selection &&
    resolveProviderIdForAuth(selection.provider, {
      config: resolveModelProviderAuthConfig({
        config: captured,
        provider: selection.provider,
        modelId: selection.model,
      }),
    });
  const storedAliases =
    selection && resolveProviderAuthAliasMap({ config: captured, storedCredential: true });
  const profileBinding =
    selection && resolveMergedModelProviderConfig(captured, selection.provider)?.apiKey;
  const relevantAuthProvider = (provider: string) =>
    !selection ||
    normalizeProviderId(provider) === normalizeProviderId(selection.provider) ||
    normalizeProviderId(provider) === authProvider;
  const profileIds = (value: OpenClawConfig) =>
    new Set(
      Object.entries(value.auth?.profiles ?? {})
        .filter(([id, profile]) => {
          const provider = normalizeProviderId(profile.provider);
          return (
            !selection ||
            (typeof profileBinding === "string" && id === profileBinding.trim()) ||
            (storedAliases?.[provider] ?? provider) === authProvider
          );
        })
        .map(([id]) => id),
    );
  const capturedProfileIds = selection ? profileIds(captured) : new Set<string>();
  const sameModelPolicy = (before: OpenClawConfig, after: OpenClawConfig) => {
    const policy = (value: OpenClawConfig) => [
      value.agents?.defaults?.modelPolicy,
      resolveAgentEntry(value, agentId)?.modelPolicy,
    ];
    if (!selection || isDeepStrictEqual(policy(before), policy(after))) {
      return true;
    }
    const allows = (cfg: OpenClawConfig) =>
      buildAllowedModelSet({
        cfg,
        agentId,
        catalog: [],
        defaultProvider: selection.provider,
      }).allows(selection);
    return allows(before) === allows(after);
  };
  return (current: OpenClawConfig, routeChannels: Array<string | undefined>) => {
    const channels = [
      ...new Set([creatorChannel, ...routeChannels].filter((id): id is string => Boolean(id))),
    ];
    const project = (
      {
        agents,
        auth,
        models,
        mcp,
        channels: channelConfig,
        logging: _logging,
        diagnostics: _diagnostics,
        ui: _ui,
        telemetry: _telemetry,
        update: _update,
        session,
        meta: _meta,
        plugins: _plugins,
        ...global
      }: OpenClawConfig,
      profiles: ReadonlySet<string>,
    ) => ({
      ...global,
      session: { ...session, maintenance: undefined },
      mcp: runtimeOwnsMcpServers ? { ...mcp, servers: undefined } : mcp,
      models: selection
        ? {
            ...models,
            providers: Object.fromEntries(
              Object.entries(models?.providers ?? {}).filter(([provider]) =>
                relevantAuthProvider(provider),
              ),
            ),
          }
        : models,
      auth: selection
        ? {
            profiles: Object.fromEntries(
              Object.entries(auth?.profiles ?? {}).filter(([key]) => profiles.has(key)),
            ),
            order: Object.fromEntries(
              Object.entries(auth?.order ?? {}).filter(([provider]) =>
                relevantAuthProvider(provider),
              ),
            ),
          }
        : auth,
      agents: {
        ownership: agents?.ownership,
        defaults: {
          ...agents?.defaults,
          modelPolicy: selection ? undefined : agents?.defaults?.modelPolicy,
        },
        agent: {
          ...resolveAgentEntry({ agents }, agentId),
          identity: undefined,
          modelPolicy: selection ? undefined : resolveAgentEntry({ agents }, agentId)?.modelPolicy,
        },
      },
      channels: job
        ? {
            defaults: channelConfig?.defaults,
            selected: channels.map((id) => [
              id,
              channelConfig?.[id],
              channelConfig?.modelByChannel?.[id],
            ]),
          }
        : channelConfig,
      activation: resolveChannelConfigActivationFacts({ channels: channelConfig }),
    });
    const relevantPath = (path: string, profiles: ReadonlySet<string>) => {
      const tokens = parseConcreteConfigPathTokens(path);
      if (
        ["logging", "diagnostics", "ui", "telemetry", "update", "plugins"].some(
          (key) => tokens?.[0] === key,
        ) ||
        (tokens?.[0] === "session" && tokens[1] === "maintenance") ||
        (runtimeOwnsMcpServers && tokens?.[0] === "mcp" && tokens[1] === "servers")
      ) {
        return false;
      }
      if (tokens?.[0] === "models" && tokens[1] === "providers" && selection) {
        return typeof tokens[2] !== "string" || relevantAuthProvider(tokens[2]);
      }
      if (tokens?.[0] === "auth" && selection) {
        const key = tokens[2];
        return (
          typeof key !== "string" ||
          (tokens[1] === "profiles"
            ? profiles.has(key)
            : tokens[1] !== "order" || relevantAuthProvider(key))
        );
      }
      if (tokens?.[0] === "agents" && tokens[1] === "entries" && typeof tokens[2] === "string") {
        return (
          tokens[3] !== "identity" && normalizeAgentId(tokens[2]) === normalizeAgentId(agentId)
        );
      }
      return (
        !job ||
        tokens?.[0] !== "channels" ||
        typeof tokens[1] !== "string" ||
        tokens[1] === "defaults" ||
        (tokens[1] === "modelByChannel"
          ? typeof tokens[2] !== "string" || channels.includes(tokens[2])
          : channels.includes(tokens[1]))
      );
    };
    const projectFacts = (value: OpenClawConfig, profiles: ReadonlySet<string>) => {
      const facts = serializeConfigResolutionFacts(value);
      return (
        facts && {
          unresolvedPaths: facts.unresolvedPaths.filter((path) => relevantPath(path, profiles)),
          envSecretRefs: facts.envSecretRefs.filter(([path]) => relevantPath(path, profiles)),
        }
      );
    };
    const pair = (value: OpenClawConfig, profiles: ReadonlySet<string>) => {
      const source = getRuntimeConfigCapture(value)?.source ?? value;
      return {
        runtime: project(value, profiles),
        source: project(source, profiles),
        facts: projectFacts(value, profiles),
        sourceFacts: projectFacts(source, profiles),
      };
    };
    const candidate = captureRuntimeConfig(current);
    return (
      isDeepStrictEqual(
        pair(captured, capturedProfileIds),
        pair(candidate, selection ? profileIds(candidate) : capturedProfileIds),
      ) &&
      sameModelPolicy(captured, candidate) &&
      sameModelPolicy(
        getRuntimeConfigCapture(captured)?.source ?? captured,
        getRuntimeConfigCapture(candidate)?.source ?? candidate,
      )
    );
  };
}
