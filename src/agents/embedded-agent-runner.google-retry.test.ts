import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { disposeAllSessionMcpRuntimes } from "./agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner/run.js";
import { publishPreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import {
  completionChunk,
  completionModelDefinition,
  startCompletionServer,
} from "./simple-completion.test-support.js";

vi.mock("../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));

beforeEach(async () => {
  await bindSessionMcpRuntimeTestScheduler();
  vi.mocked(sleepWithAbort).mockClear();
});
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  vi.restoreAllMocks();
});

it.each([
  { provider: "google", maxRetries: 0, expected: 1, recover: false },
  { provider: "google", maxRetries: 1, expected: 2, recover: false },
  { provider: "google", maxRetries: undefined, expected: 27, recover: false },
  { provider: "google", maxRetries: 1, expected: 1, recover: true },
  { provider: "openai", maxRetries: 1, expected: 2, recover: true },
  { provider: "openai", maxRetries: 1, expected: 1, recover: false, maxRetryWindowMs: 4000 },
] as const)(
  "reads $provider retry settings from disk (maxRetries=$maxRetries, recover=$recover)",
  async (scenario) => {
    const { provider, maxRetries, expected, recover } = scenario;
    const maxRetryWindowMs = "maxRetryWindowMs" in scenario ? scenario.maxRetryWindowMs : undefined;
    await withOpenClawTestState(
      {
        label: "provider-settings-retry",
        env: {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          OPENAI_API_KEY: undefined,
          GOOGLE_CLOUD_PROJECT: "fixture",
          GOOGLE_CLOUD_LOCATION: "global",
        },
      },
      async (state) => {
        installPrivateUpdateHandoffStore(state.root);
        const google = provider === "google";
        const model = google ? "gemini-2.5-flash" : "fixture-model";
        const requests: Array<{
          url: string | undefined;
          credential: string | string[] | undefined;
        }> = [];
        await using upstream = await startCompletionServer((request, reply) => {
          request.resume();
          requests.push({
            url: request.url,
            credential: google ? request.headers["x-goog-api-key"] : request.headers.authorization,
          });
          if (!recover || (!google && requests.length === 1)) {
            reply.writeHead(503, {
              "content-type": "application/json",
              "retry-after": google ? "0" : "5",
            });
            reply.end(
              JSON.stringify({
                error: google
                  ? { code: 503, status: "UNAVAILABLE", message: "Synthetic unavailable" }
                  : { type: "server_error", message: "Synthetic unavailable" },
              }),
            );
            return;
          }
          reply.writeHead(200, { "content-type": "text/event-stream" });
          reply.end(
            google
              ? `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Recovered" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`
              : completionChunk("Recovered", model),
          );
        });
        const config: OpenClawConfig = {
          agents: {
            ownership: "explicit",
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: { primary: `${provider}/${model}`, fallbacks: [] },
              models: { [`${provider}/${model}`]: { agentRuntime: { id: "openclaw" } } },
            },
          },
          models: {
            mode: "replace",
            providers: {
              [provider]: {
                api: google ? "google-vertex" : "openai-completions",
                baseUrl: google ? upstream.origin : upstream.baseUrl,
                apiKey: "synthetic-provider-key",
                agentRuntime: { id: "openclaw" },
                models: [completionModelDefinition({ id: model, contextWindow: 128_000 })],
              },
            },
          },
          plugins: { allow: [provider], slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: { deny: ["*"] },
        };
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        await mkdir(state.agentDir(), { recursive: true });
        const retrySettings = google
          ? maxRetries === undefined
            ? undefined
            : { maxRetries }
          : { maxRetries, maxRetryDelayMs: 1000, maxRetryWindowMs };
        await writeFile(
          path.join(state.agentDir(), "settings.json"),
          JSON.stringify(retrySettings ? { retry: { provider: retrySettings } } : {}),
        );
        await publishPreparedModelRuntimeSnapshot(
          {
            config,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            loadRuntimePlugins: true,
          },
          { provenance: "configured", catalogMode: "static" },
        );
        const runId = `retry-${provider}-${String(maxRetries)}-${String(recover)}`;
        const admission = prepareSystemAgentRunAdmission(
          config,
          runId,
          "main",
          "provider-settings",
        );
        const onAgentEvent = vi.fn();
        try {
          const outcome = await runEmbeddedAgent({
            config,
            preparedRunAdmission: admission,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            sessionId: runId,
            sessionKey: `agent:main:${runId}`,
            runId,
            provider,
            model,
            agentHarnessRuntimeOverride: "openclaw",
            modelSelectionLocked: true,
            disableTools: true,
            thinkLevel: "off",
            prompt: "Reply.",
            timeoutMs: 30_000,
            onAgentEvent,
          }).then(
            (result) => ({ kind: "result", result }) as const,
            (error: unknown) => ({ kind: "error", error }) as const,
          );
          expect(requests).toEqual(
            Array.from({ length: expected }, () => ({
              url: google
                ? `/v1/projects/fixture/locations/global/publishers/google/models/${model}:streamGenerateContent?alt=sse`
                : "/v1/chat/completions",
              credential: google ? "synthetic-provider-key" : "Bearer synthetic-provider-key",
            })),
          );
          if (recover) {
            expect(outcome).toMatchObject({
              kind: "result",
              result: {
                payloads: expect.arrayContaining([expect.objectContaining({ text: "Recovered" })]),
              },
            });
          } else {
            expect(
              outcome.kind === "error" ? String(outcome.error) : JSON.stringify(outcome.result),
            ).toMatch(/503|Synthetic unavailable/);
          }
          if (maxRetryWindowMs !== undefined) {
            expect(sleepWithAbort).not.toHaveBeenCalled();
          } else if (!google) {
            expect(vi.mocked(sleepWithAbort).mock.calls.map(([delay]) => delay)).toContain(5000);
            expect(onAgentEvent).toHaveBeenCalledWith(
              expect.objectContaining({
                stream: "run_status",
                data: expect.objectContaining({ phase: "retrying", delayMs: 5000 }),
              }),
            );
          }
        } finally {
          admission.close();
        }
      },
    );
  },
);
