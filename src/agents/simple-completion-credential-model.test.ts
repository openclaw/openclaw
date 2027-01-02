import { describe, expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import { persistAuthProfileBatch } from "./auth-profiles/upsert-with-lock.js";
import { resolveSimpleCompletionAuthStore } from "./simple-completion-credential-model.js";

describe("resolveSimpleCompletionAuthStore", () => {
  it("loads the saved credential store for an explicit profile on a non-openai provider", async () => {
    await withOpenClawTestState({ label: "simple-completion-credential-model" }, async (state) => {
      const agentDir = state.agentDir();
      const credential = createApiKeyCredential("google", "paid-key");
      await persistAuthProfileBatch({
        agentDir,
        profiles: [{ profileId: "google:paid", credential }],
      });

      const store = await resolveSimpleCompletionAuthStore({
        provider: "google",
        pluginOwnedAuth: false,
        agentDir,
        profileId: "google:paid",
      });

      expect(store?.profiles["google:paid"]).toEqual(credential);
    });
  });

  it("keeps returning no store without an explicit profile on a non-openai provider", async () => {
    await withOpenClawTestState({ label: "simple-completion-credential-model" }, async (state) => {
      const agentDir = state.agentDir();
      await persistAuthProfileBatch({
        agentDir,
        profiles: [
          { profileId: "google:free", credential: createApiKeyCredential("google", "free-key") },
        ],
      });

      const store = await resolveSimpleCompletionAuthStore({
        provider: "google",
        pluginOwnedAuth: false,
        agentDir,
      });

      expect(store).toBeUndefined();
    });
  });

  it("returns a caller-supplied store without reloading", async () => {
    await withOpenClawTestState({ label: "simple-completion-credential-model" }, async (state) => {
      const supplied = {
        version: 1 as const,
        profiles: { "google:paid": createApiKeyCredential("google", "paid-key") },
      };

      const store = await resolveSimpleCompletionAuthStore({
        provider: "google",
        pluginOwnedAuth: false,
        agentDir: state.agentDir(),
        profileId: "google:paid",
        authStore: supplied,
      });

      expect(store).toBe(supplied);
    });
  });

  it("still loads the store for openai without an explicit profile", async () => {
    await withOpenClawTestState({ label: "simple-completion-credential-model" }, async (state) => {
      const agentDir = state.agentDir();
      const credential = createApiKeyCredential("openai", "openai-key");
      await persistAuthProfileBatch({
        agentDir,
        profiles: [{ profileId: "openai:image-fixture", credential }],
      });

      const store = await resolveSimpleCompletionAuthStore({
        provider: "openai",
        pluginOwnedAuth: false,
        agentDir,
      });

      expect(store?.profiles["openai:image-fixture"]).toEqual(credential);
    });
  });
});
