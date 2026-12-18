import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { testing as cliBackends } from "../agents/cli-backends.test-support.js";
import { claudeStreamEvent, claudeTextDelta } from "../agents/cli-output.test-helpers.js";
import { createSessionGoal, updateSessionGoalStatus } from "../config/sessions/goals.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import type { CliBackendExecute, CliBackendExecuteV2 } from "../plugins/cli-backend.types.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import * as projections from "./session-row-projection.js";
import type { SessionsListResult } from "./session-utils.types.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";

afterEach(() => {
  cliBackends.resetDepsForTest();
  return resetGatewayTestState();
});

it(
  "publishes measured CLI context to subscribers before the result arrives",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withOpenClawTestState(
      { label: "cli-context", env: createAuthorityGatewayTestEnv() },
      async (state) => {
        const key = "agent:main:cli-context";
        const model = "anthropic/claude-sonnet-4-6";
        const token = "synthetic-cli-context-token";
        let projection: projections.SessionRowProjection | undefined;
        const createProjection = projections.createSessionRowProjection;
        using projectionObserver = vi
          .spyOn(projections, "createSessionRowProjection")
          .mockImplementation(async (params) => {
            const created = await createProjection(params);
            projection = created;
            return created;
          });
        let publishedTokens: number | undefined;
        const storePath = state.path("agent", "openclaw-agent.sqlite");
        const gateway = await startGatewayWithClient({
          onEvent: ({ event, payload }) => {
            const session = asNullableRecord(asNullableRecord(payload)?.session);
            if (
              event === "sessions.changed" &&
              session?.key === key &&
              session.totalTokensFresh === true &&
              typeof session.totalTokens === "number"
            ) {
              publishedTokens = session.totalTokens;
            }
          },
          token,
          scopes: ["operator.admin"],
          configPath: state.configPath,
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token } },
            diagnostics: { enabled: false },
            session: { store: storePath },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model,
                models: { [model]: { agentRuntime: { id: "claude-cli" } } },
              },
            },
            plugins: { enabled: false },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        try {
          await gateway.server.startupSettled;
          const sessionProjection = projection;
          if (!sessionProjection) {
            throw new Error("Gateway session projection was not created");
          }
          const query = { agentId: "main", key };
          const row = async () =>
            (
              await gateway.client.request<SessionsListResult>("sessions.list", {
                includeUnknown: true,
              })
            ).sessions.find((entry) => entry.key === key);
          await gateway.client.request("sessions.subscribe", {});
          const goal = await createSessionGoal({
            storePath,
            sessionKey: key,
            objective: "Check CLI Goal budget",
            tokenBudget: 70_000,
            fallbackEntry: { sessionId: randomUUID(), updatedAt: Date.now() },
          });
          let turnOffset = 0;
          const nativeCall = (id: string, input_tokens: number, output_tokens: number) => ({
            type: "assistant",
            message: {
              id,
              role: "assistant",
              content: [{ type: "text", text: id }],
              usage: { input_tokens, output_tokens },
            },
          });
          const nativeResult = {
            type: "result",
            subtype: "success",
            result: "Delivered",
            openclaw_source_reply: true,
          };
          const terminal = (usage: Record<string, number>, interim = false) => ({
            type: "result",
            subtype: "success",
            result: "Done",
            usage,
            openclaw_interim_result: interim,
          });
          const extraReports = {
            "cache-only zero": [
              nativeCall("known", 4, 2),
              terminal({ cache_read_input_tokens: 0 }),
            ],
            "provisional native call": [
              claudeStreamEvent({
                type: "message_start",
                message: { id: "started", usage: { input_tokens: 9 } },
              }),
              nativeResult,
            ],
            "zero then positive": [
              terminal({ total_tokens: 0 }, true),
              terminal({ input_tokens: 5, output_tokens: 2 }),
            ],
            "final native calls": [
              nativeCall("empty", 0, 0),
              nativeCall("known", 4, 2),
              nativeResult,
            ],
          };
          let usageMode:
            | "complete"
            | "partial"
            | "partial-then-reported"
            | "missing"
            | "zero"
            | keyof typeof extraReports = "complete";
          const execute: CliBackendExecuteV2 = async function* () {
            if (Object.hasOwn(extraReports, usageMode)) {
              yield* extraReports[usageMode as keyof typeof extraReports];
              return;
            }
            if (usageMode === "zero") {
              yield {
                type: "result",
                subtype: "success",
                result: "Zero measured usage",
                usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
              };
              return;
            }
            if (usageMode === "missing") {
              yield { type: "result", subtype: "success", result: "Done without a usage report" };
              return;
            }
            if (turnOffset === 0) {
              expect((await row())?.totalTokens).toBeUndefined();
            }
            for (const [index, cacheRead] of [19_288, 28_503].entries()) {
              const id = "parent-" + index;
              const usage = {
                input_tokens: 10,
                cache_read_input_tokens: cacheRead + turnOffset,
                output_tokens: 4,
              };
              const observeMetadata = turnOffset === 0 && index === 0;
              const before = observeMetadata ? sessionProjection.sharingTarget(query) : undefined;
              const metadata = observeMetadata
                ? createDeferredCore<ReturnType<typeof sessionProjection.sharingTargetState>>()
                : undefined;
              using observation = new DisposableStack();
              if (metadata) {
                expect(before).toBeTruthy();
                observation.defer(
                  onSessionLifecycleEvent((event) => {
                    if (
                      event.agentId === query.agentId &&
                      event.sessionKey === key &&
                      event.reason === "metadata"
                    ) {
                      metadata.resolve(sessionProjection.sharingTargetState(query));
                    }
                  }),
                );
              }
              yield claudeStreamEvent({ type: "message_start", message: { id, usage } });
              yield claudeTextDelta("Progress " + index);
              if (metadata) {
                expect(await withinTest(metadata.promise, signal)).toMatchObject({
                  status: "ready",
                  target: {
                    canonicalKey: key,
                    storePath: before?.storePath,
                    generation: before?.generation,
                    entry: { sessionId: before?.entry.sessionId },
                  },
                });
              }
              await expect
                .poll(() => publishedTokens, { timeout: 3_000 })
                .toBe(14 + cacheRead + turnOffset);
              yield {
                type: "assistant",
                message: {
                  id,
                  role: "assistant",
                  content: [{ type: "text", text: "Progress " + index }],
                  usage,
                },
              };
            }
            yield claudeStreamEvent({ type: "message_delta", usage: { output_tokens: 21 } });
            yield {
              type: "assistant",
              parent_tool_use_id: "child",
              message: {
                id: "child-message",
                content: [],
                usage: { input_tokens: 1000, output_tokens: 5 },
              },
            };
            yield { type: "system", subtype: "task_progress", usage: { total_tokens: 2000 } };
            yield {
              type: "result",
              subtype: "success",
              result: "Done",
              ...(usageMode === "complete"
                ? { usage: { input_tokens: 20, cache_read_input_tokens: 47_791, output_tokens: 8 } }
                : {}),
            };
            if (usageMode === "partial-then-reported") {
              const usage = { input_tokens: 1, output_tokens: 1 };
              yield {
                type: "assistant",
                message: {
                  id: "later-query",
                  role: "assistant",
                  content: [{ type: "text", text: "Later known call" }],
                  usage,
                },
              };
              yield { type: "result", subtype: "success", result: "Later known result", usage };
            }
          };
          cliBackends.setDepsForTest({
            resolvePluginSetupCliBackend: () => undefined,
            resolveRuntimeCliBackends: () => [
              {
                id: "claude-cli",
                modelProvider: "anthropic",
                pluginId: "anthropic",
                config: {
                  command: process.execPath,
                  output: "jsonl",
                  jsonlDialect: "claude-stream-json",
                },
                prepareExecution: () => ({ executeV2: execute, toolAvailabilityEnforced: true }),
                toolAvailabilityEnforcement: "prepare-execution",
              },
            ],
          });
          for (turnOffset of [0, 100]) {
            const result = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Show progress then finish.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60000 },
            );
            expect(result.status).toBe("ok");
            expect(await row()).toMatchObject({
              key,
              totalTokens: 28_534 + turnOffset,
              totalTokensFresh: true,
              goal: {
                id: goal.id,
                tokensUsed: turnOffset === 0 ? 47_819 : 95_638,
                status: turnOffset === 0 ? "active" : "budget_limited",
              },
            });
          }
          for (const [index, mode] of (
            [
              "partial",
              "partial-then-reported",
              "missing",
              "cache-only zero",
              "provisional native call",
            ] as const
          ).entries()) {
            await updateSessionGoalStatus({ storePath, sessionKey: key, status: "active" });
            usageMode = mode;
            const unmetered = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Finish without a complete usage report.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60000 },
            );
            expect(unmetered.status).toBe("ok");
            const observed = await row();
            expect(observed?.goal, mode).toMatchObject({
              id: goal.id,
              status: "usage_limited",
              tokensUsed: 0,
            });
            expect(loadSessionEntry({ storePath, sessionKey: key })?.goal?.budgetWindow).toBe(
              index + 1,
            );
            expect(observed?.goal).not.toHaveProperty("budgetWindow");
            if (mode === "partial") {
              expect(observed).toMatchObject({ totalTokens: 28_634, totalTokensFresh: true });
            }
          }
          await updateSessionGoalStatus({ storePath, sessionKey: key, status: "active" });
          usageMode = "zero";
          const zero = await gateway.client.request<{ status: string }>(
            "agent",
            {
              sessionKey: key,
              message: "Return a measured zero.",
              deliver: false,
              idempotencyKey: randomUUID(),
            },
            { expectFinal: true, timeoutMs: 60000 },
          );
          expect(zero.status).toBe("ok");
          expect((await row())?.goal).toMatchObject({
            id: goal.id,
            status: "active",
            tokensUsed: 0,
          });
          expect(loadSessionEntry({ storePath, sessionKey: key })?.goal?.budgetWindow).toBe(6);
          expect((await row())?.goal).not.toHaveProperty("budgetWindow");
          for (const [mode, cumulative] of [
            ["zero then positive", 7],
            ["final native calls", 13],
          ] as const) {
            usageMode = mode;
            const result = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Report measured usage.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60000 },
            );
            expect(result.status).toBe("ok");
            expect((await row())?.goal, mode).toMatchObject({
              id: goal.id,
              status: "active",
              tokensUsed: cumulative,
            });
            expect(loadSessionEntry({ storePath, sessionKey: key })?.goal?.budgetWindow).toBe(6);
            expect((await row())?.goal).not.toHaveProperty("budgetWindow");
          }
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "CLI context test complete" });
        }
      },
    );
  },
);

it(
  "settles Gemini CLI reports through the real Gateway without leaking budget windows",
  { timeout: 120_000 },
  async () => {
    await withOpenClawTestState(
      { label: "gemini-goal", env: createAuthorityGatewayTestEnv() },
      async (state) => {
        const key = "agent:main:gemini-goal";
        const model = "google/gemini-2.5-pro";
        const token = "synthetic-gemini-goal-token";
        const storePath = state.path("agent", "openclaw-agent.sqlite");
        let stats: Record<string, number> = { total_tokens: 0 };
        let perCall: Record<string, number> | undefined;
        const execute: CliBackendExecute = async function* () {
          yield {
            type: "message",
            role: "assistant",
            content: "Gemini done.",
            ...(perCall ? { usage: perCall } : {}),
          };
          yield { type: "result", status: "success", stats };
        };
        cliBackends.setDepsForTest({
          resolvePluginSetupCliBackend: () => undefined,
          resolveRuntimeCliBackends: () => [
            {
              id: "google-gemini-cli",
              modelProvider: "google",
              pluginId: "google",
              config: {
                command: process.execPath,
                output: "jsonl",
                jsonlDialect: "gemini-stream-json",
              },
              prepareExecution: () => ({ execute, toolAvailabilityEnforced: true }),
              toolAvailabilityEnforcement: "prepare-execution",
            },
          ],
        });
        const gateway = await startGatewayWithClient({
          token,
          scopes: ["operator.admin"],
          configPath: state.configPath,
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token } },
            diagnostics: { enabled: false },
            session: { store: storePath },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model,
                models: { [model]: { agentRuntime: { id: "google-gemini-cli" } } },
              },
            },
            plugins: { enabled: false },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        try {
          await gateway.server.startupSettled;
          const goal = await createSessionGoal({
            storePath,
            sessionKey: key,
            objective: "Verify Gemini settlement",
            tokenBudget: 50,
            fallbackEntry: { sessionId: randomUUID(), updatedAt: Date.now() },
          });
          const samples: Array<{
            stats: Record<string, number>;
            tokens: number;
            status: string;
            resume: boolean;
          }> = [
            { stats: { total_tokens: 0 }, tokens: 0, status: "active", resume: false },
            {
              stats: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
              tokens: 15,
              status: "active",
              resume: false,
            },
            { stats: { output_tokens: 5 }, tokens: 15, status: "usage_limited", resume: false },
            { stats: {}, tokens: 0, status: "usage_limited", resume: true },
          ];
          for (const sample of samples) {
            if (sample.resume) {
              await updateSessionGoalStatus({ storePath, sessionKey: key, status: "active" });
            }
            stats = sample.stats;
            const result = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Report measured usage.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60_000 },
            );
            expect(result.status).toBe("ok");
            const row = (
              await gateway.client.request<SessionsListResult>("sessions.list", {
                includeUnknown: true,
              })
            ).sessions.find((entry) => entry.key === key);
            expect(row?.goal).toMatchObject({
              id: goal.id,
              tokensUsed: sample.tokens,
              status: sample.status,
            });
            expect(row?.goal).not.toHaveProperty("budgetWindow");
            if (sample.resume) {
              expect(loadSessionEntry({ storePath, sessionKey: key })?.goal?.budgetWindow).toBe(1);
            }
          }
          for (const contextTokens of [42, 0]) {
            await updateSessionGoalStatus({ storePath, sessionKey: key, status: "active" });
            perCall = {
              input_tokens: contextTokens,
              output_tokens: 0,
              ...(contextTokens > 0 ? { total_tokens: contextTokens } : {}),
            };
            stats = { input_tokens: 70, output_tokens: 2, total_tokens: 72 };
            const result = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Preserve context while accounting for the full turn.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60_000 },
            );
            expect(result.status).toBe("ok");
            const row = (
              await gateway.client.request<SessionsListResult>("sessions.list", {
                includeUnknown: true,
              })
            ).sessions.find((entry) => entry.key === key);
            expect(row).toMatchObject({
              totalTokens: contextTokens,
              totalTokensFresh: true,
              goal: { id: goal.id, tokensUsed: 72, status: "budget_limited" },
            });
            expect(row?.goal).not.toHaveProperty("budgetWindow");
          }
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "Gemini Goal test complete" });
        }
      },
    );
  },
);

it.each(["gemini-json", "codex-jsonl", "codex-plugin"] as const)(
  "settles %s through the actual CLI transport and Gateway",
  { timeout: 120_000 },
  async (wire) => {
    await withOpenClawTestState(
      { label: wire, env: createAuthorityGatewayTestEnv() },
      async (state) => {
        const key = "agent:main:vendor-stdout";
        const model = "google/gemini-2.5-pro";
        const token = "synthetic-vendor-stdout-token";
        const storePath = state.path("agent", "openclaw-agent.sqlite");
        const script = state.path("vendor-stdout.cjs");
        const payload = state.path("vendor-stdout.txt");
        await fs.writeFile(
          script,
          'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(require("node:fs").readFileSync(process.argv[2])); });',
        );
        const execute: CliBackendExecute = async function* () {
          for (const line of (await fs.readFile(payload, "utf8")).trim().split("\n")) {
            yield JSON.parse(line);
          }
        };
        cliBackends.setDepsForTest({
          resolvePluginSetupCliBackend: () => undefined,
          resolveRuntimeCliBackends: () => [
            {
              id: "vendor-fixture-cli",
              modelProvider: "google",
              pluginId: "google",
              config: {
                command: process.execPath,
                args: [script, payload],
                input: "stdin",
                sessionMode: "none",
                output: wire === "gemini-json" ? "json" : "jsonl",
              },
              prepareExecution: () => ({
                toolAvailabilityEnforced: true,
                ...(wire === "codex-plugin" ? { execute } : {}),
              }),
              toolAvailabilityEnforcement: "prepare-execution",
            },
          ],
        });
        const gateway = await startGatewayWithClient({
          token,
          scopes: ["operator.admin"],
          configPath: state.configPath,
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token } },
            diagnostics: { enabled: false },
            session: { store: storePath },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model,
                models: { [model]: { agentRuntime: { id: "vendor-fixture-cli" } } },
              },
            },
            plugins: { enabled: false },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        try {
          await gateway.server.startupSettled;
          const goal = await createSessionGoal({
            storePath,
            sessionKey: key,
            objective: "Verify vendor stdout",
            tokenBudget: 50,
            fallbackEntry: { sessionId: randomUUID(), updatedAt: Date.now() },
          });
          for (const [index, measured] of [0, 15, undefined].entries()) {
            const raw =
              wire === "gemini-json"
                ? JSON.stringify({
                    response: "Vendor done.",
                    stats: {
                      models: {
                        gemini: {
                          api: { totalRequests: 1, totalErrors: 0 },
                          tokens: measured === undefined ? {} : { total: measured },
                        },
                      },
                    },
                  })
                : [
                    { type: "thread.started", thread_id: "vendor-thread" },
                    { type: "turn.started" },
                    {
                      type: "item.completed",
                      item: { id: "reply", type: "agent_message", text: "Vendor done." },
                    },
                    {
                      type: "turn.completed",
                      usage:
                        measured === undefined
                          ? undefined
                          : { input_tokens: measured, output_tokens: 0, cached_input_tokens: 0 },
                    },
                    ...(wire === "codex-plugin"
                      ? [
                          {
                            type: "result",
                            result: "Vendor done.",
                            usage:
                              measured === undefined
                                ? undefined
                                : {
                                    input_tokens: measured,
                                    output_tokens: 0,
                                    cached_input_tokens: 0,
                                  },
                          },
                        ]
                      : []),
                  ]
                    .map((frame) => JSON.stringify(frame))
                    .join("\n");
            await fs.writeFile(payload, raw + "\n");
            const response = await gateway.client.request<{ status: string }>(
              "agent",
              {
                sessionKey: key,
                message: "Return the vendor reply.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
              { expectFinal: true, timeoutMs: 60_000 },
            );
            expect(response.status).toBe("ok");
            const row = (
              await gateway.client.request<SessionsListResult>("sessions.list", {
                includeUnknown: true,
              })
            ).sessions.find((entry) => entry.key === key);
            expect(row?.goal).toMatchObject({
              id: goal.id,
              tokensUsed: index === 0 ? 0 : 15,
              status: measured === undefined ? "usage_limited" : "active",
            });
            expect(row?.goal).not.toHaveProperty("budgetWindow");
            expect(row?.totalTokensFresh).not.toBe(true);
          }
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "Vendor stdout proof complete" });
        }
      },
    );
  },
);

it.for([
  "preflight",
  "launch",
  "submitted",
  "started",
  "reasoning",
  "reasoning-tokens",
  "terminal-positive",
  "terminal-zero",
] as const)(
  "settles rejected CLI chat work without metering preflight: %s",
  { timeout: 120_000 },
  async (failure, { signal }) => {
    await withOpenClawTestState(
      { label: "rejected-cli-" + failure, env: createAuthorityGatewayTestEnv() },
      async (state) => {
        const key = "agent:main:rejected-cli";
        const model = "google/gemini-2.5-pro";
        const token = "synthetic-rejected-cli-token";
        const storePath = state.path("agent", "openclaw-agent.sqlite");
        const script = state.path("rejected-cli.cjs");
        const marker = state.path("provider-started");
        let firstTurn = true;
        const reasoning = failure === "reasoning" || failure === "reasoning-tokens";
        const metered = reasoning || failure === "submitted" || failure === "started";
        const measured =
          failure === "terminal-positive" ? 45 : failure === "terminal-zero" ? 0 : undefined;
        const cliEvent =
          measured !== undefined
            ? { type: "result", status: "success", stats: { total_tokens: measured } }
            : { type: "message", role: "assistant", content: "Working." };
        const stdout = failure === "submitted" ? "" : JSON.stringify(cliEvent) + "\n";
        await fs.writeFile(
          script,
          `require("node:fs").writeFileSync(process.argv[2], "started"); process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(stdout)}, () => process.exit(17)));`,
        );
        cliBackends.setDepsForTest({
          resolvePluginSetupCliBackend: () => undefined,
          resolveRuntimeCliBackends: () => [
            {
              id: "rejected-fixture-cli",
              modelProvider: "google",
              pluginId: "google",
              config: {
                command: process.execPath,
                args: [script, marker],
                input: "stdin",
                sessionMode: "none",
                output: "jsonl",
                jsonlDialect: reasoning ? "claude-stream-json" : "gemini-stream-json",
              },
              prepareExecution: () => {
                if (firstTurn && failure === "preflight") {
                  throw new Error("Synthetic preflight refusal");
                }
                return {
                  toolAvailabilityEnforced: true,
                  ...(failure === "launch" || reasoning
                    ? {
                        async *execute() {
                          if (firstTurn) {
                            if (reasoning) {
                              yield {
                                type: "stream_event",
                                event: {
                                  type: "content_block_start",
                                  index: 0,
                                  content_block: { type: "thinking", thinking: "" },
                                },
                              };
                              yield {
                                type: "stream_event",
                                event: {
                                  type: "content_block_delta",
                                  index: 0,
                                  delta: {
                                    type: "thinking_delta",
                                    thinking: failure === "reasoning" ? "Checking." : "",
                                    ...(failure === "reasoning-tokens"
                                      ? { estimated_tokens: 5 }
                                      : {}),
                                  },
                                },
                              };
                            }
                            throw new Error("Synthetic plugin failure");
                          }
                          if (reasoning) {
                            yield {
                              type: "result",
                              subtype: "success",
                              result: "Done.",
                              usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
                            };
                          } else {
                            yield { type: "message", role: "assistant", content: "Done." };
                            yield { type: "result", status: "success", stats: { total_tokens: 0 } };
                          }
                        },
                      }
                    : {}),
                };
              },
              toolAvailabilityEnforcement: "prepare-execution",
            },
          ],
        });
        const terminals = new Map<string, ReturnType<typeof createDeferredCore<void>>>();
        const gateway = await startGatewayWithClient({
          token,
          scopes: ["operator.admin"],
          configPath: state.configPath,
          onEvent({ event, payload }) {
            const chat = asNullableRecord(payload);
            if (event === "chat" && ["final", "error", "aborted"].includes(String(chat?.state))) {
              terminals.get(String(chat?.runId))?.resolve();
            }
          },
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token } },
            diagnostics: { enabled: false },
            session: { store: storePath },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model,
                models: { [model]: { agentRuntime: { id: "rejected-fixture-cli" } } },
              },
            },
            plugins: { enabled: false },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        try {
          await gateway.server.startupSettled;
          const goal = await createSessionGoal({
            storePath,
            sessionKey: key,
            objective: "Track rejected work",
            tokenBudget: measured === undefined ? 100 : 40,
            fallbackEntry: { sessionId: randomUUID(), updatedAt: Date.now() },
          });
          const expectedGoal = {
            id: goal.id,
            status: metered ? "usage_limited" : measured === 45 ? "budget_limited" : "active",
            tokensUsed: measured ?? 0,
          };
          const chat = async () => {
            const runId = randomUUID();
            const terminal = createDeferredCore();
            terminals.set(runId, terminal);
            const accepted = await gateway.client.request<{ status: string; runId: string }>(
              "chat.send",
              {
                sessionKey: key,
                message: "Run the scoped check.",
                deliver: false,
                idempotencyKey: runId,
              },
              { signal },
            );
            expect(accepted).toMatchObject({ status: "started", runId });
            await withinTest(terminal.promise, signal);
            const drain = await waitForGatewayActiveWork(30_000);
            expect(drain.drained, JSON.stringify(drain)).toBe(true);
          };
          await chat();
          expect(
            await fs.access(marker).then(
              () => true,
              () => false,
            ),
          ).toBe(measured !== undefined || failure === "started" || failure === "submitted");
          expect(loadSessionEntry({ storePath, sessionKey: key })?.goal).toMatchObject(
            expectedGoal,
          );
          firstTurn = false;
          await fs.writeFile(
            script,
            'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(JSON.stringify({type:"message",role:"assistant",content:"Done."})+"\\n"+JSON.stringify({type:"result",status:"success",stats:{total_tokens:0}})+"\\n"); });',
          );
          await chat();
          expect(loadSessionEntry({ storePath, sessionKey: key })?.goal).toMatchObject(
            expectedGoal,
          );
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "Rejected CLI proof complete" });
        }
      },
    );
  },
);
