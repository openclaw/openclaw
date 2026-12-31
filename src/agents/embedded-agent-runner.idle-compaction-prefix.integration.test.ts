import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { captureSessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import * as hostMemory from "../infra/host-memory.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import {
  notePromptCacheKeepWarmChange,
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState as warm,
} from "./prompt-cache-keep-warm-candidates.js";
import { runPromptCacheKeepWarm } from "./prompt-cache-keep-warm.js";
import { waitForSessionMaintenance } from "./session-maintenance/coordinator.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "./sessions/compaction/checkpoint.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";
import { createZeroUsageFixture } from "./test-helpers/usage-fixtures.js";

const api = "anthropic-messages";
const provider = "anthropic";
const model = "claude-sonnet-4-6";
const summary = "The archive contains the copper ledger.";
const recentAnswer = "The latest inventory is complete.";
const promptTokens = 160_000;
const maxTokens = 731;
const minute = 60_000;
const beforeMidnight = Date.parse("2026-12-16T23:50:00Z");

function idleConfig(state: OpenClawTestState, promptHook = "") {
  const pluginId = "idle-proof";
  const plugin = writeTempPlugin({
    dir: state.path("plugins"),
    id: pluginId,
    filename: "index.cjs",
    manifest: { activation: { onStartup: true }, contracts: { tools: ["cache_probe"] } },
    body: `module.exports = { id: "idle-proof", register(api) {
      ${promptHook}
      api.registerTool({ name: "cache_probe", label: "Probe", description: "Check the ledger.",
        parameters: { type: "object", properties: {} },
        execute: async () => { throw new Error("Unexpected tool execution"); } });
    }};`,
  });
  const config = cacheRunnerConfig({
    api,
    provider,
    model,
    workspaceDir: state.workspaceDir,
    pluginId,
    pluginDir: path.dirname(plugin),
    apiKey: "synthetic-idle-proof",
    input: ["text"],
    tools: ["cache_probe"],
    modelSettings: { params: { cacheRetention: "short", transport: "sse", maxTokens } },
    contextWindow: 400_000,
  });
  config.agents = {
    ...config.agents,
    defaults: {
      ...config.agents?.defaults,
      model: { primary: `${provider}/${model}` },
      contextPruning: { mode: "off" },
      userTimezone: "UTC",
      compaction: { idle: true, keepRecentTokens: 100, memoryFlush: { enabled: false } },
    },
  };
  return config;
}

it.for(["valid", "malformed", "restored-cold", "restored-warm", "code-mode", "revoked"] as const)(
  "uses only warm forks for a %s idle checkpoint and commits only accepted work after expiry",
  { timeout: 180_000 },
  async (reply, { signal }) => {
    await withOpenClawTestState(
      {
        label: "idle-prefix",
        env: { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined },
      },
      async (state) => {
        const config = idleConfig(state);
        const code = reply === "code-mode";
        const startedWithHistory = code || reply === "revoked";
        const toolsAllow = startedWithHistory
          ? ["cache_probe", "sessions_search", "sessions_history"]
          : ["cache_probe"];
        config.tools = { ...config.tools, allow: toolsAllow, codeMode: code };
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        const sessionId = `idle-prefix-${reply}`;
        const sessionKey = `agent:main:dashboard:${sessionId}`;
        const target = captureSessionTranscriptTargetBinding({
          agentId: "main",
          sessionId,
          sessionKey,
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        });
        const key = promptCacheKeepWarmCandidateKey(target.agentId, sessionKey);
        const host = getAiTransportHost();
        const previous = { ...warm };
        const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const clock = vi.spyOn(Date, "now");
        const requests: Array<{ method: string; url: string; body: unknown }> = [];
        const checkpointReply =
          reply === "malformed"
            ? "Missing checkpoint sections."
            : checkpointText({ Goal: summary });
        const run = async (runId: string, prompt: string) => {
          const admission = prepareSystemAgentRunAdmission(config, runId, "main", "idle-proof");
          try {
            const result = await runEmbeddedAgent({
              preparedRunAdmission: admission,
              agentId: target.agentId,
              sessionId,
              sessionKey,
              sessionTarget: target,
              agentDir: state.agentDir(),
              workspaceDir: state.workspaceDir,
              config,
              provider,
              model,
              agentHarnessRuntimeOverride: "openclaw",
              modelSelectionLocked: true,
              codeModeOverride: code,
              thinkLevel: "off",
              toolsAllow:
                reply === "revoked" && runId.endsWith("-resume") ? ["cache_probe"] : toolsAllow,
              runId,
              timeoutMs: 90_000,
              abortSignal: signal,
              prompt,
            });
            expect(result.meta.error).toBeUndefined();
            expect(result.meta.aborted).not.toBe(true);
          } finally {
            admission.close();
          }
        };
        try {
          warm.recoverAtMs = Infinity;
          warm.candidates = new Map();
          warm.notedSkips = new Map();
          warm.providerBackoffUntil = new Map();
          await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir: state.workspaceDir,
            throwOnLoadError: true,
          });
          await upsertSessionEntryCore(target, { sessionId, updatedAt: Date.now() });
          configureAiTransportHost({
            ...host,
            buildModelFetch: () => async (input, init) => {
              const request = new Request(input, init);
              const body: unknown = await request.json();
              requests.push({ method: request.method, url: request.url, body });
              const checkpoint = JSON.stringify(body).includes(CHECKPOINT_INSTRUCTION_MARKER);
              return providerResponse({
                api,
                model,
                id: `msg_idle_${requests.length}`,
                messageId: `idle_${requests.length}`,
                text: checkpoint ? checkpointReply : "Acknowledged.",
                calls: [],
                cacheRead: checkpoint ? promptTokens : 0,
              }).response;
            },
          });
          clock.mockReturnValue(beforeMidnight);
          await run(`${sessionId}-start`, "Archive record. ".repeat(300));
          expect(requests).toHaveLength(1);
          expect(requests[0]?.body).toMatchObject({ max_tokens: maxTokens });
          const original = snapshotProviderPrefix(api, requests[0]?.body);
          if (code) {
            expect(original.tools).toContain('"name":"exec"');
            expect(original.tools).toContain('"name":"wait"');
            expect(original.tools).not.toContain('"name":"sessions_search"');
          } else {
            expect(original.tools).toContain('"name":"cache_probe"');
            if (startedWithHistory) {
              expect(original.tools).toContain('"name":"sessions_search"');
              expect(original.tools).toContain('"name":"sessions_history"');
            }
          }
          expect(original.history.join("")).toContain("Current date: 2026-12-16");
          expect(original.breakpoints.length).toBeGreaterThan(0);

          const manager = await SessionManager.openAsync(target);
          const replyAt = Date.now();
          await manager.appendMessageAsync({
            role: "user",
            content: "Keep this inventory. ".repeat(40),
            timestamp: replyAt,
          });
          await manager.appendMessageAsync(
            makeAssistantMessageFixture({
              api,
              provider,
              model,
              timestamp: replyAt + 1,
              content: [{ type: "text", text: recentAnswer }],
              stopReason: "stop",
              errorMessage: undefined,
              usage: {
                ...createZeroUsageFixture(),
                input: promptTokens - 100,
                cacheWrite: 100,
                cacheWrite5m: 100,
                output: 5,
                totalTokens: promptTokens + 5,
              },
            }),
          );
          const before = (await SessionManager.openAsync(target)).getEntries();
          const lastPingAt = replyAt + 8 * minute;
          await upsertSessionEntryCore(target, {
            sessionId,
            updatedAt: replyAt,
            lastInteractionAt: replyAt,
            modelProvider: provider,
            model,
            promptCacheKeepWarm: {
              anchorEntryId: expectDefined(manager.getLeafId(), "settled reply"),
              provider,
              model,
              pings: 2,
              lastPingAt,
            },
          });
          notePromptCacheKeepWarmChange({ ...target, scope: "transcript" }, lastPingAt);
          clock.mockReturnValue(lastPingAt + 4 * minute);
          await runPromptCacheKeepWarm(signal);
          await Promise.all([...warm.summaries.values()].map(({ done }) => done));
          await waitForSessionMaintenance(sessionKey);
          const forks = requests.slice(1);
          expect(forks).toHaveLength(reply === "malformed" ? 2 : 1);
          for (const [index, { method, url, body }] of forks.entries()) {
            expect(method).toBe("POST");
            const endpoint = new URL(url);
            expect(endpoint.origin).toBe("https://api.anthropic.com");
            expect(endpoint.pathname).toBe("/v1/messages");
            expect(body).toMatchObject({
              model,
              max_tokens: maxTokens,
              tool_choice: { type: "none" },
            });
            expect(body).not.toHaveProperty("context_management");
            const prefix = snapshotProviderPrefix(api, body);
            assertStableProviderPrefix(original, prefix, { label: `idle fork ${index}` });
            const history = prefix.history.join("");
            expect(history).toContain("Archive record.");
            expect(history).toContain("Acknowledged.");
            expect(history).toContain(recentAnswer);
            const instruction = prefix.history.at(-1);
            expect(instruction).toContain(CHECKPOINT_INSTRUCTION_MARKER);
            expect(history).not.toContain("Current date: 2026-12-17");
            expect(prefix.breakpoints.at(-1)?.index).toBeLessThan(prefix.history.length - 1);
            if (index === 1) {
              expect(instruction).toContain("Your previous reply was not accepted");
            }
          }
          const settled = await SessionManager.openAsync(target);
          expect(settled.getEntries()).toEqual(before);
          const held = warm.held.get(key, settled.getSessionTarget());
          const stored = (await readSessionEntryReadOnlyInWorker(target))?.idleSummary;
          if (reply === "malformed") {
            expect(held).toBeUndefined();
            expect(stored).toBeUndefined();
            return;
          }
          const idle = expectDefined(held, "prepared idle checkpoint");
          expect(idle.result.summary).toContain(summary);
          expect(idle.result.summary).toContain("## Recent messages (verbatim)");
          expect(idle.result.summary).toContain("Archive record.");
          expect(idle.expiresAt).toBe(idle.endedAt + 5 * minute);
          expect(stored).toMatchObject({ result: { summary: idle.result.summary } });
          if (startedWithHistory || reply === "restored-cold" || reply === "restored-warm") {
            const owner = expectDefined(settled.getSessionTarget(), "idle checkpoint owner");
            warm.held.clear();
            expect(warm.held.get(key, owner)).toBeUndefined();
            expect((await readSessionEntryReadOnlyInWorker(target))?.idleSummary).toEqual(stored);
          }
          clock.mockReturnValue(reply === "restored-warm" ? idle.expiresAt : idle.expiresAt + 1);
          await run(`${sessionId}-resume`, "Continue the inventory.");
          expect(requests).toHaveLength(3);
          expect(requests[2]?.body).toMatchObject({ max_tokens: maxTokens });
          const resumed = snapshotProviderPrefix(api, requests[2]?.body).history.join("");
          const after = await SessionManager.openAsync(target);
          const checkpoints = after.getEntries().filter((entry) => entry.type === "compaction");
          const kept = reply === "restored-warm";
          expect(warm.held.get(key, after.getSessionTarget()) !== undefined).toBe(kept);
          clock.mockReset();
          await vi.waitFor(async () =>
            expect(
              (await readSessionEntryReadOnlyInWorker(target))?.idleSummary !== undefined,
            ).toBe(kept),
          );
          expect(resumed).toContain(recentAnswer);
          expect(resumed).toContain("Continue the inventory.");
          expect(resumed).toContain("Current date: 2026-12-17");
          expect(resumed).not.toContain(CHECKPOINT_INSTRUCTION_MARKER);
          if (reply === "restored-warm") {
            expect(checkpoints).toEqual([]);
            expect(resumed).toContain("Archive record.");
            expect(resumed).toContain("Acknowledged.");
            expect(resumed).not.toContain(summary);
            return;
          }
          expect(resumed).toContain(summary);
          const serializedSummary = JSON.stringify(idle.result.summary).slice(1, -1);
          expect(resumed).toContain(serializedSummary);
          expect(resumed.replace(serializedSummary, "")).not.toContain("Archive record.");
          expect(resumed).not.toContain("Acknowledged.");
          const footer = "use the `sessions_search` tool";
          expect(resumed.includes(footer)).toBe(code);
          const committed = expectDefined(checkpoints[0], "committed checkpoint");
          expect(committed.summary.includes(footer)).toBe(code);
          expect(idle.result.summary).not.toContain(footer);
          expect(checkpoints).toMatchObject([
            {
              summary: code ? expect.stringContaining(idle.result.summary) : idle.result.summary,
              firstKeptEntryId: idle.result.firstKeptEntryId,
            },
          ]);
        } finally {
          clock.mockRestore();
          pressure.mockRestore();
          const remaining = warm.held.get(key, target);
          if (remaining) {
            warm.held.discard(key, remaining);
          }
          Object.assign(warm, previous);
          cleanupSessionResources(sessionId);
          configureAiTransportHost(host);
          clearEmbeddedSessionPromptStates([sessionId]);
          await clearActivePluginRegistry();
        }
      },
    );
  },
);

it.for(["silent", "interrupted", "unusable-summary"] as const)(
  "sends a bounded history once after a long break when the last turn was %s",
  { timeout: 120_000 },
  async (last, { signal }) => {
    await withOpenClawTestState(
      {
        label: "cold-return",
        env: { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined },
      },
      async (state) => {
        const config = idleConfig(state);
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        const sessionId = `cold-return-${last}`;
        const sessionKey = `agent:main:dashboard:${sessionId}`;
        const target = captureSessionTranscriptTargetBinding({
          agentId: "main",
          sessionId,
          sessionKey,
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        });
        const key = promptCacheKeepWarmCandidateKey(target.agentId, sessionKey);
        const host = getAiTransportHost();
        const requests: unknown[] = [];
        const utilityModels: string[] = [];
        const run = async (runId: string, prompt: string) => {
          const admission = prepareSystemAgentRunAdmission(config, runId, "main", "cold-return");
          try {
            const result = await runEmbeddedAgent({
              preparedRunAdmission: admission,
              agentId: target.agentId,
              sessionId,
              sessionKey,
              sessionTarget: target,
              agentDir: state.agentDir(),
              workspaceDir: state.workspaceDir,
              config,
              provider,
              model,
              agentHarnessRuntimeOverride: "openclaw",
              modelSelectionLocked: true,
              codeModeOverride: false,
              thinkLevel: "off",
              toolsAllow: ["cache_probe"],
              runId,
              timeoutMs: 90_000,
              abortSignal: signal,
              prompt,
            });
            expect(result.meta.error).toBeUndefined();
          } finally {
            admission.close();
          }
        };
        try {
          await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir: state.workspaceDir,
            throwOnLoadError: true,
          });
          const start = Date.now() - 120 * minute;
          await upsertSessionEntryCore(target, { sessionId, updatedAt: start });
          const manager = await SessionManager.openAsync(target);
          const turns = 40;
          for (let turn = 0; turn < turns; turn++) {
            const ends = turn === turns - 1;
            await manager.appendMessageAsync({
              role: "user",
              content: turn === 20 ? "Never publish the ledger." : `Question ${turn}.`,
              timestamp: start + turn * 2,
            });
            await manager.appendMessageAsync(
              makeAssistantMessageFixture({
                api,
                provider,
                model,
                timestamp: start + turn * 2 + 1,
                content:
                  ends && last === "interrupted"
                    ? [{ type: "toolCall", id: "probe", name: "cache_probe", arguments: {} }]
                    : [
                        {
                          type: "text",
                          text:
                            ends && last === "silent"
                              ? "NO_REPLY"
                              : `Answer ${turn}. ${"Copper ledger. ".repeat(300)}`,
                        },
                      ],
                stopReason: ends && last === "interrupted" ? "toolUse" : "stop",
                errorMessage: undefined,
                usage: {
                  ...createZeroUsageFixture(),
                  input: promptTokens - 100,
                  cacheWrite: 100,
                  cacheWrite5m: 100,
                  totalTokens: promptTokens,
                },
              }),
            );
          }
          if (last === "unusable-summary") {
            const entryId = expectDefined(manager.getLeafId(), "settled reply");
            const source = expectDefined(
              await readActiveTranscriptEntryAnchorAsync({ ...target, entryId }),
              "summary source",
            );
            using replacement = warm.held.prepare(
              key,
              expectDefined(manager.getSessionTarget(), "summary owner"),
              source.storePath,
            );
            replacement.hold({
              source,
              route: { provider, model },
              expiresAt: start + 10 * minute,
              endedAt: start + 5 * minute,
              // Larger than the model's whole window, so it can never be applied.
              result: {
                summary: "Oversized summary. ".repeat(120_000),
                firstKeptEntryId: entryId,
                tokensBefore: promptTokens,
              },
            });
          }
          configureAiTransportHost({
            ...host,
            buildModelFetch: () => async (input, init) => {
              const body = (await new Request(input, init).json()) as { model: string };
              if (body.model === model) {
                requests.push(body);
              } else {
                utilityModels.push(body.model);
              }
              return providerResponse({
                api,
                model: body.model,
                id: `msg_cold_${requests.length}`,
                messageId: `cold_${requests.length}`,
                text: "Acknowledged.",
                calls: [],
              }).response;
            },
          });
          await run(`${sessionId}-back`, "I am back.");
          expect(requests).toHaveLength(1);
          expect(utilityModels).toHaveLength(2);
          const first = snapshotProviderPrefix(api, requests[0]);
          const sent = first.history.join("");
          expect(sent).toContain("I am back.");
          expect(sent).toContain("Never publish the ledger.");
          expect(sent).toContain("Answer 38.");
          expect(sent).not.toContain("Answer 5.");
          expect(sent).not.toContain("Oversized summary.");

          await run(`${sessionId}-next`, "And the next one?");
          expect(requests).toHaveLength(2);
          expect(utilityModels).toHaveLength(2);
          assertStableProviderPrefix(first, snapshotProviderPrefix(api, requests[1]), {
            label: "warm turn after the return",
          });
        } finally {
          const remaining = warm.held.get(key, target);
          if (remaining) {
            warm.held.discard(key, remaining);
          }
          cleanupSessionResources(sessionId);
          configureAiTransportHost(host);
          clearEmbeddedSessionPromptStates([sessionId]);
          await clearActivePluginRegistry();
        }
      },
    );
  },
);

it(
  "uses the foreground replacement in the overflow checkpoint before retrying",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withOpenClawTestState(
      {
        label: "overflow-hook",
        env: { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined },
      },
      async (state) => {
        const config = idleConfig(
          state,
          `
        let calls = 0;
        api.on("before_prompt_build", async () => ({
          systemPrompt: "Replacement policy " + ++calls,
          toolsAllow: ["cache_probe"],
        }));`,
        );
        config.agents!.defaults!.compaction = {
          enabled: false,
          idle: false,
          keepRecentTokens: 100,
          memoryFlush: { enabled: false },
        };
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        const manager = SessionManager.inMemory(state.workspaceDir);
        const sessionId = manager.getSessionId();
        const runId = "overflow-hook";
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", sessionId);
        const requests: unknown[] = [];
        const host = getAiTransportHost();
        const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          throw new Error("Unexpected network call in overflow recovery");
        });
        try {
          for (let turn = 0; turn < 8; turn++) {
            await manager.appendMessageAsync({
              role: "user",
              content: `Archive ${turn}. ${"Copper ledger. ".repeat(200)}`,
              timestamp: turn * 2 + 1,
            });
            await manager.appendMessageAsync(
              makeAssistantMessageFixture({
                api,
                provider,
                model,
                timestamp: turn * 2 + 2,
                stopReason: "stop",
                errorMessage: undefined,
                content: [{ type: "text", text: "Recorded." }],
              }),
            );
          }
          await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir: state.workspaceDir,
            throwOnLoadError: true,
          });
          configureAiTransportHost({
            ...host,
            buildModelFetch: () => async (input, init) => {
              const request = new Request(input, init);
              expect(request.method).toBe("POST");
              expect(new URL(request.url).pathname).toBe("/v1/messages");
              const body: unknown = await request.json();
              requests.push(body);
              if (requests.length === 1) {
                return Response.json(
                  {
                    type: "error",
                    error: {
                      type: "invalid_request_error",
                      message: "prompt is too long: 400001 tokens > 400000 maximum",
                    },
                  },
                  { status: 400 },
                );
              }
              return providerResponse({
                api,
                model,
                id: `msg_${requests.length}`,
                messageId: `reply_${requests.length}`,
                calls: [],
                text: JSON.stringify(body).includes(CHECKPOINT_INSTRUCTION_MARKER)
                  ? checkpointText({ Goal: summary })
                  : "Recovered.",
              }).response;
            },
          });
          const result = await runEmbeddedAgent({
            preparedRunAdmission: admission,
            agentId: "main",
            sessionId,
            sessionKey: `agent:main:dashboard:${sessionId}`,
            sessionPersistence: "detached",
            sessionManager: manager,
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            config,
            provider,
            model,
            agentHarnessRuntimeOverride: "openclaw",
            modelSelectionLocked: true,
            codeModeOverride: false,
            thinkLevel: "off",
            toolsAllow: ["cache_probe"],
            runId,
            timeoutMs: 90_000,
            abortSignal: signal,
            prompt: "Which ledger is in the archive?",
          });
          expect(result.meta.error).toBeUndefined();
          expect(result.payloads).toContainEqual(expect.objectContaining({ text: "Recovered." }));
          expect(
            requests.map((body) => JSON.stringify(body).includes(CHECKPOINT_INSTRUCTION_MARKER)),
          ).toEqual([false, true, false]);
          const foreground = snapshotProviderPrefix(api, requests[0]);
          expect(foreground.system).toContain("Replacement policy 1");
          expect(snapshotProviderPrefix(api, requests[1]).system).toBe(foreground.system);
          expect(JSON.stringify(requests[2])).toContain(summary);
          expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(
            1,
          );
          expect(network).not.toHaveBeenCalled();
        } finally {
          admission.close();
          network.mockRestore();
          cleanupSessionResources(sessionId);
          configureAiTransportHost(host);
          clearEmbeddedSessionPromptStates([sessionId]);
          await clearActivePluginRegistry();
        }
      },
    );
  },
);
