import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import {
  buildGeminiApiKeyPrepareContext,
  stageGeminiPreparedExecution,
} from "./cli-backend-auth.test-helpers.js";
import { buildGoogleGeminiCliBackend } from "./cli-backend.js";

it("keeps Gemini's native compression setting while preparing an admitted resumed route", async () => {
  await withTempDir("openclaw-gemini-profile-parity-", async (workspaceDir) => {
    const backend = buildGoogleGeminiCliBackend();
    const systemSettingsPath = path.join(workspaceDir, "fixture-settings.json");
    const mcpUrl = "http://127.0.0.1:23119/mcp";
    await fs.writeFile(
      systemSettingsPath,
      JSON.stringify({
        model: { compressionThreshold: 0.67 },
        mcpServers: { openclaw: { url: mcpUrl } },
      }),
    );
    const context = {
      ...buildGeminiApiKeyPrepareContext(workspaceDir, "fixture@example.test"),
      contextTokenBudget: 32_000,
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettingsPath },
      toolAvailability: { native: [], openClaw: ["memory_search"] },
    };
    const prepared = await backend.prepareExecution?.(context);
    try {
      expect(prepared).toMatchObject({
        toolAvailabilityEnforced: true,
        env: { GEMINI_API_KEY: "gemini-api-key" },
      });
      expect(prepared?.clearEnv).toContain("GOOGLE_API_KEY");
      expect(prepared?.env).not.toHaveProperty("GEMINI_SYSTEM_MD");

      await stageGeminiPreparedExecution(prepared);
      const preparedSettingsPath = prepared?.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
      assert(preparedSettingsPath);
      const stagedSettings: unknown = JSON.parse(await fs.readFile(preparedSettingsPath, "utf8"));
      expect(stagedSettings).toMatchObject({
        model: { compressionThreshold: 0.67 },
        security: { auth: { selectedType: "gemini-api-key" } },
        tools: { core: ["mcp_openclaw_*"] },
        mcp: { allowed: ["openclaw"] },
        mcpServers: { openclaw: { url: mcpUrl, includeTools: ["memory_search"] } },
      });

      const baseArgs = [
        "--resume",
        "fixture-session",
        "--model",
        context.modelId,
        "--prompt",
        "Continue the fixture turn.",
      ];
      expect(
        backend.resolveExecutionArgs?.({ ...context, useResume: true, baseArgs }),
      ).toStrictEqual([...baseArgs, "--skip-trust", "--allowed-mcp-server-names", "openclaw"]);
      expect(backend).toMatchObject({ ownsNativeCompaction: true });
      expect(backend.manualCompaction).toBeUndefined();
    } finally {
      await prepared?.cleanup?.();
    }
  });
});
