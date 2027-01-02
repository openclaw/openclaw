import path from "node:path";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  resolveApiKeyForProfile,
} from "../../src/agents/auth-profiles.js";
import type { AuthProfileCredential } from "../../src/agents/auth-profiles/types.js";
import { prepareAuthProfileModelProbe } from "../../src/agents/auth-profiles/usage.js";
import { runIsolatedCompletion } from "../../src/agents/isolated-completion.js";
import { runWithLocalStateOwner } from "../../src/cli/local-state-owner.js";
import { resolveStateDir } from "../../src/config/paths.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";

const modelId = "gemini-3.5-flash-lite";

function isUltraOAuth(profile: AuthProfileCredential | undefined) {
  return (
    profile?.type === "oauth" &&
    profile.provider === "google" &&
    profile.subscriptionType === "google-ai-ultra" &&
    !profile.setup &&
    Boolean(profile.refresh && profile.dpop?.jwk.d) &&
    (profile.refreshExpiresAt === undefined || profile.refreshExpiresAt > Date.now())
  );
}

export async function runGoogleUltraOAuthProbe(workspaceDir: string): Promise<number> {
  let failure = 20;
  try {
    if (
      !process.env.OPENCLAW_STATE_DIR ||
      !workspaceDir ||
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.OPENCLAW_LIVE_GEMINI_KEY
    ) {
      return failure;
    }
    return await runWithLocalStateOwner({
      method: "qa.live.google-ultra",
      target: "the dedicated QA Google AI Ultra profile",
      params: {},
      onForeignOwner: "refuse",
      runLocal: async ({ signal, assertCurrent }) => {
        const agentDir = path.join(resolveStateDir(process.env), "agents", "main", "agent");
        const readStore = () =>
          loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
            allowKeychainPrompt: false,
          });
        const store = await readStore();
        const [profileId, ...others] = Object.keys(store.profiles);
        const original = profileId ? store.profiles[profileId] : undefined;
        if (!profileId || others.length || original?.type !== "oauth" || !isUltraOAuth(original)) {
          return failure;
        }
        const cfg: OpenClawConfig = {
          plugins: { allow: ["google"] },
          auth: { order: { google: [profileId] } },
        };
        failure = 21;
        const refreshed = await resolveApiKeyForProfile({
          cfg,
          store,
          profileId,
          agentDir,
          signal,
          forceRefresh: true,
          allowProfileFallback: false,
          assertRefreshAdmission: assertCurrent,
          validateOAuthCredential: (profile) => {
            if (!isUltraOAuth(profile) || profile.dpop?.jwk.d !== original.dpop?.jwk.d) {
              throw new Error("Google AI Ultra OAuth binding changed");
            }
          },
        });
        const current = await readStore();
        const saved = current.profiles[profileId];
        if (
          refreshed?.profileId !== profileId ||
          refreshed.credential?.type !== "oauth" ||
          saved?.type !== "oauth" ||
          saved.access !== refreshed.credential.access ||
          saved.refresh !== refreshed.credential.refresh ||
          saved.dpop?.jwk.d !== original.dpop?.jwk.d ||
          !isUltraOAuth(saved) ||
          Object.keys(current.profiles).length !== 1
        ) {
          return failure;
        }
        failure = 22;
        const { text } = await runIsolatedCompletion({
          config: cfg,
          agentId: "main",
          agentDir,
          workspaceDir,
          provider: "google",
          model: modelId,
          authProfileId: profileId,
          accountProbe: {
            ...prepareAuthProfileModelProbe({ store: current, profileId, modelId, agentDir }),
            api: "google-interactions",
          },
          agentHarnessRuntimeOverride: "openclaw",
          systemPrompt: "",
          prompt: "Reply with exactly the single word pong.",
          outputTextPolicy: "strict-visible",
          thinkLevel: "off",
          timeoutMs: 90_000,
          abortSignal: signal,
          assertCurrent,
        });
        return text.trim().toLowerCase() === "pong" ? 0 : failure;
      },
    });
  } catch {
    return failure;
  }
}
