// Boundary proof: real silent dispatch, service persistence, Gateway handlers, and CLI rendering.
// The agent-output input and RPC transport are test boundaries; no provider or channel send is claimed.
import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRich, theme } from "../../../packages/terminal-core/src/theme.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveCronDeliveryPlan } from "../../cron/delivery-plan.js";
import { dispatchCronDelivery } from "../../cron/isolated-agent/delivery-dispatch.js";
import { readCronRunHistoryPageForTests } from "../../cron/run-history.test-support.js";
import { CronService, type CronEvent } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import type { CronServiceDeps } from "../../cron/service/state.js";
import { loadCronStore } from "../../cron/store.js";
import { cronStoreKey } from "../../cron/store/key.js";
import type { CronJob } from "../../cron/types.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { cronHandlers } from "../../gateway/server-methods/cron.js";
import { initializeSessionReadContext } from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import type { RespondFn } from "../../gateway/server-methods/types.js";
import {
  captureGatewayRootWorkReleaseObserver,
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
} from "../../process/gateway-work-admission.js";
import { ExitError } from "../../runtime.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";

const mocks = await vi.hoisted(async () => ({
  runtime: vi.mocked(
    (await import("../../test-utils/plugin-runtime-env.js")).createNonExitingRuntimeEnv(),
  ),
  callGatewayFromCli: vi.fn(),
}));

vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli: mocks.callGatewayFromCli };
});
vi.mock("../../runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime.js")>("../../runtime.js");
  return { ...actual, defaultRuntime: mocks.runtime };
});

const { registerCronCli } = await import("../cron-cli.js");

async function runCli(args: string[]) {
  for (const mock of Object.values(mocks.runtime)) {
    mock.mockClear();
  }
  const program = new Command();
  program.exitOverride();
  registerCronCli(program);
  let exitCode = 0;
  try {
    await program.parseAsync(["cron", ...args], { from: "user" });
  } catch (error) {
    if (!(error instanceof ExitError)) {
      throw error;
    }
    exitCode = error.code;
  }
  expect(mocks.runtime.error).not.toHaveBeenCalled();
  return {
    text: mocks.runtime.log.mock.calls.map(([line]) => String(line)).join("\n"),
    json: mocks.runtime.writeJson.mock.calls.at(-1)?.[0],
    exitCode,
  };
}

async function installGatewayTransport(cron: CronService, storePath: string) {
  const cfg = {};
  const context = createDirectChatContext({
    cron,
    cronStorePath: storePath,
    getRuntimeConfig: () => cfg,
  });
  await initializeSessionReadContext(context);
  const invoke = async (method: string, params: Record<string, unknown> = {}) => {
    const handler = expectDefined(cronHandlers[method], `missing Gateway method ${method}`);
    let response: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
    const respond: RespondFn = (ok, payload, error) => {
      response = { ok, payload, error };
    };
    await handler({
      req: {} as never,
      client: null,
      params,
      respond,
      context,
    } as never);
    const result = expectDefined(response, `${method} returned no response`);
    expect(result.ok, result.error?.message).toBe(true);
    // JSON wire encoding drops undefined fields; structuredClone would preserve them.
    // oxlint-disable-next-line unicorn/prefer-structured-clone
    return JSON.parse(JSON.stringify(result.payload)) as unknown;
  };
  mocks.callGatewayFromCli.mockImplementation(
    async (method: string, _options: unknown, params?: Record<string, unknown>) =>
      invoke(method, params),
  );
  return invoke;
}

afterEach(() => {
  mocks.callGatewayFromCli.mockReset();
  vi.restoreAllMocks();
});

describe("cron CLI delivery suppression readback", () => {
  it("distinguishes intentional silence from failures across repeated runs of one stored job", async ({
    signal,
  }) => {
    await withOpenClawTestState(
      { layout: "home", prefix: "openclaw-cron-cli-suppression-" },
      async (state) => {
        await state.writeConfig({});
        await captureRuntimeConfigAsyncReader()();
        const storePath = state.statePath("cron", "jobs.json");
        const events: CronEvent[] = [];
        let runReleased: Promise<"settled" | "reset"> | undefined;
        let phase:
          | "silent"
          | "delivery-error"
          | "required-delivery-error"
          | "execution-error"
          | "not-requested" = "silent";
        const runIsolatedAgentJob: CronServiceDeps["runIsolatedAgentJob"] = async ({
          job,
          abortSignal,
          deliveryAttemptFence,
        }) => {
          const released = createDeferred<"settled" | "reset">();
          expectDefined(
            captureGatewayRootWorkReleaseObserver(),
            "cron execution must own root work admission",
          )(released.resolve);
          runReleased = released.promise;
          if (phase === "execution-error") {
            throw new Error("fixture agent execution failed");
          }
          const prepared = prepareAgentRunTerminalReply({
            rawText: phase === "silent" ? "NO_REPLY" : "Actionable update",
          });
          const text = prepared.text;
          const sessionId = randomUUID();
          const sessionKey = `agent:main:cron:${job.id}:run:${sessionId}`;
          const now = Date.now();
          const lifecycleRevision = randomUUID();
          await replaceSessionEntry(
            { agentId: "main", sessionKey },
            { sessionId, lifecycleRevision, updatedAt: now },
          );
          const dispatch = await dispatchCronDelivery({
            deliveryAttemptFence,
            cfgWithAgentDefaults: {},
            deps: {},
            job,
            agentId: "main",
            agentSessionKey: sessionKey,
            runSessionKey: sessionKey,
            sessionId,
            lifecycleRevision,
            sessionUpdatedAt: now,
            runStartedAt: now,
            timeoutMs: 5_000,
            resolvedDelivery:
              phase === "delivery-error" || phase === "required-delivery-error"
                ? {
                    ok: false,
                    mode: "explicit",
                    error: new Error("fixture delivery route unavailable"),
                  }
                : {
                    ok: true,
                    mode: "explicit",
                    channel: "telegram",
                    to: "123",
                    sessionRoute: {
                      sessionKey: "agent:main:telegram:direct:123",
                      baseSessionKey: "agent:main:telegram:direct:123",
                      peer: { kind: "direct", id: "123" },
                      chatType: "direct",
                      from: "telegram:123",
                      to: "123",
                    },
                  },
            deliveryPlan: resolveCronDeliveryPlan(job),
            deliveryRequested: phase !== "not-requested",
            undeliveredRunStatus: "ok",
            skipDelivery: prepared.terminalReply.disposition === "silent" ? "silent" : undefined,
            spawnOnlyHandoff: false,
            sourceDeliveryOutcome: {
              visibleDeliveries: [],
              verifiedMessageToolDelivery: false,
              satisfiesSourceDelivery: false,
              unverifiedMessageToolDelivery: false,
            },
            deliveryBestEffort: job.delivery?.bestEffort === true,
            deliveryPayloads: text ? [{ text }] : [],
            synthesizedText: text,
            summary: text,
            outputText: text,
            abortSignal,
            isAborted: () => abortSignal?.aborted === true,
            abortReason: () => "fixture aborted",
          });
          const failure = dispatch.disposition?.kind === "error" ? dispatch.disposition : undefined;
          return {
            status: failure ? "error" : "ok",
            error: failure?.error,
            errorKind: failure?.errorKind,
            sessionId,
            sessionKey,
            delivered: dispatch.delivered,
            deliveryAttempted: dispatch.deliveryAttempted,
            deliveryError: dispatch.deliveryError,
            deliverySuppressionReason: dispatch.deliverySuppressionReason,
            deliveryState: dispatch.deliveryState,
          };
        };
        const cron = new CronService({
          scheduler: createTestGatewayScheduler(),
          nowMs: () => Date.now(),
          storePath,
          defaultAgentId: "main",
          cronEnabled: true,
          log: createNoopLogger(),
          enqueueSystemEvent: vi.fn(),
          runIsolatedAgentJob,
          onEvent: (event) => {
            if (event.action === "finished") {
              events.push(event);
            }
          },
        });
        const invoke = await installGatewayTransport(cron, storePath);
        try {
          await cron.start();
          const job = await cron.add({
            name: "idle-check",
            enabled: true,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "next-heartbeat",
            payload: { kind: "agentTurn", message: "Check for work; reply NO_REPLY when idle." },
            delivery: { mode: "announce", channel: "telegram", to: "123" },
          });
          for (const nextPhase of [
            "silent",
            "delivery-error",
            "required-delivery-error",
            "execution-error",
            "silent",
            "not-requested",
          ] as const) {
            phase = nextPhase;
            await cron.update(job.id, {
              delivery:
                phase === "not-requested"
                  ? { mode: "none" }
                  : {
                      mode: "announce",
                      channel: "telegram",
                      to: "123",
                      bestEffort: phase === "delivery-error",
                    },
            });
            runReleased = undefined;
            const run = await runCli([
              "run",
              job.id,
              "--wait",
              "--wait-timeout",
              "10s",
              "--poll-interval",
              "10ms",
            ]);
            const failed = phase === "execution-error" || phase === "required-delivery-error";
            const expectedStatus = failed ? "error" : "ok";
            const completionStatus = failed ? "failed" : "succeeded";
            const deliveryStatus =
              phase === "execution-error"
                ? "unknown"
                : phase === "not-requested"
                  ? "not-requested"
                  : "not-delivered";
            const delivered = phase === "execution-error" ? undefined : false;
            const result = asOptionalRecord(run.json);
            const resultRun = asOptionalRecord(result?.run);
            expect(
              run.exitCode,
              JSON.stringify({
                phase,
                status: result?.status,
                completionStatus: result?.completionStatus,
                error: resultRun?.error,
                errorKind: resultRun?.errorKind,
                deliveryStatus: resultRun?.deliveryStatus,
                deliveryError: resultRun?.deliveryError,
              }),
            ).toBe(failed ? 1 : 0);
            // CLI completion can observe history before the queued run releases its root.
            expect(
              await withinTest(
                expectDefined<Promise<"settled" | "reset">>(runReleased, "cron run did not start"),
                signal,
              ),
            ).toBe("settled");
            expect(
              getActiveGatewayRootWorkCount(),
              `${phase}: ${getActiveGatewayRootWorkHolders().join(", ")}`,
            ).toBe(0);

            const reason = phase === "silent" ? "silent" : undefined;
            const persisted = expectDefined(
              (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
              "expected persisted cron job",
            );
            expect(persisted.state.deliverySuppressionReason).toBe(reason);
            expect(persisted.state).toMatchObject({
              lastRunStatus: expectedStatus,
              lastDeliveryStatus: deliveryStatus,
            });
            expect(persisted.state.lastDelivered).toBe(delivered);
            const history = readCronRunHistoryPageForTests({
              storeKey: cronStoreKey(storePath),
              jobId: job.id,
            });
            expect(history.entries[0]?.deliverySuppressionReason).toBe(reason);
            const outcome = { status: expectedStatus, completionStatus, deliveryStatus };
            expect(history.entries[0]).toMatchObject(outcome);
            expect(history.entries[0]?.delivered).toBe(delivered);
            expect(run.json).toMatchObject({
              completed: true,
              status: expectedStatus,
              completionStatus,
              run: outcome,
            });
            if (phase === "silent" || phase === "not-requested") {
              expect(persisted.state.lastError).toBeUndefined();
              expect(persisted.state.lastDeliveryError).toBeUndefined();
              expect(history.entries[0]?.deliveryError).toBeUndefined();
            } else if (phase === "execution-error") {
              // The run failed before reporting any delivery: its error is the run's, not delivery's.
              expect(persisted.state.lastError).toContain("fixture agent execution failed");
              expect(persisted.state.lastDeliveryError).toBeUndefined();
              expect(history.entries[0]?.error).toContain("fixture agent execution failed");
              expect(history.entries[0]?.deliveryError).toBeUndefined();
            } else {
              expect(persisted.state.lastDeliveryError).toContain(
                "fixture delivery route unavailable",
              );
            }
            expect(events.at(-1)?.deliverySuppressionReason).toBe(reason);
            expect(
              (run.json as { run: { deliverySuppressionReason?: string } }).run
                .deliverySuppressionReason,
            ).toBe(reason);
            const get = (await runCli(["get", job.id])).json as CronJob & {
              deliverySuppressionReason?: string;
            };
            expect(get.deliverySuppressionReason).toBe(reason);
            expect(get.state.deliverySuppressionReason).toBe(reason);
            const compact = (await invoke("cron.list", { compact: true })) as {
              jobs: Array<{ deliverySuppressionReason?: string }>;
            };
            expect(compact.jobs[0]?.deliverySuppressionReason).toBe(reason);
            const listJson = (await runCli(["list", "--json"])).json as { jobs: CronJob[] };
            expect(listJson.jobs[0]?.state.deliverySuppressionReason).toBe(reason);
            const list = await runCli(["list"]);
            const show = await runCli(["show", job.id]);
            if (isRich()) {
              const color = failed
                ? theme.error
                : phase === "delivery-error"
                  ? theme.warn
                  : theme.success;
              const probe = color("probe");
              const expectedAnsi = probe.slice(0, probe.indexOf("probe"));
              expect(expectedAnsi).not.toBe("");
              expect.soft(list.text).toContain(`${expectedAnsi}${expectedStatus}`);
            }
            if (phase === "silent") {
              expect.soft(list.text).toMatch(/silent|suppressed/i);
              expect.soft(show.text).toMatch(/silent|suppressed/i);
              expect.soft(list.text).not.toContain("ok (not delivered)");
              expect.soft(show.text).not.toContain("ok (not delivered)");
            } else if (phase === "delivery-error") {
              expect(list.text).toContain("ok (not delivered)");
              expect(show.text).toContain(
                "last delivery error: fixture delivery route unavailable",
              );
            } else if (failed) {
              expect(show.text).toContain("status: error");
              expect(show.text).not.toContain("ok (not delivered)");
            } else {
              expect(show.text).toContain("status: ok");
              expect(show.text).not.toContain("ok (not delivered)");
            }
          }
          expect(events).toHaveLength(6);
          expect(
            readCronRunHistoryPageForTests({ storeKey: cronStoreKey(storePath), jobId: job.id })
              .total,
          ).toBe(6);
        } finally {
          cron.stop();
        }
      },
    );
  }, 30_000);
});
