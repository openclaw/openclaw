import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as quiet } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as contextWindow from "../agents/context-window-guard.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import * as beforeAgentRun from "../agents/harness/before-agent-run.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { compareSessionProviderReview } from "../config/sessions/provider-review-store.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import type { SessionConfig } from "../config/types.base.js";
import type { PluginHookBeforePromptBuildEvent } from "../plugins/hook-types.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { recordSessionProviderReview } from "../sessions/provider-review.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type Reply = "answer" | "fail" | "hold";

const beforeTurnStart = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }));
vi.mock("../auto-reply/reply/session-event-target.js", async (load) => {
  const actual = await load<typeof import("../auto-reply/reply/session-event-target.js")>();
  return {
    ...actual,
    prepareSessionEventTargetForHost: async (
      ...args: Parameters<typeof actual.prepareSessionEventTargetForHost>
    ) => {
      const hook = beforeTurnStart.run;
      beforeTurnStart.run = undefined;
      await hook?.();
      return actual.prepareSessionEventTargetForHost(...args);
    },
  };
});

/** Runs when a turn was let in and before it reads its input. */
const beforeTurnReads = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }));
vi.mock("../auto-reply/reply/reply-source-admission.js", async (load) => {
  const actual = await load<typeof import("../auto-reply/reply/reply-source-admission.js")>();
  return {
    ...actual,
    prepareReplySystemPrincipalAuthority: async (
      ...args: Parameters<typeof actual.prepareReplySystemPrincipalAuthority>
    ) => {
      const hook = beforeTurnReads.run;
      beforeTurnReads.run = undefined;
      await hook?.();
      return actual.prepareReplySystemPrincipalAuthority(...args);
    },
  };
});

/** Runs after a reset stopped the chat's work and before it saves the new conversation. */
const beforeResetSaved = vi.hoisted(() => ({
  run: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../plugins/host-hook-cleanup.js", async (load) => {
  const actual = await load<typeof import("../plugins/host-hook-cleanup.js")>();
  return {
    ...actual,
    runPluginHostCleanup: async (...args: Parameters<typeof actual.runPluginHostCleanup>) => {
      const hook = beforeResetSaved.run;
      beforeResetSaved.run = undefined;
      await hook?.();
      return actual.runPluginHostCleanup(...args);
    },
  };
});

vi.mock("../agents/harness/registry.js", async (load) => {
  const actual = await load<typeof import("../agents/harness/registry.js")>();
  return {
    ...actual,
    resetRegisteredAgentHarnessSessions: async (
      ...args: Parameters<typeof actual.resetRegisteredAgentHarnessSessions>
    ) => {
      const hook = beforeResetSaved.run;
      beforeResetSaved.run = undefined;
      await hook?.();
      return actual.resetRegisteredAgentHarnessSessions(...args);
    },
  };
});

/** A real Gateway, real background commands and a provider that can be failed or held. */
async function withBackgroundCommands(
  name: string,
  commandCount: number,
  run: (chat: {
    /** Lets a command finish. Its output names it, so each result can be counted. */
    finish: (...commands: number[]) => void;
    provider: (reply: Reply) => void;
    /** Model requests of this chat that carry at least one finished result. */
    wakes: () => string[];
    /** How often each result appears in one model request. */
    seen: (body: string | undefined) => number[];
    ask: (message: string) => Promise<string>;
    /** Sends a message and returns once the held model has received it. */
    keepBusy: (message: string) => Promise<void>;
    stop: () => Promise<unknown>;
    restart: () => Promise<void>;
    waiting: () => Promise<number>;
    results: () => Promise<Array<{ state: string; endCause?: string }>>;
    blockTurns: (blocked: boolean) => void;
    startOver: () => Promise<unknown>;
    /** Lets the chat expire and sends the message that resets it automatically. */
    expire: () => Promise<void>;
    /** Starts over with a chat message instead of the button. */
    typeNew: () => Promise<unknown>;
    failureDisplays: () => Promise<unknown[]>;
    shown: () => Promise<unknown[]>;
    pause: () => Promise<() => Promise<unknown>>;
  }) => Promise<void>,
  session?: SessionConfig,
) {
  await withOpenClawTestState(kernelGatewayTestStateOptions(name), async (state) => {
    const nonce = randomUUID().slice(0, 8);
    const prompt = `Start the background commands ${nonce}.`;
    const marker = (command: number) => `C${command}_DONE_${nonce}`;
    const release = (command: number) => path.join(state.workspaceDir, `${nonce}-${command}`);
    const commands = Array.from({ length: commandCount }, (_, index) => index + 1);
    const requests: string[] = [];
    let reply: Reply = "answer";
    let started = false;
    let workspace = "";
    let blocked = false;
    const blockTurns = (next: boolean) => {
      if (next !== blocked) {
        if (next) {
          renameSync(workspace, `${workspace}.kept`);
          writeFileSync(workspace, "");
        } else {
          rmSync(workspace);
          renameSync(`${workspace}.kept`, workspace);
        }
        blocked = next;
      }
    };
    const fixture = createChatFixture(name, {
      configure: (config) => {
        workspace = config.agents?.defaults?.workspace ?? "";
        return {
          ...config,
          ...(session ? { session } : {}),
          agents: { defaults: { ...config.agents?.defaults, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", toolSearch: false, exec: { host: "gateway", mode: "full" } },
        };
      },
      respond: async (body, _sessionId, response) => {
        if (body.includes("conversationLabelSource")) {
          return "Command test";
        }
        if (isCompletionCheckRequest(body)) {
          return "NO_REPLY";
        }
        requests.push(body);
        if (reply === "fail") {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "provider is down" } }));
          return undefined;
        }
        if (reply === "hold") {
          return undefined;
        }
        const next = (body.match(/"function_call_output"/g) ?? []).length + 1;
        if (!started && next <= commandCount) {
          writeToolCall(response, "exec", {
            command: `until [ -e ${JSON.stringify(release(next))} ]; do sleep 0.05; done; echo C${next}_'DONE'_${nonce}`,
            background: true,
            timeoutSeconds: 280,
          });
          return undefined;
        }
        started = true;
        return "Noted.";
      },
    });
    const seen = (body: string | undefined) =>
      commands.map((command) => (body?.split(marker(command)).length ?? 1) - 1);
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey, sessionId } = await fixture.client.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", label: name });
        const ask = async (message: string) => {
          const { runId } = await fixture.client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message,
            idempotencyKey: randomUUID(),
          });
          await vi.waitFor(
            async () =>
              expect(
                await fixture.client.request("agent.wait", { runId, timeoutMs: 1_000 }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 60_000 },
          );
          return requests.findLast((body) => body.includes(message)) ?? "";
        };
        const scope = {
          agentId: "main",
          sessionKey,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        };
        const results = async () =>
          (await listSessionPendingInputs({ ...scope, sessionId })).items.map(
            ({ state: kept, endCause }) => ({ state: kept, endCause }),
          );
        await ask(prompt);
        expect(started).toBe(true);
        await run({
          finish: (...done) => done.forEach((command) => writeFileSync(release(command), "")),
          provider: (next) => {
            reply = next;
          },
          wakes: () => requests.filter((body) => seen(body).some((count) => count > 0)),
          seen,
          ask,
          keepBusy: async (message) => {
            reply = "hold";
            await fixture.client.request("chat.send", {
              sessionKey,
              message,
              idempotencyKey: randomUUID(),
            });
            await vi.waitFor(
              () => expect(requests.some((body) => body.includes(message))).toBe(true),
              { timeout: 60_000 },
            );
          },
          stop: () => fixture.client.request("chat.abort", { sessionKey }),
          restart: () => fixture.restart(),
          results,
          waiting: async () => (await results()).filter((row) => row.state === "queued").length,
          blockTurns,
          startOver: () =>
            fixture.client.request("sessions.reset", { key: sessionKey, reason: "new" }),
          expire: async () => {
            const past = Date.now() - 48 * 60 * 60_000;
            const before = loadSessionEntry(scope)?.lifecycleRevision;
            await patchSessionEntryCore(
              scope,
              () => ({ sessionStartedAt: past, lastInteractionAt: past }),
              { skipMaintenance: true },
            );
            await ask("Good morning.");
            expect(loadSessionEntry(scope)?.lifecycleRevision).not.toBe(before);
          },
          typeNew: async () => {
            const { runId } = await fixture.client.request<{ runId: string }>("chat.send", {
              sessionKey,
              message: "/new",
              idempotencyKey: randomUUID(),
            });
            return await vi.waitFor(
              async () => {
                const ended = await fixture.client.request<{ status: string }>("agent.wait", {
                  runId,
                  timeoutMs: 1_000,
                });
                expect(["ok", "error"]).toContain(ended.status);
                return ended.status;
              },
              { timeout: 60_000 },
            );
          },
          failureDisplays: async () =>
            (await loadTranscriptEvents({ ...scope, sessionId })).flatMap((event) =>
              isRecord(event) && event.customType === "run-failed-before-reply"
                ? [event.display]
                : [],
            ),
          shown: async () =>
            (
              await fixture.client.request<{ messages: Array<{ role: string; content: unknown }> }>(
                "chat.history",
                { sessionKey },
              )
            ).messages.map((message) =>
              readRunFailureNotice(message)
                ? "error card"
                : { role: message.role, content: message.content },
            ),
          pause: async () => {
            const target = {
              ...scope,
              sessionId,
              lifecycleRevision: loadSessionEntry(scope)?.lifecycleRevision,
            };
            const assertCurrent = () => {};
            const expectedReview = await recordSessionProviderReview({
              target,
              refusal: {
                runId: "paused",
                provider: "openai",
                model: "paused",
                runtimeId: "openclaw",
              },
              assertCurrent,
            });
            return () =>
              compareSessionProviderReview(target, {
                expectedReview,
                nextReview: undefined,
                assertCurrent,
              });
          },
        });
      },
      () => {
        beforeTurnStart.run = undefined;
        beforeResetSaved.run = undefined;
        beforeTurnReads.run = undefined;
        blockTurns(false);
        commands.forEach((command) => writeFileSync(release(command), ""));
        return fixture.close();
      },
    );
  });
}

const eventually = <T>(check: () => T | Promise<T>, timeout = 90_000) =>
  vi.waitFor(check, { timeout, interval: 50 });

it.skipIf(process.platform === "win32").each([false, true])(
  "records one WebChat error per Gateway across three failed starts, restart=%s",
  { timeout: 90_000 },
  (restart) =>
    withBackgroundCommands("exec-wake-error-card", 1, async (chat) => {
      const before = (await chat.shown()).length;
      const small = { tokens: 1_024, source: "modelsConfig" } as const;
      using windows = vi
        .spyOn(contextWindow, "resolveContextWindowInfo")
        .mockReturnValueOnce(small)
        .mockReturnValueOnce(small)
        .mockReturnValueOnce(small);
      chat.finish(1);
      if (restart) {
        await eventually(async () => expect(await chat.failureDisplays()).toEqual([true]));
        await chat.restart();
      }
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      expect(chat.seen(chat.wakes()[0])).toEqual([1]);
      const history = await eventually(async () => {
        const messages = (await chat.shown()).slice(before);
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "Noted." }],
        });
        return messages;
      });
      expect(windows.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(await chat.results()).toEqual([]);
      expect(history.filter((item) => item === "error card")).toHaveLength(restart ? 2 : 1);
      expect(history.filter((item) => isRecord(item) && item.role === "assistant")).toHaveLength(1);
      expect(await chat.failureDisplays()).toEqual(restart ? [true, true] : [true]);
    }),
);

it.skipIf(process.platform === "win32")(
  "asks a before_prompt_build hook once when setup fails before prompt submission",
  { timeout: 90_000 },
  () =>
    withBackgroundCommands("exec-wake-prompt-build-hook", 1, async (chat) => {
      const seenPrompts: string[] = [];
      const registry = getActivePluginRegistry();
      expect(registry).not.toBeNull();
      const hook = {
        hookName: "before_prompt_build" as const,
        pluginId: "prompt-hook",
        source: "test",
        handler: ({ prompt }: PluginHookBeforePromptBuildEvent) => {
          seenPrompts.push(prompt);
          return undefined;
        },
      };
      registry!.typedHooks.push(hook);
      using gate = vi
        .spyOn(beforeAgentRun, "runBeforeAgentRunGate")
        .mockRejectedValueOnce(new Error("Setup check failed before prompt submission."));
      try {
        chat.finish(1);
        await eventually(async () => {
          expect(seenPrompts.length).toBeGreaterThanOrEqual(1);
          const rows = await chat.results();
          expect(rows.length === 0 || rows[0]?.state === "cancelled").toBe(true);
        });
        await quiet(2_000);
        expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "failed" }]);
        expect(seenPrompts).toHaveLength(1);
        expect(chat.seen(seenPrompts[0])).toEqual([1]);
        expect(gate).toHaveBeenCalledOnce();
        expect(chat.wakes()).toEqual([]);
      } finally {
        const index = registry!.typedHooks.indexOf(hook);
        if (index >= 0) {
          registry!.typedHooks.splice(index, 1);
        }
      }
    }),
);

it.skipIf(process.platform === "win32")(
  "asks a before_agent_run hook once about a command result it blocks",
  { timeout: 90_000 },
  () =>
    withBackgroundCommands("exec-wake-hook-block", 1, async (chat) => {
      using gate = vi
        .spyOn(beforeAgentRun, "runBeforeAgentRunGate")
        .mockResolvedValue({ blockedBy: "policy", message: "Blocked by policy." });
      chat.finish(1);
      await eventually(async () =>
        expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "failed" }]),
      );
      expect(gate).toHaveBeenCalledOnce();
      expect(await chat.failureDisplays()).toEqual([true]);
      expect(chat.wakes()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32")(
  "shows one WebChat error for three returned preflight timeouts, then delivers the result",
  { timeout: 90_000 },
  () =>
    withBackgroundCommands("exec-wake-returned-timeout", 1, async (chat) => {
      const before = (await chat.shown()).length;
      const timeout: typeof embeddedAgent.runEmbeddedAgent = async (params) => {
        await params.preparedRunAdmission?.admit("gateway", params.runId);
        await params.onExecutionStarted?.();
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        const message = "Request timed out before a response was generated.";
        return {
          payloads: [{ text: message, isError: true }],
          meta: {
            durationMs: 1,
            modelFallbackStopReason: "agent_run_terminal_timeout",
            timeoutPhase: "preflight",
            providerStarted: false,
            error: { kind: "incomplete_turn", message, fallbackSafe: false },
          },
        };
      };
      using run = vi
        .spyOn(embeddedAgent, "runEmbeddedAgent")
        .mockImplementationOnce(timeout)
        .mockImplementationOnce(timeout)
        .mockImplementationOnce(timeout);
      chat.finish(1);
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      const history = await eventually(async () => {
        const messages = (await chat.shown()).slice(before);
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "Noted." }],
        });
        return messages;
      });
      expect(run).toHaveBeenCalledTimes(4);
      expect(chat.seen(chat.wakes()[0])).toEqual([1]);
      expect(await chat.results()).toEqual([]);
      expect(history.filter((item) => item === "error card")).toHaveLength(1);
      expect(await chat.failureDisplays()).toEqual([true]);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps a command result through a provider outage and shows it once",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-outage", 1, async (chat) => {
      chat.provider("fail");
      chat.finish(1);
      await eventually(() => expect(chat.wakes().length).toBeGreaterThan(0));
      await quiet(5_000);
      const failed = chat.wakes().length;
      chat.provider("answer");
      await eventually(() => expect(chat.wakes().length).toBeGreaterThan(failed));
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "wakes the chat once, by itself, after a restart that came before the wake",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-restart", 2, async (chat) => {
      chat.finish(1, 2);
      await eventually(async () => expect(await chat.waiting()).toBe(2), 20_000);
      expect(chat.wakes()).toHaveLength(0);
      await chat.restart();
      await eventually(() => expect(chat.seen(chat.wakes().at(-1))).toEqual([1, 1]));
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "reports many results that finish together once each, in few turns",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-many", 12, async (chat) => {
      chat.finish(...Array.from({ length: 12 }, (_, index) => index + 1));
      const all = Array(12).fill(1);
      await eventually(() => expect(chat.seen(chat.wakes().at(-1))).toEqual(all));
      await quiet(3_000);
      expect(chat.wakes().length).toBeLessThanOrEqual(4);
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual(all);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "ends every result of a stopped request and does not repeat the one already read",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-stop", 2, async (chat) => {
      chat.provider("hold");
      chat.finish(1);
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      chat.finish(2);
      await eventually(async () => expect(await chat.waiting()).toBeGreaterThan(0), 20_000);
      chat.provider("answer");
      await chat.stop();
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(await chat.waiting()).toBe(0);
      // One request started both commands, so Stop covers the result that was still waiting too.
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 0]);
    }),
);

it.skipIf(process.platform === "win32").each([
  { name: "while it waits", restart: false },
  { name: "right after a restart", restart: true },
])(
  "keeps a waiting result out of the conversation a person starts $name",
  { timeout: 300_000 },
  ({ restart }) =>
    withBackgroundCommands(`exec-wake-new-${restart}`, 1, async (chat) => {
      chat.blockTurns(true);
      chat.finish(1);
      await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
      if (restart) {
        await chat.restart();
      }
      await chat.startOver();
      expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "reset" }]);
      chat.blockTurns(false);
      await chat.restart();
      expect(chat.seen(await chat.ask("Something new."))).toEqual([0]);
      await quiet(3_000);
      expect(chat.wakes()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32")(
  "does not hand a result to a conversation that a person starts at that moment",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-race", 1, async (chat) => {
      const reset = Promise.withResolvers<unknown[]>();
      beforeTurnStart.run = async () => {
        await chat.startOver();
        reset.resolve(await chat.shown());
      };
      chat.finish(1);
      const shownAfterReset = await reset.promise;
      expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "reset" }]);
      await quiet(5_000);
      expect(await chat.shown()).toEqual(shownAfterReset);
      expect(chat.seen(await chat.ask("Something new."))).toEqual([0]);
      await quiet(5_000);
      expect(chat.wakes()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps a result while the chat is paused for a provider review",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-review", 1, async (chat) => {
      const lift = await chat.pause();
      chat.finish(1);
      await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
      await quiet(3_000);
      expect(await chat.waiting()).toBe(1);
      expect(chat.wakes()).toEqual([]);
      await lift();
      await eventually(() => expect(chat.wakes()).toHaveLength(1), 40_000);
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
    }),
);

it.skipIf(process.platform === "win32").each([
  { name: "right away", settleMs: 0 },
  { name: "after the waiting turn has ended", settleMs: 3_000 },
])(
  "keeps a result when the reset of a busy chat is refused $name",
  { timeout: 300_000 },
  ({ settleMs }) =>
    withBackgroundCommands(`exec-wake-refused-${settleMs}`, 1, async (chat) => {
      await chat.keepBusy("Think about this.");
      chat.finish(1);
      await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
      await quiet(3_000);
      beforeResetSaved.run = async () => {
        await quiet(settleMs);
        throw new Error("the reset was refused");
      };
      await expect(chat.startOver()).rejects.toThrow();
      chat.provider("answer");
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps a result when a reset is refused while the result is being handed over",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-refused-handover", 1, async (chat) => {
      const refused = Promise.withResolvers<unknown>();
      beforeResetSaved.run = async () => {
        throw new Error("the reset was refused");
      };
      beforeTurnStart.run = () =>
        chat.startOver().then(
          () => refused.resolve(undefined),
          (error: unknown) => refused.resolve(error),
        );
      chat.finish(1);
      expect(await refused.promise).toBeInstanceOf(Error);
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32").each([
  { name: "before the waiting turn has ended", settleMs: 0 },
  { name: "after the waiting turn has ended", settleMs: 3_000 },
])(
  "closes a result with the reset of a busy chat that is saved $name",
  { timeout: 300_000 },
  ({ settleMs }) =>
    withBackgroundCommands(`exec-wake-busy-reset-${settleMs}`, 1, async (chat) => {
      await chat.keepBusy("Think about this.");
      chat.finish(1);
      await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
      await quiet(3_000);
      beforeResetSaved.run = () => quiet(settleMs);
      await chat.startOver();
      chat.provider("answer");
      expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "reset" }]);
      expect(chat.seen(await chat.ask("Something new."))).toEqual([0]);
      await quiet(3_000);
      expect(chat.wakes()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32")(
  "ends a result that waits in a busy chat as stopped by a person",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-busy-stop", 1, async (chat) => {
      await chat.keepBusy("Think about this.");
      chat.finish(1);
      await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
      await quiet(3_000);
      await chat.stop();
      chat.provider("answer");
      await eventually(async () =>
        expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "user-stop" }]),
      );
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([0]);
      await quiet(3_000);
      expect(chat.wakes()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32").each([
  { name: "keeps a result when a refused reset stops", refused: true },
  { name: "closes a result when a saved reset stops", refused: false },
])("$name its turn before the result is read", { timeout: 300_000 }, ({ refused }) =>
  withBackgroundCommands(`exec-wake-admitted-${refused}`, 1, async (chat) => {
    const reset = Promise.withResolvers<{ saved: boolean }>();
    if (refused) {
      beforeResetSaved.run = async () => {
        throw new Error("the reset was refused");
      };
    }
    beforeTurnReads.run = async () => {
      void chat.startOver().then(
        () => reset.resolve({ saved: true }),
        () => reset.resolve({ saved: false }),
      );
      await quiet(1_000);
    };
    chat.finish(1);
    expect(await reset.promise).toEqual({ saved: !refused });
    if (refused) {
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
      expect(await chat.waiting()).toBe(0);
    } else {
      expect(await chat.results()).toEqual([{ state: "cancelled", endCause: "reset" }]);
      expect(chat.seen(await chat.ask("Something new."))).toEqual([0]);
      await quiet(3_000);
      expect(chat.wakes()).toEqual([]);
    }
  }),
);

it.skipIf(process.platform === "win32").each([
  { name: "keeps the second result of a request when a refused reset", refused: true },
  { name: "keeps the second result of a request when a refused /new", refused: true, typed: true },
  { name: "closes the second result of a request when a saved reset", refused: false },
  { name: "closes the second result of a request when a saved /new", refused: false, typed: true },
])("$name stops the turn for the first", { timeout: 300_000 }, ({ refused, typed }) =>
  withBackgroundCommands(`exec-wake-sibling-${refused}-${typed}`, 2, async (chat) => {
    chat.provider("hold");
    chat.finish(1);
    await eventually(() => expect(chat.wakes()).toHaveLength(1));
    chat.finish(2);
    await eventually(async () => expect(await chat.waiting()).toBe(1), 20_000);
    if (refused) {
      beforeResetSaved.run = async () => {
        throw new Error("the reset was refused");
      };
      if (typed) {
        await chat.typeNew();
        expect(beforeResetSaved.run).toBeUndefined();
      } else {
        await expect(chat.startOver()).rejects.toThrow();
      }
      chat.provider("answer");
      await eventually(() => expect(chat.seen(chat.wakes().at(-1))).toEqual([1, 1]));
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 1]);
      expect(await chat.waiting()).toBe(0);
    } else {
      if (typed) {
        chat.provider("answer");
        await chat.typeNew();
      } else {
        await chat.startOver();
        chat.provider("answer");
      }
      expect(await chat.results()).toContainEqual({ state: "cancelled", endCause: "reset" });
      expect(await chat.waiting()).toBe(0);
      expect(chat.seen(await chat.ask("Something new."))).toEqual([0, 0]);
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
    }
  }),
);

it.skipIf(process.platform === "win32").each([
  { mode: "idle", idleMinutes: 60 },
  { mode: "daily", atHour: 0 },
] as const)(
  "delivers a result to a chat that was reset automatically ($mode)",
  { timeout: 300_000 },
  (reset) =>
    withBackgroundCommands(
      `exec-wake-${reset.mode}`,
      1,
      async (chat) => {
        await chat.expire();
        chat.finish(1);
        await eventually(() => expect(chat.wakes()).toHaveLength(1), 30_000);
        expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
        expect(await chat.waiting()).toBe(0);
      },
      { reset },
    ),
);

it.skipIf(process.platform === "win32").each([
  { name: "delivers two results when", startOver: false },
  { name: "closes two results when a person starts over after", startOver: true },
])("$name an automatic reset comes at that moment", { timeout: 300_000 }, ({ startOver }) =>
  withBackgroundCommands(
    `exec-wake-expired-${startOver}`,
    2,
    async (chat) => {
      const reset = Promise.withResolvers<void>();
      beforeTurnStart.run = async () => {
        await chat.expire();
        if (startOver) {
          await chat.startOver();
        }
        reset.resolve();
      };
      chat.finish(1, 2);
      await reset.promise;
      if (startOver) {
        expect(await chat.waiting()).toBe(0);
        expect(chat.seen(await chat.ask("Something new."))).toEqual([0, 0]);
        await quiet(5_000);
        expect(chat.wakes()).toEqual([]);
      } else {
        await eventually(() => expect(chat.wakes()).toHaveLength(1));
        expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 1]);
        expect(await chat.waiting()).toBe(0);
      }
    },
    { reset: { mode: "idle", idleMinutes: 60 } },
  ),
);
