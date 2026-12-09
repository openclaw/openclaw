import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveFastModeSupport } from "./provider-policy-api.js";
import { createAntigravityAccountHarness } from "./src/account-harness.js";
import type { AgySessionBinding } from "./src/bound-turn.js";
import { createAgyEnrollmentOwner, type AgyEnrollment } from "./src/managed-enrollment.js";
import { reclaimAbandonedAgyLaunches } from "./src/native-process.js";

const id = "antigravity-native";

export default definePluginEntry({
  id,
  name: "Google Antigravity",
  description: "Runs explicitly selected turns through the Google Antigravity CLI.",
  register(api) {
    if (api.registrationMode === "full") {
      api.registerService({
        id: "antigravity-native-launch-cleanup",
        apiVersion: 2,
        start({ scheduler }) {
          scheduler.schedule({
            id: "reclaim",
            delayMs: 0,
            run: () => reclaimAbandonedAgyLaunches(scheduler.signal),
          });
        },
      });
    }
    const enrollment = createAgyEnrollmentOwner((assertCurrent) =>
      api.runtime.state.openKeyedStoreV2<AgyEnrollment>(
        { namespace: "gateway-native-enrollments", maxEntries: 10_000 },
        assertCurrent ? { assertCurrent } : undefined,
      ),
    );
    if (["full", "discovery", "setup-only", "setup-runtime"].includes(api.registrationMode)) {
      api.registerProvider({
        id,
        label: "Google Antigravity",
        resolveFastModeSupport,
        auth: [
          {
            id: "oauth-personal",
            label: "Google Antigravity (personal)",
            kind: "oauth",
            run: async (ctx) => {
              const { agentId, agentDir, signal, assertCurrent, stageNativeEnrollment } = ctx;
              if (!agentId || !agentDir || !signal || !assertCurrent || !stageNativeEnrollment) {
                throw new Error(
                  "Start Antigravity sign-in in Models from an authenticated Control UI administrator session.",
                );
              }
              const pending = await enrollment.begin({
                agentId,
                agentDir,
                signal,
                assertCurrent,
                promptCode: async (url) => {
                  await ctx.openUrl(url);
                  return ctx.prompter.text({
                    message: "Enter the one-time code shown after signing in to Google.",
                    sensitive: true,
                    validate: (value) =>
                      /^[\x21-\x7e]{1,2048}$/u.test(value.trim())
                        ? undefined
                        : "Enter the one-time code from Google.",
                  });
                },
                stage: (generation, release) =>
                  stageNativeEnrollment({ runtimeId: id, generation, release }),
              });
              const check = async (mode: "startup" | "inference") => {
                const progress = ctx.prompter.progress(
                  mode === "startup"
                    ? "Checking whether Antigravity can start…"
                    : "Testing the selected Antigravity model…",
                );
                try {
                  return await enrollment.checkSetup(
                    { agentId, agentDir, signal, assertCurrent, ...pending },
                    mode,
                  );
                } finally {
                  progress.stop();
                }
              };
              for (;;) {
                let readiness = await check("startup");
                if (readiness.ready) {
                  const test = await ctx.prompter.select({
                    message:
                      "Test the selected model? OpenClaw sends one short test prompt to Google, without tools or chat history. It may count toward this account’s usage.",
                    options: [{ value: "test", label: "Test model and finish" }],
                  });
                  if (test !== "test") {
                    ctx.prompter.cancel?.("Antigravity setup canceled before the test.");
                    throw new Error("Antigravity setup canceled before the test.");
                  }
                  readiness = await check("inference");
                  if (readiness.ready) {
                    return {
                      profiles: [],
                      defaultModel: id + "/" + pending.model,
                      agentRuntimeId: id,
                    };
                  }
                }
                const action = readiness.ready ? undefined : readiness.action;
                const next = await ctx.prompter.select({
                  message:
                    "Google Antigravity hasn’t cleared verification yet. Your pending sign-in is still open.",
                  options: action
                    ? [
                        { value: "verify", label: "Verify with Google" },
                        { value: "retry", label: "Check again" },
                      ]
                    : [{ value: "retry", label: "Check again" }],
                });
                if (next === "verify" && action) {
                  await ctx.openUrl(action);
                  await ctx.prompter.select({
                    message:
                      "Finish verification in your browser with the same Google account, then return here and choose Check again.",
                    options: [{ value: "retry", label: "Check again" }],
                  });
                } else if (next !== "retry") {
                  throw new Error("Antigravity setup canceled before verification.");
                }
              }
            },
          },
        ],
      });
    }
    if (["full", "discovery", "tool-discovery"].includes(api.registrationMode)) {
      api.registerAgentHarness(
        createAntigravityAccountHarness(
          (assertCurrent) =>
            api.runtime.state.openKeyedStoreV2<AgySessionBinding>(
              { namespace: "native-sessions", maxEntries: 10_000 },
              assertCurrent ? { assertCurrent } : undefined,
            ),
          enrollment,
          (params) => api.runtime.modelConfig.resolveAllowedModelRef(params),
        ),
      );
    }
  },
});
