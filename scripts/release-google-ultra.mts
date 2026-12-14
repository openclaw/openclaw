import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AuthProfileCredential } from "../src/agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";

const modelId = "gemini-3.5-flash-lite";

function isBoundPlan(profile: AuthProfileCredential | undefined) {
  return (
    profile?.type === "oauth" &&
    profile.provider === "google" &&
    profile.subscriptionType === "google-ai-ultra" &&
    Boolean(profile.refresh) &&
    Boolean(profile.dpop?.jwk.d) &&
    !profile.setup &&
    (profile.refreshExpiresAt === undefined || profile.refreshExpiresAt > Date.now())
  );
}

function source(relativePath: string): string {
  return pathToFileURL(resolve(relativePath)).href;
}

function status(message: string) {
  writeSync(3, message + "\n");
}

let failure =
  "Could not load the selected OpenClaw source or acquire exclusive local state ownership.";
try {
  const auth: typeof import("../src/agents/auth-profiles.js") = await import(
    source("src/agents/auth-profiles.ts")
  );
  const { resolveAgentDir }: typeof import("../src/agents/agent-scope.js") = await import(
    source("src/agents/agent-scope.ts")
  );
  const { runWithLocalStateOwner }: typeof import("../src/cli/local-state-owner.js") = await import(
    source("src/cli/local-state-owner.ts")
  );
  await runWithLocalStateOwner({
    method: "release.google-ultra",
    params: {},
    target: "the dedicated Google AI Ultra release profile",
    onForeignOwner: "refuse",
    runLocal: async ({ signal, assertCurrent }) => {
      const base: OpenClawConfig = { plugins: { allow: ["google"] } };
      const agentDir = resolveAgentDir(base, "main");
      const readStore = () =>
        auth.loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
          allowKeychainPrompt: false,
        });
      const store = await readStore();
      const [profileId, ...otherIds] = Object.keys(store.profiles);
      if (!profileId || otherIds.length > 0 || !isBoundPlan(store.profiles[profileId])) {
        failure =
          "Missing a single usable, device-bound Google AI Ultra OAuth profile. Ask the credential owner to provision or renew the OpenClaw Google AI Ultra sign-in on this runner under its service user using the stable release runbook. API keys, Gemini CLI sign-ins, and copied profiles are not accepted.";
        throw new Error(failure);
      }
      const cfg: OpenClawConfig = { ...base, auth: { order: { google: [profileId] } } };
      failure = "The selected Google AI Ultra profile did not complete a forced OAuth refresh.";
      const refreshed = await auth.resolveApiKeyForProfile({
        cfg,
        store,
        profileId,
        agentDir,
        forceRefresh: true,
        allowProfileFallback: false,
        assertRefreshAdmission: assertCurrent,
        validateOAuthCredential: (credential) => {
          if (!isBoundPlan(credential)) {
            throw new Error(failure);
          }
        },
        signal,
      });
      const current = await readStore();
      const saved = current.profiles[profileId];
      if (
        refreshed?.profileId !== profileId ||
        refreshed.credential?.type !== "oauth" ||
        saved?.type !== "oauth" ||
        saved.access !== refreshed.credential.access ||
        !isBoundPlan(saved)
      ) {
        throw new Error(failure);
      }
      status("Google AI Ultra: device-bound OAuth refresh passed.");

      failure = "The selected Google AI Ultra OAuth model did not return a verified text turn.";
      const {
        prepareAuthProfileModelProbe,
      }: typeof import("../src/agents/auth-profiles/usage.js") = await import(
        source("src/agents/auth-profiles/usage.ts")
      );
      const { runIsolatedCompletion }: typeof import("../src/agents/isolated-completion.js") =
        await import(source("src/agents/isolated-completion.ts"));
      const { text } = await runIsolatedCompletion({
        config: cfg,
        agentId: "main",
        agentDir,
        workspaceDir: process.argv[2],
        provider: "google",
        model: modelId,
        authProfileId: profileId,
        accountProbe: {
          ...prepareAuthProfileModelProbe({ store: current, profileId, modelId, agentDir }),
          api: "google-interactions",
        },
        agentHarnessRuntimeOverride: "openclaw",
        systemPrompt: "",
        prompt: "Reply with the single word pong.",
        outputTextPolicy: "strict-visible",
        thinkLevel: "off",
        timeoutMs: 90_000,
        abortSignal: signal,
        assertCurrent,
      });
      if (!text.trim()) {
        throw new Error(failure);
      }
      status("Google AI Ultra: plan-only Gemini text turn passed.");
    },
  });
} catch {
  status(failure);
  process.exitCode = 1;
}
