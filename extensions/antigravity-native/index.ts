import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createAntigravityAccountHarness } from "./src/account-harness.js";
import type { AgySessionBinding } from "./src/bound-turn.js";
import { createAgyEnrollmentOwner, type AgyEnrollment } from "./src/managed-enrollment.js";

const id = "antigravity-native";

export default definePluginEntry({
  id,
  name: "Google Antigravity",
  description: "Runs explicitly selected turns through the Google Antigravity CLI.",
  register(api) {
    const enrollment = createAgyEnrollmentOwner((assertCurrent) =>
      api.runtime.state.openKeyedStoreV2<AgyEnrollment>(
        { namespace: "native-enrollments", maxEntries: 10_000 },
        assertCurrent ? { assertCurrent } : undefined,
      ),
    );
    if (["full", "discovery", "setup-only", "setup-runtime"].includes(api.registrationMode)) {
      api.registerProvider({
        id,
        label: "Google Antigravity",
        auth: (["oauth-personal", "oauth-business"] as const).map((method) => ({
          id: method,
          label:
            method === "oauth-personal"
              ? "Google Antigravity (personal)"
              : "Google Antigravity (business)",
          kind: "oauth" as const,
          run: async (ctx) => {
            const {
              agentId,
              agentDir,
              signal,
              assertCurrent,
              stageNativeEnrollment,
              openNativeSetupViewer,
            } = ctx;
            if (
              !agentId ||
              !agentDir ||
              !signal ||
              !assertCurrent ||
              !stageNativeEnrollment ||
              !openNativeSetupViewer
            ) {
              throw new Error(
                "Start Antigravity sign-in in Models from an authenticated Control UI administrator session.",
              );
            }
            const pending = await enrollment.begin({
              agentId,
              agentDir,
              signal,
              assertCurrent,
              ...(method === "oauth-personal"
                ? {
                    method: "terminal-login",
                    promptCode: async (url: string) => {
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
                  }
                : { method, present: openNativeSetupViewer }),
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
            let viewerUnavailable = false;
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
              const canVerify = !readiness.ready && readiness.canVerify;
              if (method === "oauth-personal") {
                const next = await ctx.prompter.select({
                  message:
                    "Google Antigravity hasn’t cleared verification yet. Your pending sign-in has not changed.",
                  options: canVerify
                    ? [
                        { value: "verify", label: "Verify with Google" },
                        { value: "retry", label: "Check again" },
                      ]
                    : [{ value: "retry", label: "Check again" }],
                });
                if (next === "verify" && canVerify) {
                  const url = await enrollment.verificationLink({
                    agentId,
                    agentDir,
                    signal,
                    assertCurrent,
                    ...pending,
                  });
                  if (url) {
                    await ctx.openUrl(url);
                    await ctx.prompter.select({
                      message:
                        "Finish verification in your browser with the same Google account. When Google says Authentication successful, return here and choose Check again.",
                      options: [{ value: "retry", label: "Check again" }],
                    });
                  }
                } else if (next !== "retry") {
                  throw new Error("Antigravity setup canceled before verification.");
                }
                continue;
              }
              const next = await ctx.prompter.select({
                message: canVerify
                  ? viewerUnavailable
                    ? "The private verification viewer couldn’t open. Your pending sign-in has not changed."
                    : "You’re signed in. Google Antigravity requires account verification before this model can start. Your existing connection has not changed."
                  : "Google Antigravity still requires account verification, but did not provide a link this private viewer can open. Your existing connection has not changed.",
                options: canVerify
                  ? [
                      { value: "verify", label: "Continue with Google" },
                      { value: "retry", label: "Check again" },
                    ]
                  : [{ value: "retry", label: "Check again" }],
              });
              if (next === "verify" && canVerify) {
                const progress = ctx.prompter.progress(
                  "Opening the private Google verification viewer…",
                );
                try {
                  viewerUnavailable = !(await enrollment.verifyInViewer({
                    agentId,
                    agentDir,
                    signal,
                    assertCurrent,
                    ...pending,
                    present: openNativeSetupViewer,
                  }));
                } finally {
                  progress.stop();
                }
                continue;
              }
              if (next !== "retry") {
                ctx.prompter.cancel?.("Antigravity setup canceled before verification.");
                throw new Error("Antigravity setup canceled before verification.");
              }
            }
          },
        })),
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
        ),
      );
    }
  },
});
