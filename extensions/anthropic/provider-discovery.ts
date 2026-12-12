/**
 * Claude CLI provider discovery descriptor. It exposes native-login
 * synthetic auth for catalog/runtime discovery without full Anthropic registration.
 */
import type {
  ModelDefinitionConfig,
  ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { probeClaudeCliAuthStatus } from "./cli-auth-seam.js";
import { CLAUDE_CLI_BACKEND_ID, CLAUDE_CLI_NATIVE_AUTH_MARKER } from "./cli-constants.js";
import { discoverClaudeCliModels } from "./cli-model-discovery.js";
import { claudeNativeAccountEnv, readClaudeNativeAccount } from "./native-account.js";

const modelCaptures = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, Promise<ModelDefinitionConfig[]>>>
>();

type NativeAvailability = {
  expiresAt: number;
  pending: ReturnType<typeof probeClaudeCliAuthStatus>;
};
const availability = new WeakMap<object, Map<string, NativeAvailability>>();

async function prepareClaudeCliAuth({
  config,
  provider,
  env = process.env,
  signal,
}: Parameters<NonNullable<ProviderPlugin["prepareSyntheticAuth"]>>[0]) {
  signal?.throwIfAborted();
  if (!config || normalizeLowercaseStringOrEmpty(provider) !== CLAUDE_CLI_BACKEND_ID) {
    return undefined;
  }
  const captures = availability.get(config) ?? new Map<string, NativeAvailability>();
  availability.set(config, captures);
  const key = JSON.stringify(
    Object.entries(env).toSorted(([left], [right]) => left.localeCompare(right)),
  );
  const now = Date.now();
  let capture = captures.get(key);
  if (!capture || capture.expiresAt <= now) {
    capture = { expiresAt: now + 60_000, pending: probeClaudeCliAuthStatus({ env }) };
    captures.set(key, capture);
  }
  const result = await capture.pending;
  signal?.throwIfAborted();
  const kind =
    result.status === "available" && result.authMethod === "claude.ai"
      ? ("subscription" as const)
      : result.status === "available" &&
          ["api_key", "api_key_helper", "third_party"].includes(result.authMethod ?? "")
        ? ("api" as const)
        : ("native" as const);
  const plan = result.status === "available" ? result.subscriptionType : undefined;
  return result.status !== "missing" && result.status !== "not-installed"
    ? {
        apiKey: CLAUDE_CLI_NATIVE_AUTH_MARKER,
        source: "Claude CLI native auth",
        mode: "oauth" as const,
        nativeAuth: {
          runtime: CLAUDE_CLI_BACKEND_ID,
          mode: "oauth" as const,
          display: {
            kind,
            ...(plan ? { plan: plan[0]!.toUpperCase() + plan.slice(1) } : {}),
          },
        },
      }
    : undefined;
}

const anthropicProviderDiscovery: ProviderPlugin = {
  id: CLAUDE_CLI_BACKEND_ID,
  label: "Claude CLI",
  docsPath: "/providers/models",
  auth: [],
  catalog: {
    order: "simple",
    async run(ctx) {
      if (ctx.providerIds && !ctx.providerIds.includes(CLAUDE_CLI_BACKEND_ID)) {
        return null;
      }
      let env = ctx.env;
      const selected = ctx.resolveProviderAuth(CLAUDE_CLI_BACKEND_ID);
      if (selected.profileId && selected.apiKey === CLAUDE_CLI_NATIVE_AUTH_MARKER) {
        const { loadAuthProfileStoreForRuntimeAsync } =
          await import("openclaw/plugin-sdk/provider-auth");
        const store = await loadAuthProfileStoreForRuntimeAsync(ctx.agentDir, {
          readOnly: true,
          profileId: selected.profileId,
        });
        const credential = store.profiles[selected.profileId];
        const account = credential && readClaudeNativeAccount(credential);
        if (!account) {
          throw new Error("The selected Claude native account reference is unavailable.");
        }
        env = claudeNativeAccountEnv(account, env ?? process.env);
      }
      if (
        !(
          await prepareClaudeCliAuth({
            config: ctx.config,
            provider: CLAUDE_CLI_BACKEND_ID,
            env,
            signal: ctx.signal,
          })
        )?.apiKey
      ) {
        return null;
      }
      ctx.signal?.throwIfAborted();
      const environments = modelCaptures.get(ctx.config) ?? new WeakMap();
      modelCaptures.set(ctx.config, environments);
      const captures = environments.get(env) ?? new WeakMap();
      environments.set(env, captures);
      const owner = ctx.signal ?? ctx.config;
      const pending = captures.get(owner) ?? discoverClaudeCliModels({ ...ctx, env });
      captures.set(owner, pending);
      const models = await pending.catch(() => undefined);
      ctx.signal?.throwIfAborted();
      return {
        providers: {
          [CLAUDE_CLI_BACKEND_ID]: {
            baseUrl: "https://api.anthropic.com",
            api: "anthropic-messages",
            models: models ?? [],
          },
        },
        outcomes: [
          models
            ? {
                provider: CLAUDE_CLI_BACKEND_ID,
                status: "ready",
                listedModelIds: models.map((model) => model.id),
              }
            : { provider: CLAUDE_CLI_BACKEND_ID, status: "unavailable" },
        ],
      };
    },
  },
  prepareSyntheticAuth: prepareClaudeCliAuth,
};

export default anthropicProviderDiscovery;
