import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, onTestFinished, vi } from "vitest";
import { testing as cliBackends } from "../../agents/cli-backends.test-support.js";
import { publishPreparedModelRuntimeSnapshot } from "../../agents/prepared-model-runtime.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CliBackendExecuteContextV2 } from "../../plugins/cli-backend.types.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { handleBtwCommand } from "./commands-btw.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

it("keeps /btw on the native Claude account instead of an unselected saved API key", async () => {
  const nativeToken = "synthetic-native-claude-account";
  const savedKey = "synthetic-unselected-anthropic-api-key";
  const accounts: string[] = [];
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", nativeToken);
  onTestFinished(() => {
    cliBackends.resetDepsForTest();
    vi.unstubAllEnvs();
  });
  await withOpenClawTestState({ label: "btw-cli-account" }, async (state) => {
    await withServer(
      (request, response) => {
        accounts.push(String(request.headers["x-api-key"] ?? request.headers.authorization));
        response.writeHead(402, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { type: "billing_error", message: "API used" } }));
      },
      async (baseUrl) => {
        const model = "claude-sonnet-4-6";
        const cfg: OpenClawConfig = {
          commands: { text: true },
          plugins: { enabled: false },
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              workspace: state.workspaceDir,
              skipBootstrap: true,
              model: `anthropic/${model}`,
            },
          },
          tools: { deny: ["*"] },
          models: {
            providers: {
              anthropic: {
                api: "anthropic-messages",
                baseUrl,
                request: { allowPrivateNetwork: true },
                models: [
                  {
                    id: model,
                    name: model,
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 200_000,
                    maxTokens: 4096,
                  },
                ],
              },
            },
          },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "anthropic:unused": { type: "api_key", provider: "anthropic", key: savedKey },
          },
        });
        cliBackends.setDepsForTest({
          resolvePluginSetupCliBackend: () => undefined,
          resolveRuntimeCliBackends: () => [
            {
              id: "claude-cli",
              modelProvider: "anthropic",
              pluginId: "anthropic",
              subscriptionAuthDispatch: true,
              nativeToolMode: "selectable",
              toolAvailabilityEnforcement: "prepare-execution",
              config: {
                command: process.execPath,
                output: "jsonl",
                jsonlDialect: "claude-stream-json",
              },
              prepareExecution: () => ({
                toolAvailabilityEnforced: true,
                async *executeV2({ env }: CliBackendExecuteContextV2) {
                  accounts.push(env.ANTHROPIC_API_KEY ?? env.CLAUDE_CODE_OAUTH_TOKEN ?? "none");
                  yield { type: "result", subtype: "success", result: "Native account answered." };
                },
              }),
            },
          ],
        });
        await publishPreparedModelRuntimeSnapshot(
          {
            config: cfg,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            loadRuntimePlugins: true,
          },
          { provenance: "configured", catalogMode: "static" },
        );
        const scope = {
          agentId: "main",
          sessionId: "btw-source",
          sessionKey: "agent:main:btw-source",
          storePath: state.statePath("agents", "main", "openclaw-agent.sqlite"),
        };
        const entry = {
          sessionId: scope.sessionId,
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: model,
          agentRuntimeOverride: "claude-cli",
        };
        await upsertSessionEntryCore(scope, entry);
        const manager = await SessionManager.openAsync(scope);
        await manager.appendMessageAsync({
          role: "user",
          content: "Remember the source.",
          timestamp: 1,
        });
        await manager.appendMessageAsync(
          makeAgentAssistantMessage({
            provider: "anthropic",
            model,
            api: "anthropic-messages",
            content: [{ type: "text", text: "Remembered." }],
          }),
        );
        const result = await handleBtwCommand(
          {
            ...buildCommandTestParams("/btw What did I ask?", cfg, undefined, {
              workspaceDir: state.workspaceDir,
            }),
            ...scope,
            agentDir: state.agentDir(),
            runtimePolicySessionKey: scope.sessionKey,
            sessionEntry: entry,
            provider: "anthropic",
            model,
          },
          true,
        );
        expect(accounts, JSON.stringify(result)).toEqual([nativeToken]);
        expect(accounts).not.toContain(savedKey);
        expect(result?.reply).toMatchObject({ text: "Native account answered." });
      },
    );
  });
});
