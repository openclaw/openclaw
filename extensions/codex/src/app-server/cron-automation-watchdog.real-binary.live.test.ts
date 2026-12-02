import fs from "node:fs/promises";
import path from "node:path";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import {
  createAgentHarnessHostCapabilitiesForTest,
  createMockPluginRegistry,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../../../src/config/io.runtime.js";
import { startGatewayWithClient } from "../../../../src/gateway/test-helpers.e2e.js";
import { captureEnv, setTestEnvValue } from "../../../../src/test-utils/env.js";
import { acquireTestPortBlock } from "../../../../src/test-utils/port-claims.js";
import { resolveCodexAppServerRuntimeOptions } from "./config.js";
import { runCodexAppServerAttempt } from "./run-attempt.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";

const LIVE =
  process.env.OPENCLAW_LIVE_TEST === "1" && process.env.OPENCLAW_LIVE_CODEX_AUTOMATIONS_RUN === "1";
const describeLive = LIVE ? describe : describe.skip;

// Managed Codex binary (0.172.0) bundled with the plugin; the system codex is older.
const CODEX_BIN = path.resolve(
  import.meta.dirname,
  "../../node_modules/@openai/codex/bin/codex.js",
);

afterEach(() => {
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
});

describeLive("Codex automations run survives the dynamic-tool watchdog (live)", () => {
  it("returns the Gateway acknowledgement after the requested wait without a watchdog timeout", async () => {
    await withTempDir("openclaw-codex-automations-watchdog-", async (root) => {
      // KERNEL_TEST_ENV sets OPENCLAW_SKIP_CRON=1; the script runtime must start.
      setTestEnvValue("OPENCLAW_SKIP_CRON", "0");

      const token = "live-automations-token";
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      const fixture = await startGatewayWithClient({
        cfg: {
          gateway: { auth: { mode: "token", token } },
          cron: { enabled: true, triggers: { enabled: true } },
          tools: { web: { search: { enabled: false } } },
        },
        configPath: path.join(root, "openclaw.json"),
        token,
        portClaim,
        scopes: ["operator.admin"],
      });
      let closeHost: (() => void) | undefined;
      let restoreCodexHome: (() => void) | undefined;
      try {
        const sessionKey = "agent:main:live-automations";
        // A script job that sleeps ~15s so the bounded wait (10s) elapses before the
        // run finishes; the ack therefore arrives just after the model's 10s budget.
        const added = await fixture.client.request<{ id: string }>("cron.add", {
          name: "live-sleep-15s",
          agentId: "main",
          owner: { agentId: "main", sessionKey },
          schedule: { kind: "at", at: "2031-01-01T00:00:00.000Z" },
          deleteAfterRun: false,
          sessionTarget: "isolated",
          payload: {
            kind: "script",
            script: "await new Promise((r) => setTimeout(r, 15_000)); json({ slept: true });",
            timeoutSeconds: 30,
          },
          delivery: { mode: "none" },
        });
        const jobId = added.id;

        // Live runs must not reuse the developer's real Codex home: a copied provider
        // section can carry http_headers, env_http_headers, env_key or
        // experimental_bearer_token that Codex sends to whatever base_url it is pointed
        // at. A fresh CODEX_HOME holding exactly one explicit provider keeps every
        // credential source under this test's control and leaves ~/.codex untouched.
        const liveBaseUrl =
          process.env.OPENCLAW_LIVE_CODEX_BASE_URL ?? "https://api.kimi.com/coding/v1";
        const liveApiKey = process.env.OPENCLAW_LIVE_CODEX_API_KEY?.trim() ?? "";
        if (!liveApiKey) {
          throw new Error(
            "OPENCLAW_LIVE_CODEX_API_KEY is required: the dedicated live provider authenticates only through its env_key.",
          );
        }
        const liveModel = process.env.OPENCLAW_LIVE_CODEX_MODEL ?? "kimi-for-coding";
        const liveCodexHome = path.join(root, "codex-home");
        await fs.mkdir(liveCodexHome, { recursive: true });
        await fs.writeFile(
          path.join(liveCodexHome, "config.toml"),
          [
            `model = ${JSON.stringify(liveModel)}`,
            'model_provider = "openclaw-live"',
            "disable_response_storage = true",
            'web_search = "disabled"',
            'approval_policy = "never"',
            "",
            "[model_providers.openclaw-live]",
            'name = "OpenClaw live test provider"',
            `base_url = ${JSON.stringify(liveBaseUrl)}`,
            'wire_api = "responses"',
            // The sole credential: Codex reads this variable from the spawn environment,
            // so no inherited auth.json, provider headers or bearer token is involved.
            'env_key = "OPENCLAW_LIVE_CODEX_API_KEY"',
            "requires_openai_auth = false",
            "supports_websockets = false",
            "request_max_retries = 0",
            "stream_max_retries = 0",
            "",
          ].join("\n"),
          "utf8",
        );
        // Point the spawned Codex process (and the attempt's home verification) at the
        // staged home; the operator's CODEX_HOME is restored in the outer finally.
        const codexHomeEnv = captureEnv(["CODEX_HOME"]);
        restoreCodexHome = () => codexHomeEnv.restore();
        setTestEnvValue("CODEX_HOME", liveCodexHome);

        const runtime = resolveCodexAppServerRuntimeOptions({
          pluginConfig: { appServer: { homeScope: "user", command: CODEX_BIN } },
          env: {},
        });
        const client = await createIsolatedCodexAppServerClient({
          startOptions: runtime.start,
          agentDir: path.join(root, "agent"),
          authProfileId: null,
          timeoutMs: 120_000,
        });
        try {
          const listed = await client.request<{
            data: Array<{ model: string; isDefault?: boolean }>;
          }>(
            "model/list",
            { limit: 100, cursor: null, includeHidden: false },
            { timeoutMs: 60_000 },
          );
          // The live provider serves only the model named in its config.toml; model/list
          // reports Codex's built-in catalog defaults, which this provider rejects.
          const modelId = liveModel;
          console.log(
            "LIVE_AUTOMATIONS_MODELS " +
              JSON.stringify({
                modelId,
                models: listed.data.map((m) => m.model),
              }),
          );

          initializeGlobalHookRunner(createMockPluginRegistry([]));
          const toolEvents: Array<{ phase?: string; at: number; isError?: boolean; text: string }> =
            [];
          const params = {
            sessionId: "live-automations-session",
            sessionKey,
            agentId: "main",
            sessionPersistence: "detached",
            sessionFile: path.join(root, "session.jsonl"),
            workspaceDir: root,
            cwd: root,
            agentDir: path.join(root, "agent"),
            provider: "codex",
            modelId,
            model: {
              id: modelId,
              name: modelId,
              provider: "codex",
              api: "openai-chatgpt-responses",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200_000,
              maxTokens: 8_000,
              compat: { supportsTools: true },
            },
            prompt: [
              "Call the `automations` tool now. This is mandatory: your very first action must be",
              "a single `automations` tool call with",
              `arguments {"action":"run","jobId":"${jobId}","runMode":"force","timeoutMs":10000}.`,
              "Do not answer in plain text first. Do not call any other tool. Do not ask questions.",
              "Wait for the tool result, then reply with the single word DONE.",
            ].join(" "),
            runId: "live-automations-run",
            contextTokenBudget: 150_000,
            contextWindowInfo: {
              tokens: 150_000,
              referenceTokens: 200_000,
              source: "agentContextTokens",
            },
            thinkLevel: "medium",
            disableTools: false,
            config: {
              cron: { enabled: true, triggers: { enabled: true } },
              tools: { web: { search: { enabled: false } } },
            },
            timeoutMs: 240_000,
            trigger: "user",
            oneShotCliRun: true,
            senderIsOwner: true,
            authStorage: {},
            authProfileStore: { version: 1, profiles: {} },
            modelRegistry: {},
            onAgentEvent: (event: { stream: string; data: Record<string, unknown> }) => {
              if (event.stream === "tool" && event.data?.name === "automations") {
                toolEvents.push({
                  phase: event.data.phase as string | undefined,
                  at: Date.now(),
                  isError: event.data.isError as boolean | undefined,
                  text: JSON.stringify(event.data.result ?? {}),
                });
              }
            },
          } as unknown as EmbeddedRunAttemptParams;
          const host = await createAgentHarnessHostCapabilitiesForTest({
            attempt: params,
            pluginId: "codex",
            nativeModelPolicySupport: "exact",
          });
          params.hostCapabilities = host.capabilities;
          closeHost = host.close;

          await captureRuntimeConfigAsyncReader()();
          const result = await runInHarnessToolAuthorityForTest(params, "codex", (prepared) =>
            runCodexAppServerAttempt(prepared as EmbeddedRunAttemptParams, {
              bindingStore: createCodexTestBindingStore(),
              pluginConfig: { appServer: { homeScope: "user", command: CODEX_BIN } },
              nativeHookRelay: { enabled: true, events: ["pre_tool_use"] },
              clientFactory: async () => client,
            }),
          );

          const startEvt = toolEvents.find((event) => event.phase === "start");
          const resultEvt = toolEvents.find((event) => event.phase === "result");
          const ackAfterMs = startEvt && resultEvt ? resultEvt.at - startEvt.at : Number.NaN;
          // Redacted single-line trace for the PR: ack after the 10s request, within 70s.
          console.log(
            "LIVE_AUTOMATIONS_TRACE " +
              JSON.stringify({
                tool: "automations",
                args: { action: "run", runMode: "force", timeoutMs: 10_000, jobId: "<redacted>" },
                ackAfterMs,
                resultIsError: resultEvt?.isError ?? null,
                watchdogTimeout: toolEvents.some((event) => /timed out/i.test(event.text)),
                terminal: result.terminal?.kind ?? null,
              }),
          );

          expect(startEvt, "automations tool call should start").toBeDefined();
          expect(resultEvt, "automations tool call should produce a result").toBeDefined();
          // The ack lands after the model's 10s wait but within the 70s transport budget.
          expect(ackAfterMs).toBeGreaterThan(10_000);
          expect(ackAfterMs).toBeLessThan(70_000);
          // No watchdog timeout, and the run was actually accepted.
          expect(toolEvents.every((event) => !/timed out/i.test(event.text))).toBe(true);
          expect(resultEvt?.isError).not.toBe(true);
          // text is JSON.stringify(result); the inner payload quotes are escaped.
          expect(resultEvt?.text).toContain('\\"enqueued\\":true');
          expect(result.terminal.kind).toBe("ok");
        } finally {
          await client.closeAndWait();
        }
      } finally {
        restoreCodexHome?.();
        closeHost?.();
        await fixture.server.close();
        await portClaim.release();
      }
    });
  }, 300_000);
});
