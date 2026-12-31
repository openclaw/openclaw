import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../auth-profiles/credential-fixtures.test-support.js";
import { saveAuthProfileStore } from "../auth-profiles/store-runtime.js";
import type { createCliRunnerPrepareFixture } from "../cli-runner.test-helpers.js";
import { setRawCliBackendForPrepareTest } from "./prepare-mcp.test-support.js";
import { setCliRunnerPrepareTestDeps } from "./prepare.test-support.js";

/** Reuse the preparation fixture's lifetime and auth isolation for provider-owned credentials. */
export function registerCliAuthPreparationTests(
  getFixture: () => ReturnType<typeof createCliRunnerPrepareFixture>,
) {
  it("still materializes selected API keys for Gemini CLI preparation", async () => {
    const fixture = getFixture();
    const { dir } = fixture.session;
    const agentDir = path.join(dir, "agents", "main", "agent");
    const authProfileId = "google:api-key";
    const prepareExecution = vi.fn(async () => ({
      env: { GEMINI_CLI_HOME: path.join(agentDir, "gemini-home") },
    }));
    const resolveApiKeyForProfile = vi.fn(async () => ({
      apiKey: "resolved-api-key",
      profileId: authProfileId,
      profileType: "api_key" as const,
      provider: "google",
    }));
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      createAuthProfileStoreFixture({
        [authProfileId]: createApiKeyCredential("google", "stored-api-key"),
      }),
      agentDir,
    );
    setRawCliBackendForPrepareTest({
      id: "google-gemini-cli",
      pluginId: "google",
      bundleMcp: false,
      authEpochMode: "profile-only",
      prepareExecution,
      config: {
        command: "gemini",
        args: ["--prompt", "{prompt}"],
        output: "json",
        input: "arg",
        sessionMode: "existing",
      },
    });
    setCliRunnerPrepareTestDeps({
      resolveApiKeyForProfile,
    });

    await fixture.prepare({
      sessionKey: "agent:main:main",
      provider: "google-gemini-cli",
      model: "gemini-3.1-pro-preview",
      authProfileId,
      config: {},
    });

    expect(resolveApiKeyForProfile).toHaveBeenCalledOnce();
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId,
        authCredential: expect.objectContaining({
          type: "api_key",
          provider: "google",
          key: "resolved-api-key",
        }),
      }),
    );
  });

  it.each([
    { pluginId: "other", modelProvider: "zai", profile: undefined, reason: /registered Z.AI/ },
    { pluginId: "zai", modelProvider: "other", profile: undefined, reason: /registered Z.AI/ },
    { pluginId: "zai", modelProvider: "zai", profile: "zai:removed", reason: /sign in again/ },
  ])(
    "refuses Z.AI preparation without credential authority: $pluginId/$modelProvider/$profile",
    async ({ pluginId, modelProvider, profile, reason }) => {
      const prepareExecution = vi.fn(async () => undefined);
      const resolveApiKeyForProviderCore = vi.fn(async () => ({
        apiKey: "fixture-key",
        source: "models.json",
        mode: "api-key" as const,
      }));
      setRawCliBackendForPrepareTest({
        id: "zai-claude-agent-sdk",
        pluginId,
        modelProvider,
        bundleMcp: false,
        prepareExecution,
        config: { command: "claude", output: "jsonl", input: "stdin" },
      });
      setCliRunnerPrepareTestDeps({ resolveApiKeyForProviderCore });
      await expect(
        getFixture().prepare({
          sessionKey: "agent:main:main",
          provider: "zai-claude-agent-sdk",
          model: "glm-5.3-flash",
          config: {},
          authProfileId: profile,
        }),
      ).rejects.toThrow(reason);
      expect(resolveApiKeyForProviderCore).not.toHaveBeenCalled();
      expect(prepareExecution).not.toHaveBeenCalled();
    },
  );

  it("uses only the selected Z.AI profile during Z.AI preparation", async () => {
    const fixture = getFixture();
    const agentDir = path.join(fixture.session.dir, "agents", "main", "agent");
    const authProfileId = "zai:selected";
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      createAuthProfileStoreFixture({
        [authProfileId]: createApiKeyCredential("zai", "stored-fixture"),
      }),
      agentDir,
    );
    const prepareExecution = vi.fn(async () => undefined);
    const resolveApiKeyForProviderCore = vi.fn(async () => {
      throw new Error("Unexpected provider fallback");
    });
    const resolveApiKeyForProfile = vi.fn(async () => ({
      apiKey: "selected-fixture",
      profileId: authProfileId,
      profileType: "api_key" as const,
      provider: "zai",
    }));
    setRawCliBackendForPrepareTest({
      id: "zai-claude-agent-sdk",
      pluginId: "zai",
      modelProvider: "zai",
      bundleMcp: false,
      prepareExecution,
      config: { command: "claude", output: "jsonl", input: "stdin" },
    });
    setCliRunnerPrepareTestDeps({ resolveApiKeyForProfile, resolveApiKeyForProviderCore });
    await fixture.prepare({
      sessionKey: "agent:main:main",
      provider: "zai-claude-agent-sdk",
      model: "glm-5.3-flash",
      authProfileId,
      config: {},
    });
    expect(resolveApiKeyForProviderCore).not.toHaveBeenCalled();
    expect(resolveApiKeyForProfile).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: authProfileId, allowProfileFallback: false }),
    );
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId,
        authCredential: expect.objectContaining({
          type: "api_key",
          provider: "zai",
          key: "selected-fixture",
        }),
      }),
    );
  });

  it("resolves ZAI provider config auth through the backend model provider", async () => {
    const fixture = getFixture();
    const prepareExecution = vi.fn(async () => undefined);
    const resolveApiKeyForProviderCore = vi.fn(async () => ({
      apiKey: "configured-zai-key",
      source: "models.json",
      mode: "api-key" as const,
    }));
    setRawCliBackendForPrepareTest({
      id: "zai-claude-agent-sdk",
      pluginId: "zai",
      modelProvider: "zai",
      bundleMcp: false,
      prepareExecution,
      config: {
        command: "claude",
        args: ["--print"],
        output: "jsonl",
        input: "stdin",
        sessionMode: "existing",
      },
    });
    setCliRunnerPrepareTestDeps({ resolveApiKeyForProviderCore });

    await fixture.prepare({
      sessionKey: "agent:main:main",
      provider: "zai-claude-agent-sdk",
      model: "glm-5.3-flash",
      config: {},
    });

    expect(resolveApiKeyForProviderCore).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "zai", allowAuthProfileFallback: false }),
    );
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        authCredential: expect.objectContaining({
          type: "api_key",
          provider: "zai",
          key: "configured-zai-key",
        }),
      }),
    );
  });
}
