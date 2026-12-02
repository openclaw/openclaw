import fs from "node:fs/promises";
import os from "node:os";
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
import { setTestEnvValue } from "../../../../src/test-utils/env.js";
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

        // Point the staged Codex copy at a responses-compatible endpoint so the model can
        // actually run; the real config is left untouched. The default is the Kimi coding
        // responses endpoint, which serves the configured model and supports tool calling.
        const liveBaseUrl =
          process.env.OPENCLAW_LIVE_CODEX_BASE_URL ?? "https://api.kimi.com/coding/v1";
        const liveApiKey = process.env.OPENCLAW_LIVE_CODEX_API_KEY ?? "";
        const liveModel = process.env.OPENCLAW_LIVE_CODEX_MODEL ?? "kimi-for-coding";
        const stagedCodexDir = path.join(os.homedir(), ".codex");
        const stagedConfig = path.join(stagedCodexDir, "config.toml");
        const configText = await fs.readFile(stagedConfig, "utf8");
        const configuredModel = liveModel || /^model\s*=\s*"([^"]+)"/m.exec(configText)?.[1];
        await fs.writeFile(
          stagedConfig,
          configText
            // The staged config references an external model catalog by relative path that is not
            // a staged live-auth file; drop it so config/read resolves inside the isolated HOME.
            .replace(/^model_catalog_json\s*=.*$/m, "")
            .replace(/^base_url\s*=\s*"[^"]*"/m, `base_url = "${liveBaseUrl}"`)
            .replace(/^model\s*=\s*"[^"]*"/m, `model = "${configuredModel}"`)
            // Prevent inherited provider credentials from reaching the live endpoint:
            // Codex reads env_key from the provider section and sends it as bearer auth;
            // dropping it ensures only the explicitly supplied auth.json key is used.
            .replace(/^env_key\s*=.*$/m, "")
            // Codex also falls back to auth.json OPENAI_API_KEY when requires_openai_auth
            // is true; disabling it prevents the original provider's key from leaking.
            .replace(/^requires_openai_auth\s*=.*$/m, "requires_openai_auth = false"),
          "utf8",
        );
        if (liveApiKey) {
          await fs.writeFile(
            path.join(stagedCodexDir, "auth.json"),
            JSON.stringify({ OPENAI_API_KEY: liveApiKey }),
            "utf8",
          );
        } else {
          // No live key supplied — remove staged auth.json so inherited credentials
          // cannot reach the substituted endpoint.
          await fs.rm(path.join(stagedCodexDir, "auth.json"), { force: true });
        }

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
          // The provider only serves the model named in config.toml; model/list reports the
          // built-in catalog defaults, which this provider rejects with model_not_found.
          const modelId =
            configuredModel ??
            listed.data.find((model) => model.isDefault)?.model ??
            listed.data[0]?.model;
          console.log(
            "LIVE_AUTOMATIONS_MODELS " +
              JSON.stringify({
                modelId,
                configuredModel: configuredModel ?? null,
                models: listed.data.map((m) => m.model),
              }),
          );
          if (!modelId) {
            throw new Error("Codex model/list returned no models");
          }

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
        closeHost?.();
        await fixture.server.close();
        await portClaim.release();
      }
    });
  }, 300_000);
});
