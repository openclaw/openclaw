import { setTimeout as delay } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gateAgentToolExecution } from "../../agents/agent-tool-availability.js";
import * as agentTools from "../../agents/agent-tools.async.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import {
  listSessionChildEntriesReadOnly,
  loadSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  requestActiveCronJobCancellation,
  requestActiveCronJobCancellationsFor,
} from "../../cron/active-jobs.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-fixtures.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import type { PluginCommandScheduledTurns } from "../../plugins/runtime/types-scheduled-turns.js";
import type { PluginCommandContext } from "../../plugins/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { holdScheduledChildCapacity } from "./commands-plugin.scheduled-capacity.test-support.js";
import {
  commandInvocation,
  createContinuation,
  declaredCommand,
  pluginId,
  scheduleRequest,
  withCommandPlugin,
} from "./commands-plugin.scheduled-turns.test-support.js";

const guards = vi.hoisted(() => ({ embeddedRuns: 0, stubModelChoice: false }));
vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: async () => {
    guards.embeddedRuns += 1;
    throw new Error("scheduled command test must not run the embedded model runner");
  },
}));
vi.mock("../../agents/model-runtime-choice.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-runtime-choice.js")>();
  return {
    ...actual,
    prepareModelChoice: async (params: Parameters<typeof actual.prepareModelChoice>[0]) =>
      guards.stubModelChoice
        ? { kind: "automatic" as const, ref: { provider: "openai", model: "gpt-4.1" } }
        : await actual.prepareModelChoice(params),
  };
});

afterEach(() => {
  expect(guards.embeddedRuns, "no embedded model run").toBe(0);
  guards.embeddedRuns = 0;
  guards.stubModelChoice = false;
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});
describe("requester-admitted scheduled commands", () => {
  it.each([
    ["missing scheduled contract", { scheduledContract: false }],
    ["missing manifest capability", { manifestCapabilities: ["subagents"] }],
    ["public scheduling command", { commands: [{ ...declaredCommand, requireAuth: false }] }],
    ["implicit command auth", { commands: [{ ...declaredCommand, requireAuth: undefined }] }],
    [
      "missing native subagents",
      { commands: [{ ...declaredCommand, runtimeCapabilities: ["scheduledTurns"] }] },
    ],
  ] satisfies Array<[string, NonNullable<Parameters<typeof withCommandPlugin>[1]>]>)(
    "refuses %s at the real loader boundary",
    async (_label, options) => {
      await withCommandPlugin(async (fixture) => {
        expect(
          fixture.registry.commands.filter((item) => item.command.name === "review-panel"),
        ).toEqual([]);
        expect(
          fixture.registry.diagnostics.some(
            (item) => item.pluginId === pluginId && item.level === "error",
          ),
        ).toBe(true);
        await commandInvocation(fixture).run();
        expect(fixture.handler).not.toHaveBeenCalled();
        expect(await fixture.readJobs()).toEqual([]);
      }, options);
    },
  );
  it("creates one native job with the exact private parent and joins identical calls", async () => {
    await withCommandPlugin(async (fixture) => {
      let retained: PluginCommandScheduledTurns | undefined;
      let accepted: { jobId: string } | undefined;
      let schedulingError: unknown;
      fixture.handler.mockImplementation(async (ctx) => {
        const native = expectDefined(ctx.runtimeContext?.subagents, "native helpers");
        expect(Object.keys(native).toSorted()).toEqual(["collect", "list", "spawn"]);
        await expect(expectDefined(native.list, "native child list")()).resolves.toEqual([]);
        const schedules = expectDefined(
          ctx.runtimeContext?.scheduledTurns,
          "live schedule capability",
        );
        retained = schedules;
        const definition = scheduleRequest();
        const [first, duplicate] = await Promise.all([
          schedules.schedule(definition),
          schedules.schedule(definition),
        ]).catch((error: unknown) => {
          schedulingError = error;
          throw error;
        });
        expect(duplicate).toEqual(first);
        accepted = first;
        await expect(schedules.schedule({ ...definition, maxRuns: 3 })).rejects.toThrow(
          /different input/,
        );
        return { text: "scheduled" };
      });
      const dispatched = await commandInvocation(fixture).run();
      expect(schedulingError).toBeUndefined();
      expect(dispatched?.reply?.text).toBe("scheduled");
      const jobs = await fixture.readJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        id: accepted?.jobId,
        delivery: { mode: "none" },
        state: { pluginCommandRuns: 0 },
        pluginCommand: {
          pluginId,
          command: "review-panel",
          maxRuns: 2,
          parent: { sessionId: "command-parent", lifecycleRevision: "revision-1" },
        },
      });
      await expect(
        expectDefined(retained, "retained capability").schedule(scheduleRequest()),
      ).rejects.toThrow(/closed|active|ended|abort/i);
      expect(await fixture.readJobs()).toHaveLength(1);
    });
  });
  it("persists the validated snapshot when the caller mutates a pending request", async () => {
    await withCommandPlugin(async (fixture) => {
      const original = { ...scheduleRequest(), args: "original arguments" };
      fixture.handler.mockImplementation(async (ctx) => {
        const native = expectDefined(ctx.runtimeContext?.scheduledTurns, "schedule capability");
        const input = { ...original, schedule: { ...original.schedule } };
        const pending = native.schedule(input);
        input.requestId = "mutated-id";
        input.command = "ordinary";
        input.args = "mutated arguments";
        input.deadlineAtMs = original.deadlineAtMs + 30 * 86_400_000;
        input.maxRuns = 99;
        input.schedule.everyMs = 1_000;
        const accepted = await pending;
        expect(accepted).toMatchObject({
          deadlineAtMs: original.deadlineAtMs,
          maxRuns: original.maxRuns,
        });
        expect(await native.schedule(original)).toEqual(accepted);
        return { text: "snapshot retained" };
      });
      expect((await commandInvocation(fixture).run())?.reply?.text).toBe("snapshot retained");
      const jobs = await fixture.readJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        schedule: original.schedule,
        pluginCommand: {
          command: original.command,
          args: original.args,
          deadlineAtMs: original.deadlineAtMs,
          maxRuns: original.maxRuns,
        },
      });
    });
  });
  it("stores only the tools the requester may call as the schedule's ceiling", async () => {
    const original = agentTools.createOpenClawCodingToolsInternalAsync;
    const required = new Set(["automations", "sessions_spawn", "agents_wait"]);
    let refused: string | undefined;
    using _ = vi
      .spyOn(agentTools, "createOpenClawCodingToolsInternalAsync")
      .mockImplementation(async (...args) => {
        const surface = await original(...args);
        refused ??= surface.find((tool) => !required.has(tool.name))?.name;
        return surface.map((tool) =>
          tool.name === refused ? gateAgentToolExecution(tool, "refused on this turn") : tool,
        );
      });
    await withCommandPlugin(async (fixture) => {
      fixture.handler.mockImplementation(async (ctx) => {
        await expectDefined(ctx.runtimeContext?.scheduledTurns, "schedule capability").schedule(
          scheduleRequest(),
        );
        return { text: "scheduled" };
      });
      expect((await commandInvocation(fixture).run())?.reply?.text).toBe("scheduled");
      const [job] = await fixture.readJobs();
      const payload = expectDefined(job, "scheduled job").payload;
      const toolsAllow = payload.kind === "agentTurn" ? payload.toolsAllow : undefined;
      expect(toolsAllow).toContain("automations");
      expect(toolsAllow).not.toContain(expectDefined(refused, "a refused listed tool"));
    });
  });
  it.each([
    ["grants automations only after admission", true],
    ["still excludes automations after admission", false],
  ])("refreshes the tool list when admission %s", async (_label, admitted) => {
    const original = agentTools.createOpenClawCodingToolsInternalAsync;
    let builds = 0;
    using _ = vi
      .spyOn(agentTools, "createOpenClawCodingToolsInternalAsync")
      .mockImplementation(async (...args) => {
        builds += 1;
        const surface = await original(...args);
        return builds === 1 || !admitted
          ? surface.filter((tool) => tool.name !== "automations")
          : surface;
      });
    await withCommandPlugin(async (fixture) => {
      fixture.handler.mockImplementation(async (ctx) => {
        const schedules = ctx.runtimeContext?.scheduledTurns;
        if (!admitted) {
          return { text: String(schedules !== undefined) };
        }
        await expectDefined(schedules, "schedule capability").schedule(scheduleRequest());
        return { text: "scheduled" };
      });
      expect((await commandInvocation(fixture).run())?.reply?.text).toBe(
        admitted ? "scheduled" : "false",
      );
      expect(await fixture.readJobs()).toHaveLength(admitted ? 1 : 0);
      expect(builds).toBeGreaterThan(1);
    });
  });
  it("does not expose schedules to ordinary commands", async () => {
    await withCommandPlugin(async (fixture) => {
      fixture.handler.mockImplementation((ctx) => ({
        text: String(ctx.runtimeContext?.scheduledTurns !== undefined),
      }));
      expect((await commandInvocation(fixture, "/ordinary").run())?.reply?.text).toBe("false");
      expect(await fixture.readJobs()).toEqual([]);
    });
  });
  it("honors native before-tool denial without creating a fallback job", async () => {
    await withCommandPlugin(async (fixture) => {
      addTestHook({
        registry: fixture.registry,
        pluginId,
        hookName: "before_tool_call",
        handler: async (event: { toolName: string }) =>
          event.toolName === "automations"
            ? { block: true, blockReason: "schedule denied" }
            : undefined,
      });
      initializeGlobalHookRunner(fixture.registry);
      fixture.handler.mockImplementation(async (ctx) => {
        await expect(
          expectDefined(ctx.runtimeContext?.scheduledTurns, "schedule capability").schedule(
            scheduleRequest(),
          ),
        ).rejects.toThrow(/denied|not accepted|blocked/i);
        return { text: "refused" };
      });
      expect((await commandInvocation(fixture).run())?.reply?.text).toBe("refused");
      expect(await fixture.readJobs()).toEqual([]);
    });
  });
  it("lets a refused request retry and bounds continuations per invocation", async () => {
    await withCommandPlugin(async (fixture) => {
      let denials = 1;
      addTestHook({
        registry: fixture.registry,
        pluginId,
        hookName: "before_tool_call",
        handler: async (event: { toolName: string }) =>
          event.toolName === "automations" && denials-- > 0
            ? { block: true, blockReason: "transient denial" }
            : undefined,
      });
      initializeGlobalHookRunner(fixture.registry);
      fixture.handler.mockImplementation(async (ctx) => {
        const schedules = expectDefined(ctx.runtimeContext?.scheduledTurns, "schedule capability");
        const request = scheduleRequest();
        await expect(schedules.schedule(request)).rejects.toThrow(/not accepted|denied|blocked/i);
        const retried = await schedules.schedule(request);
        expect(await schedules.schedule(request)).toEqual(retried);
        for (const requestId of ["second", "third", "fourth"]) {
          await schedules.schedule({ ...request, requestId });
        }
        await expect(schedules.schedule({ ...request, requestId: "fifth" })).rejects.toThrow(
          /at most 4 continuations/,
        );
        return { text: "bounded" };
      });
      expect((await commandInvocation(fixture).run())?.reply?.text).toBe("bounded");
      expect(await fixture.readJobs()).toHaveLength(4);
    });
  });
});

describe("native scheduled command execution", () => {
  it("runs the final allowed attempt, then retires the schedule instead of rearming it", async () => {
    await withCommandPlugin(async (fixture) => {
      let accepted: { jobId: string } | undefined;
      fixture.handler.mockImplementation(async (ctx) => {
        accepted = await expectDefined(
          ctx.runtimeContext?.scheduledTurns,
          "schedule capability",
        ).schedule(scheduleRequest({ maxRuns: 1 }));
        return { text: "scheduled" };
      });
      await commandInvocation(fixture).run();
      const id = expectDefined(accepted, "durable native schedule").jobId;
      fixture.handler.mockImplementation(() => ({ text: "final occurrence" }));
      await expect(fixture.cron.run(id, "force")).resolves.toMatchObject({ ok: true, ran: true });
      expect(fixture.scheduledResults).toMatchObject([
        { status: "ok", outputText: "final occurrence" },
      ]);
      const [retired] = await fixture.readJobs();
      expect(retired).toMatchObject({ enabled: false, state: { pluginCommandRuns: 1 } });
      expect(retired?.state.nextRunAtMs).toBeUndefined();
      await expect(fixture.cron.run(id, "force")).resolves.toMatchObject({ ran: false });
      expect(fixture.scheduledResults).toHaveLength(1);
    });
  });
  it("accepts a native child from a scheduled occurrence under the original lineage", async () => {
    guards.stubModelChoice = true;
    await withCommandPlugin(async (fixture) => {
      const id = await createContinuation(fixture);
      const capacity = holdScheduledChildCapacity(fixture);
      let childRunId: string | undefined;
      let childSessionKey: string | undefined;
      fixture.handler.mockImplementation(async (ctx) => {
        const native = expectDefined(ctx.runtimeContext?.subagents, "scheduled native runtime");
        const child = await native.spawn({
          requestId: "scheduled-positive",
          task: "Synthetic scheduled child; capacity keeps it queued",
          context: "isolated",
        });
        childRunId = child.runId;
        childSessionKey = child.childSessionKey;
        expect(await native.collect({ ids: [child.runId], timeoutSeconds: 0 })).toMatchObject({
          pending: [child.runId],
        });
        return { text: "child accepted" };
      });
      try {
        await fixture.cron.run(id, "force");
        capacity.expectWaiting(expectDefined(childRunId, "accepted child run"));
      } finally {
        capacity.release();
      }
      expect(fixture.scheduledResults[0]).toMatchObject({
        status: "ok",
        outputText: "child accepted",
      });
      const parent = fixture.params();
      const child = loadSessionEntry({
        agentId: "main",
        sessionKey: expectDefined(childSessionKey, "accepted child session"),
        storePath: parent.storePath,
      });
      expect(child?.spawnedBy).toBe(parent.sessionKey);
      expect(child?.inheritedToolAllow).toEqual([
        "read",
        "automations",
        "sessions_spawn",
        "agents_wait",
      ]);
      expect(subagentRuns.get(expectDefined(childRunId, "accepted child run"))).toMatchObject({
        requesterSessionKey: parent.sessionKey,
        requesterTurnRunId: expectDefined(capacity.occurrenceRunId(), "scheduled occurrence run"),
      });
    });
  });
  async function releaseQueuedScheduledChild(
    change: "none" | "demotion" | "identity removal" | "unannounced narrowing",
  ) {
    guards.stubModelChoice = true;
    let outcome: unknown;
    await withCommandPlugin(async (fixture) => {
      fixture.installAgentTurnFacade();
      const id = await createContinuation(fixture);
      const capacity = holdScheduledChildCapacity(fixture);
      let childRunId: string | undefined;
      fixture.handler.mockImplementation(async (ctx) => {
        const native = expectDefined(ctx.runtimeContext?.subagents, "scheduled native runtime");
        const child = await native.spawn({
          requestId: "scheduled-queued",
          task: "Synthetic scheduled child released after its occurrence settles",
          context: "isolated",
        });
        childRunId = child.runId;
        return { text: "child queued" };
      });
      const terminal = (runId: string) =>
        vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.status).toBe("terminal"), {
          timeout: 15_000,
        });
      try {
        await fixture.cron.run(id, "force");
        expect(fixture.scheduledResults[0]).toMatchObject({
          status: "ok",
          outputText: "child queued",
        });
        const runId = expectDefined(childRunId, "queued child run");
        expect(subagentRuns.get(runId)?.execution).toMatchObject({ status: "queued" });
        capacity.expectWaiting(runId);
        if (change === "demotion") {
          fixture.demoteOwner();
        } else if (change === "identity removal") {
          fixture.removeOwner();
        } else if (change === "unannounced narrowing") {
          const admin = expectDefined(fixture.cfg.gateway?.roles?.definitions.admin, "admin role");
          admin.scopes = ["operator.read"];
          await delay(50);
          capacity.expectWaiting(runId);
        }
      } finally {
        capacity.release();
      }
      const runId = expectDefined(childRunId, "queued child run");
      await terminal(runId);
      outcome = subagentRuns.get(runId)?.execution.outcome;
    });
    return outcome;
  }
  it("admits a queued scheduled child's agent turn while its requester stays authorized", async () => {
    await expect(releaseQueuedScheduledChild("none")).resolves.toMatchObject({
      status: "error",
      error: "published reply runtime missing for main",
    });
  });
  it.each(["demotion", "identity removal", "unannounced narrowing"] as const)(
    "releases queued scheduled custody to the normal turn admission after %s",
    async (change) => {
      await expect(releaseQueuedScheduledChild(change)).resolves.toMatchObject({
        status: "error",
        error: "published reply runtime missing for main",
      });
    },
  );
  it("finishes an admitted scheduled occurrence after its channel requester is demoted", async () => {
    await withCommandPlugin(async (fixture) => {
      const id = await createContinuation(fixture);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      fixture.handler.mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return { text: "late occurrence output" };
      });
      const run = fixture.cron.run(id, "force");
      try {
        await entered.promise;
        fixture.demoteOwner();
        release.resolve();
        await run;
        expect(fixture.scheduledResults[0]).toMatchObject({
          status: "ok",
          outputText: "late occurrence output",
        });
      } finally {
        release.resolve();
        await run;
      }
      expect(await fixture.assistantOutputs()).toEqual([
        [{ type: "text", text: "late occurrence output" }],
      ]);
    });
  });
  it("refuses a same-metadata plugin reload before command or input acceptance", async () => {
    await withCommandPlugin(async (fixture) => {
      const id = await createContinuation(fixture);
      const before = await fixture.userInputs();
      await fixture.reloadPlugin();
      fixture.handler.mockClear();
      await fixture.cron.run(id, "force");
      expect(fixture.scheduledResults[0]).toMatchObject({
        status: "error",
        error: expect.stringContaining("original plugin instance was replaced"),
        errorClassification: { kind: "permanent" },
        executionStarted: false,
      });
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(await fixture.userInputs()).toEqual(before);
      expect(await fixture.assistantOutputs()).toEqual([]);
      const [retired] = await fixture.readJobs();
      expect(retired).toMatchObject({ enabled: false });
      expect(retired?.state.nextRunAtMs).toBeUndefined();
      expect(retired?.state.autoDisabled).toBeUndefined();
      await expect(fixture.cron.run(id, "force")).resolves.toMatchObject({ ran: false });
      expect(fixture.scheduledResults).toHaveLength(1);
    });
  });
  it("routes scheduled child requests through the real native tool veto", async () => {
    await withCommandPlugin(async (fixture) => {
      const id = await createContinuation(fixture);
      const seen: string[] = [];
      const acceptedBefore = [...subagentRuns.keys()];
      addTestHook({
        registry: fixture.registry,
        pluginId,
        hookName: "before_tool_call",
        handler: async (event: { toolName: string }) => {
          seen.push(event.toolName);
          return event.toolName === "sessions_spawn"
            ? { block: true, blockReason: "scheduled child denied" }
            : undefined;
        },
      });
      initializeGlobalHookRunner(fixture.registry);
      fixture.handler.mockImplementation(async (ctx) => {
        await expect(
          expectDefined(ctx.runtimeContext?.subagents, "native child runtime").spawn({
            requestId: "scheduled-veto",
            task: "Never execute: native hook veto",
          }),
        ).rejects.toThrow("Native subagent spawn was not accepted.");
        return { text: "native child policy enforced" };
      });
      await fixture.cron.run(id, "force");
      expect(fixture.scheduledResults[0]?.error).toBeUndefined();
      expect(fixture.scheduledResults[0]).toMatchObject({
        status: "ok",
        outputText: "native child policy enforced",
      });
      expect(seen).toEqual(["sessions_spawn"]);
      expect([...subagentRuns.keys()]).toEqual(acceptedBefore);
      const parent = fixture.params();
      expect(
        await listSessionChildEntriesReadOnly({
          agentId: "main",
          sessionKey: parent.sessionKey,
          storePath: parent.storePath,
        }),
      ).toEqual([]);
      expect((await fixture.readJobs())[0]?.state.pluginCommandRuns).toBe(1);
    });
  });
  it.each(["original", "reset"] as const)(
    "restores the real requester and commits command output to the %s parent's current transcript",
    async (parent) => {
      await withCommandPlugin(async (fixture) => {
        const id = await createContinuation(fixture);
        const before = await fixture.userInputs();
        const sessionId = parent === "reset" ? "replacement-parent" : "command-parent";
        if (parent === "reset") {
          await fixture.resetParent();
        }
        fixture.handler.mockImplementation(async (ctx) => {
          expect(ctx.sessionId).toBe(sessionId);
          expect(ctx.runtimeContext?.subagents).toBeDefined();
          expect(ctx.runtimeContext?.scheduledTurns).toBeUndefined();
          await expect(
            expectDefined(ctx.runtimeContext?.llm, "strict model runtime").complete({
              messages: [{ role: "user", content: "must never dispatch" }],
            }),
          ).rejects.toThrow(/admitted native subagent/);
          return { text: "continued in current parent" };
        });
        await expect(fixture.cron.run(id, "force")).resolves.toMatchObject({ ok: true, ran: true });
        expect(fixture.scheduledResults).toHaveLength(1);
        expect(fixture.scheduledResults[0]).toMatchObject({
          status: "ok",
          executionStarted: true,
          sessionId,
          delivered: false,
          deliveryAttempted: false,
          outputText: "continued in current parent",
        });
        expect(fixture.handler).toHaveBeenCalledTimes(2);
        expect((await fixture.readJobs())[0]?.state.pluginCommandRuns).toBe(1);
        expect(await fixture.userInputs(sessionId)).toHaveLength(parent === "reset" ? 1 : 2);
        expect(await fixture.assistantOutputs(sessionId)).toEqual([
          [{ type: "text", text: "continued in current parent" }],
        ]);
        if (parent === "reset") {
          expect(await fixture.userInputs()).toEqual(before);
          expect(await fixture.assistantOutputs()).toEqual([]);
        }
      });
    },
  );
  it.each(["stop", "cancel", "lowered role", "reset", "restricted tools"] as const)(
    "refuses late effects after %s while a command is pending",
    async (change) => {
      const cancelled = change === "cancel" || change === "lowered role";
      await withCommandPlugin(async (fixture) => {
        const id = await createContinuation(fixture);
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const settled = createDeferredCore();
        fixture.onScheduledResult = () => settled.resolve();
        let retained: PluginCommandContext["runtimeContext"];
        fixture.handler.mockImplementation(async (ctx) => {
          retained = ctx.runtimeContext;
          entered.resolve();
          await release.promise;
          return { text: "must not appear after invalidation" };
        });
        const running = fixture.cron.run(id, "force");
        try {
          await entered.promise;
          if (change === "stop") {
            fixture.cron.stop();
          } else if (change === "cancel") {
            requestActiveCronJobCancellation(id, "Requester stopped command");
          } else if (change === "lowered role") {
            requestActiveCronJobCancellationsFor(
              fixture.ownerProfileId,
              "Requester stopped command",
            );
          } else if (change === "reset") {
            await fixture.resetParent();
          } else {
            await fixture.restrictParentTools();
          }
        } finally {
          release.resolve();
        }
        await running;
        await settled.promise;
        expect(fixture.scheduledResults[0]).toMatchObject({
          status: "error",
          executionStarted: true,
          delivered: false,
          deliveryAttempted: false,
          ...(cancelled ? { errorClassification: { kind: "aborted" } } : {}),
        });
        expect(await fixture.assistantOutputs()).toEqual([]);
        expect((await fixture.readJobs())[0]?.state.pluginCommandRuns).toBe(1);
        await expect(
          expectDefined(retained?.subagents, "invocation runtime").collect({ ids: [] }),
        ).rejects.toThrow(
          cancelled
            ? /Requester stopped command/
            : /closed|active|ended|abort|current|changed|reset/i,
        );
      });
    },
  );
  it.each(["thrown failure", "agent continuation"] as const)(
    "does not turn %s into successful chat or ambient agent execution",
    async (failure) => {
      await withCommandPlugin(async (fixture) => {
        const id = await createContinuation(fixture);
        fixture.handler.mockImplementation(() => {
          if (failure === "thrown failure") {
            throw new Error("synthetic handler failure");
          }
          return { text: "must not commit", continueAgent: true };
        });
        await fixture.cron.run(id, "force");
        expect(fixture.scheduledResults[0]).toMatchObject({
          status: "error",
          executionStarted: true,
        });
        expect(fixture.scheduledResults[0]?.error).toMatch(
          failure === "thrown failure" ? /synthetic handler failure/ : /cannot continue/,
        );
        expect(await fixture.assistantOutputs()).toEqual([]);
      });
    },
  );
  it("refuses a revoked operator before command or input acceptance", async () => {
    await withCommandPlugin(async (fixture) => {
      const id = await createContinuation(fixture);
      const before = await fixture.userInputs();
      fixture.revokeOwner();
      fixture.handler.mockClear();
      await fixture.cron.run(id, "force");
      expect(fixture.scheduledResults[0]).toMatchObject({
        status: "error",
        executionStarted: false,
      });
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(await fixture.userInputs()).toEqual(before);
    });
  });
});
