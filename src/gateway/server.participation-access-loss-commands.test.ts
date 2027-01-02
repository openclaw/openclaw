import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { listRunningSessions } from "../agents/bash-process-registry.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import { dispatchInboundMessageWithDispatcher } from "../auto-reply/dispatch.js";
import { getFollowupQueueDepth } from "../auto-reply/reply/queue/enqueue.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../channels/message-access/host-ingress.test-support.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import {
  getRpcSource,
  listRpcSourceEntries,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as transcriptPersistence from "./server-methods/chat-transcript-persistence.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
  setCarolRole,
  sharedSession,
  denyExecUnlessRan,
  aborted,
  historyText,
} from "./server.participation-access-loss.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";

const { failingReads } = await vi.hoisted(
  () => import("./server.participation-access-loss.mocks.js"),
);

it("stops nothing on an equal access write or a role upgrade, the lowered session's run on an access downgrade, and every other session on a role downgrade", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const first = await sharedSession(fixture, signal, "First");
      const second = await sharedSession(fixture, signal, "Second");
      const third = await sharedSession(fixture, signal, "Third");
      const runs = ["hold-first", "hold-second", "hold-third"];
      await startHeld(fixture, signal, "invited", first, "hold-first");
      await startHeld(fixture, signal, "invited", second, "hold-second");
      await startHeld(fixture, signal, "invited", third, "hold-third");
      await until(() => runs.every(replies.held), "runs");

      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey: first, identityId: fixture.carol.id, access: "send" },
        { signal },
      );
      expect(aborted(fixture, "hold-first")).toBeUndefined();

      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey: first, identityId: fixture.carol.id, access: "read" },
        { signal },
      );
      expect(aborted(fixture, "hold-first")).toMatchObject({ stopReason: "access-reduced" });
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toBeUndefined();
      }

      await setCarolRole(fixture, signal, "administrator");
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toBeUndefined();
      }

      await setCarolRole(fixture, signal, "guest");
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toMatchObject({ stopReason: "access-reduced" });
      }
    },
    { maxInvitedAccess: "send" },
  );
});

it("stops a worker, a woken turn and an automation running with a lowered person's rights, and nobody else's", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      fixture.providerReplies.reply = (body, response) => {
        const start = /Start (hold-[a-z-]+) in ([a-z0-9:-]+)/.exec(body);
        const automation = /Reply to hold-([a-z]+)-automation/.exec(body);
        if (automation && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: `echo ${automation[1]}; sleep 300`,
            background: true,
          });
        } else if (!start || body.includes("Generate a concise session title")) {
          reply(body, response);
        } else if (body.includes("function_call_output")) {
          writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
        } else {
          writeToolCall(response, "sessions_send", {
            sessionKey: start[2],
            message: `Reply to ${start[1]}`,
            timeoutSeconds: 0,
          });
        }
      };
      const automations = new Map<string, string>();
      let gatewayContext: GatewayRequestContext | undefined;
      try {
        for (const [who, name] of [
          ["invited", "carol"],
          ["sender", "alice"],
        ] as const) {
          const create = async () =>
            (
              await fixture[who].request<{ key: string }>(
                "sessions.create",
                { agentId: "main" },
                { signal },
              )
            ).key;
          await fixture[who].request(
            "chat.send",
            {
              agentId: "main",
              sessionKey: await create(),
              message: `Start hold-${name}-worker in ${await create()}`,
              idempotencyKey: `start-${name}`,
            },
            { signal },
          );
          await until(() => replies.held(`hold-${name}-worker`), `${name}'s worker`);
          const [source] = listRpcSourceEntries();
          assert.isDefined(source);
          const resolveGatewayContext = getGatewayContextResolver(source[1].input);
          gatewayContext = resolveGatewayContext?.();
          const sessionKey = await create();
          await withPluginRuntimeGatewayRequestScope(
            {
              resolveGatewayContext,
              isWebchatConnect: () => false,
            },
            async () => {
              enqueueSessionEventForHost(`Reply to hold-${name}-wake`, {
                agentId: "main",
                source: "plugin",
                sessionKey,
              });
            },
          );
          const { id } = await fixture[who].request<{ id: string }>(
            "cron.add",
            {
              name: `${name} automation`,
              agentId: "main",
              schedule: { kind: "every", everyMs: 86_400_000 },
              sessionTarget: "isolated",
              wakeMode: "now",
              delivery: { mode: "none" },
              payload: { kind: "agentTurn", message: `Reply to hold-${name}-automation` },
            },
            { signal },
          );
          automations.set(name, id);
          await fixture[who].request("cron.run", { id, mode: "force" }, { signal });
        }
        const held = (name: string) =>
          ["worker", "wake", "automation"].map((work) => replies.held(`hold-${name}-${work}`));
        const commandRunning = (name: string) =>
          listRunningSessions().some((session) => session.command.includes(`echo ${name}`));
        await until(() => [...held("carol"), ...held("alice")].every(Boolean), "running work");
        await startHeld(fixture, signal, "sender", "agent:main:main", "hold-main-chat");
        await until(() => replies.held("hold-main-chat"), "Alice's reply in the main chat");
        const { id: waitingId } = await fixture.invited.request<{ id: string }>(
          "cron.add",
          {
            name: "carol waiting",
            agentId: "main",
            schedule: { kind: "every", everyMs: 86_400_000 },
            sessionTarget: "main",
            wakeMode: "now",
            payload: { kind: "systemEvent", text: "Reply to hold-carol-waiting" },
          },
          { signal },
        );
        automations.set("waiting", waitingId);
        await fixture.invited.request("cron.run", { id: waitingId, mode: "force" }, { signal });
        await until(
          () => getFollowupQueueDepth("agent:main:main") === 1,
          "Carol's automation waiting for the main chat",
        );
        expect(["carol", "alice"].map(commandRunning)).toEqual([true, true]);

        await setCarolRole(fixture, signal, "creator");
        await until(() => !held("carol").some(Boolean), "Carol's work stopped");
        expect(held("alice")).toEqual([true, true, true]);
        await until(() => !commandRunning("carol"), "Carol's background command stopped");
        expect(commandRunning("alice")).toBe(true);
        const lastRun = async (name: string) =>
          (
            await fixture.sender.request<{ entries: { error?: string }[] }>(
              "cron.runs",
              { id: automations.get(name), limit: 1 },
              { signal },
            )
          ).entries[0];
        const expectStopReason = (name: string) =>
          vi.waitFor(
            async () =>
              expect((await lastRun(name))?.error).toContain(
                "the role of the person this automation runs as was lowered",
              ),
            { timeout: 10_000 },
          );
        await expectStopReason("carol");
        expect(await lastRun("alice")).toBeUndefined();
        expect(await lastRun("waiting")).toBeUndefined();

        replies.release("hold-main-chat");
        await until(() => replies.held("hold-carol-waiting"), "the waiting automation to run");
        await setCarolRole(fixture, signal, "guest");
        await expectStopReason("waiting");

        const { profile } = await fixture.sender.request<{ profile: { id: string } }>(
          "users.self",
          {},
          { signal },
        );
        await stopWorkStartedBy(gatewayContext!, {
          profileId: profile.id,
          stopReason: "access-removed",
        });
        expect(held("alice")).toEqual([false, false, true]);
        expect(commandRunning("alice")).toBe(true);
      } finally {
        replies.release("hold-main-chat");
        replies.release("hold-carol-waiting");
        for (const name of ["alice", "carol"]) {
          replies.release(`hold-${name}-automation`);
          replies.release(`hold-${name}-worker`);
          replies.release(`hold-${name}-wake`);
        }
        for (const session of listRunningSessions()) {
          getProcessSupervisor().cancel(session.id, "manual-cancel");
        }
      }
    },
    {
      cronEnabled: true,
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      tools: {
        profile: "minimal",
        alsoAllow: ["sessions_send", "exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
        sessions: { visibility: "all" },
      },
    },
  );
});

it.skipIf(process.platform === "win32").for([
  { moment: "right after the command finished", queued: false },
  { moment: "while the result waits in a busy chat", queued: true },
])(
  "says that a waiting command result was held back when its requester loses access $moment",
  async ({ queued }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const reply = fixture.providerReplies.reply!;
        const bodies: string[] = [];
        fixture.providerReplies.reply = (body, response) => {
          bodies.push(body);
          if (body.includes("Start the command") && !body.includes("function_call_output")) {
            writeToolCall(response, "exec", {
              command: "until [ -e access-lost ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
              background: true,
            });
          } else {
            reply(body, response);
          }
        };
        const { key: sessionKey, sessionId } = await fixture.invited.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main" }, { signal });
        const { runId } = await fixture.invited.request<{ runId: string }>(
          "chat.send",
          { sessionKey, message: "Start the command.", idempotencyKey: "start-command" },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture.invited.request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
        const [command] = listRunningSessions();
        assert.isDefined(command?.cwd);
        await startHeld(fixture, signal, "sender", sessionKey, "hold-busy-chat");
        await until(() => replies.held("hold-busy-chat"), "the chat to be busy");
        const release = path.join(command.cwd, "access-lost");
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        try {
          writeFileSync(release, "");
          if (queued) {
            await until(() => getFollowupQueueDepth(sessionKey) === 1, "the result to wait");
          } else {
            await vi.waitFor(
              async () =>
                expect(await results()).toEqual([{ state: "queued", endCause: undefined }]),
              { timeout: 10_000, interval: 10 },
            );
          }
          await setCarolRole(fixture, signal, "guest");
          await vi.waitFor(
            async () =>
              expect(await results()).toEqual([{ state: "cancelled", endCause: "revoked" }]),
            { timeout: 10_000 },
          );
        } finally {
          rmSync(release, { force: true });
          replies.release("hold-busy-chat");
        }
        await expect(
          fixture.sender.request("agent.wait", { runId: "hold-busy-chat" }, { signal }),
        ).resolves.toMatchObject({ status: "ok" });
        const history = JSON.stringify(
          await fixture.sender.request("chat.history", { sessionKey }, { signal }),
        );
        expect(history).toContain('"sourceTool":"exec"');
        expect(history).not.toContain("OUTPUT_OF_CAROL");
        expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
      },
      {
        carolRole: "administrator",
        invitedScopes: ["operator.admin"],
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);

it.skipIf(process.platform === "win32").for([
  {
    name: "stops the turn reading a result when its requester loses access",
    reset: false,
    lost: true,
  },
  { name: "stops that turn after an automatic reset too", reset: true, lost: true },
  { name: "lets that turn finish while its requester keeps access", reset: true, lost: false },
])("$name", { timeout: 120_000 }, async ({ reset, lost }, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      fixture.providerReplies.reply = (body, response) => {
        if (body.includes("Start the command") && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: "until [ -e finish ]; do sleep 0.05; done; echo Reply to hold-'result'",
            background: true,
          });
        } else {
          reply(body, response);
        }
      };
      const { key: sessionKey } = await fixture.invited.request<{ key: string }>(
        "sessions.create",
        { agentId: "main" },
        { signal },
      );
      const ask = async (who: "sender" | "invited", message: string) => {
        const { runId } = await fixture[who].request<{ runId: string }>(
          "chat.send",
          { sessionKey, message, idempotencyKey: message },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture[who].request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
      };
      const history = async () =>
        JSON.stringify(await fixture.sender.request("chat.history", { sessionKey }, { signal }));
      await ask("invited", "Start the command.");
      const [command] = listRunningSessions();
      assert.isDefined(command?.cwd);
      const finish = path.join(command.cwd, "finish");
      try {
        if (reset) {
          const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
          const past = Date.now() - 48 * 60 * 60_000;
          await patchSessionEntryCore(
            { agentId: "main", sessionKey, storePath },
            () => ({ sessionStartedAt: past, lastInteractionAt: past }),
            { skipMaintenance: true },
          );
          await ask("sender", "Good morning.");
          expect((await loadSessionEntryAsync(sessionKey)).entry?.lifecycleRevision).not.toBe(
            entry?.lifecycleRevision,
          );
        }
        writeFileSync(finish, "");
        await vi.waitFor(() => expect(replies.held("hold-result")).toBe(true), {
          timeout: 30_000,
        });
        if (lost) {
          await setCarolRole(fixture, signal, "guest");
          await until(() => !replies.held("hold-result"), "the turn to be stopped");
        } else {
          replies.release("hold-result");
          await vi.waitFor(async () => expect(await history()).toContain("partial hold-result"), {
            timeout: 10_000,
          });
        }
      } finally {
        rmSync(finish, { force: true });
        replies.release("hold-result");
      }
    },
    {
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      session: { reset: { mode: "idle", idleMinutes: 60 } },
      tools: {
        profile: "minimal",
        alsoAllow: ["exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    },
  );
});

it.skipIf(process.platform === "win32")(
  "withholds only the result of the person who lost access before an automatic reset was checked",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const bodies: string[] = [];
        fixture.providerReplies.reply = (body, response) => {
          bodies.push(body);
          const { input } = JSON.parse(body) as { input: unknown[] };
          const who = /Start the command of ([A-Z]+)/.exec(JSON.stringify(input.at(-1)))?.[1];
          if (who && !body.includes("Generate a concise session title")) {
            writeToolCall(response, "exec", {
              command: `until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_${who}`,
              background: true,
            });
          } else {
            writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
          }
        };
        const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
          { signal },
        );
        const ask = async (who: "sender" | "invited", message: string) => {
          const { runId } = await fixture[who].request<{ runId: string }>(
            "chat.send",
            { sessionKey, message, idempotencyKey: message },
            { signal },
          );
          await vi.waitFor(
            async () =>
              expect(
                await fixture[who].request("agent.wait", { runId, timeoutMs: 1_000 }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 30_000 },
          );
        };
        await ask("invited", "Start the command of CAROL.");
        await ask("sender", "Start the command of ALICE.");
        const commands = listRunningSessions();
        expect(commands).toHaveLength(2);
        const [command] = commands;
        assert.isDefined(command?.cwd);
        const finish = path.join(command.cwd, "finish");
        const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
        const past = Date.now() - 48 * 60 * 60_000;
        await patchSessionEntryCore(
          { agentId: "main", sessionKey, storePath },
          () => ({ sessionStartedAt: past, lastInteractionAt: past }),
          { skipMaintenance: true },
        );
        await ask("sender", "Good morning.");
        const { entry } = await loadSessionEntryAsync(sessionKey);
        assert.isDefined(entry);
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId: entry.sessionId,
              storePath,
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        try {
          writeFileSync(finish, "");
          await vi.waitFor(async () => expect(await results()).toHaveLength(2), {
            timeout: 10_000,
            interval: 10,
          });
          await setCarolRole(fixture, signal, "guest");
          await vi.waitFor(() => expect(bodies.join("\n")).toContain("OUTPUT_OF_ALICE"), {
            timeout: 30_000,
          });
          await vi.waitFor(
            async () =>
              expect(await results()).toEqual([{ state: "cancelled", endCause: "revoked" }]),
            { timeout: 10_000 },
          );
          await ask("sender", "What happened?");
          expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
        } finally {
          rmSync(finish, { force: true });
        }
      },
      {
        carolRole: "administrator",
        invitedScopes: ["operator.admin"],
        session: { reset: { mode: "idle", idleMinutes: 60 } },
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);

const assistantTexts = (events: unknown[]) =>
  events.flatMap((event) => {
    const message = (event as { message?: { role?: string; content?: unknown } }).message;
    return message?.role === "assistant" ? [JSON.stringify(message.content)] : [];
  });

it("keeps a streamed partial when a Stop route cancels the run directly, as a parent cascade does", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const sessionKey = await sharedSession(fixture, signal, "Cancelled directly");
      holdReplies(fixture);
      await startHeld(fixture, signal, "sender", sessionKey, "hold-direct");
      await vi.waitFor(
        () =>
          expect(chatEvents(fixture, "hold-direct")).toContainEqual(
            expect.objectContaining({
              state: "delta",
              message: expect.objectContaining({
                content: [{ type: "text", text: "partial hold-direct" }],
              }),
            }),
          ),
        { timeout: 10_000 },
      );

      const source = getRpcSource("hold-direct");
      assert.isDefined(source);
      expect(requestRpcSourceCancellation(source, createAgentRunDirectAbortError("rpc"))).toBe(
        true,
      );

      await vi.waitFor(
        async () =>
          expect(
            (await historyText(fixture, signal, sessionKey)).split("partial hold-direct").length,
          ).toBe(2),
        { timeout: 10_000 },
      );
      await until(() => getRpcSource("hold-direct") === undefined, "stopped run retired");
      expect(
        (await historyText(fixture, signal, sessionKey)).split("partial hold-direct").length,
      ).toBe(2);
    },
    { maxInvitedAccess: "send" },
  );
});

it("resets during a streaming reply and keeps the partial in the conversation it belonged to", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Reset while streaming");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-reset");
      await until(() => replies.held("hold-reset"), "streaming run");

      await expect(
        fixture.sender.request("sessions.reset", { agentId: "main", key: sessionKey }, { signal }),
      ).resolves.toMatchObject({ ok: true });

      const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
      assert.isDefined(entry);
      const events = await loadTranscriptEvents({
        agentId: "main",
        sessionKey,
        sessionId: entry.sessionId,
        storePath,
      });
      const boundary = events.findIndex((event) => (event as { type?: string }).type === "reset");
      expect(boundary).toBeGreaterThan(-1);
      expect(assistantTexts(events.slice(0, boundary)).join("")).toContain("partial hold-reset");
      expect(assistantTexts(events.slice(boundary)).join("")).not.toContain("partial hold-reset");
      expect(
        chatEvents(fixture, "hold-reset").some(
          (event) => event.stopReason === "aborted-partial-persistence-failed",
        ),
      ).toBe(false);
    },
    { maxInvitedAccess: "send" },
  );
});

it("keeps a streamed partial for a stopped agent RPC run", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Agent RPC Stop");
      await fixture.sender.request(
        "agent",
        {
          agentId: "main",
          sessionKey,
          message: "Reply to hold-agent",
          deliver: false,
          idempotencyKey: "hold-agent",
        },
        { signal },
      );
      await until(() => replies.held("hold-agent"), "streaming agent run");
      await fixture.sender.request(
        "sessions.abort",
        { agentId: "main", key: sessionKey, runId: "hold-agent" },
        { signal },
      );
      await vi.waitFor(
        async () =>
          expect(
            (await historyText(fixture, signal, sessionKey)).split("partial hold-agent").length,
          ).toBe(2),
        { timeout: 10_000 },
      );
      await until(() => getRpcSource("hold-agent") === undefined, "stopped run retired");
      expect(
        (await historyText(fixture, signal, sessionKey)).split("partial hold-agent").length,
      ).toBe(2);
    },
    { maxInvitedAccess: "send" },
  );
});

it("runs the next turn only after the stopped reply's partial is saved", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Next turn after Stop");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-first");
      await until(() => replies.held("hold-first"), "streaming run");
      const enteredGate = createEnteredGate();
      const save = transcriptPersistence.persistAbortedPartial;
      using _ = vi
        .spyOn(transcriptPersistence, "persistAbortedPartial")
        .mockImplementation(async (params) => {
          await enteredGate.hold();
          return await save(params);
        });
      try {
        await fixture.sender.request(
          "chat.abort",
          { agentId: "main", sessionKey, runId: "hold-first" },
          { signal },
        );
        await enteredGate.entered;
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await new Promise((resolve) => {
          setTimeout(resolve, 2_000);
        });
        expect(replies.held("hold-next")).toBe(false);
        enteredGate.release();
        await until(() => replies.held("hold-next"), "next turn streaming");
        const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
        assert.isDefined(entry);
        const rows = (await loadTranscriptEvents({
          agentId: "main",
          sessionKey,
          sessionId: entry.sessionId,
          storePath,
        })) as Array<{ message?: { role?: string; content?: unknown } }>;
        const partial = rows.findIndex((row) => JSON.stringify(row).includes("partial hold-first"));
        const next = rows.findIndex(
          (row) =>
            row.message?.role === "user" &&
            JSON.stringify(row.message.content).includes("Reply to hold-next"),
        );
        expect(partial).toBeGreaterThan(-1);
        expect(next).toBeGreaterThan(partial);
      } finally {
        enteredGate.release();
        replies.release("hold-next");
      }
    },
    { maxInvitedAccess: "send" },
  );
});

it.skipIf(process.platform === "win32").for([
  { name: "arrives once", role: undefined },
  { name: "is held back at a lower role", role: "guest" },
  { name: "is held back at another writer role", role: "creator" },
])("a linked chat sender's result $name", { timeout: 120_000 }, async ({ role }, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      const bodies: string[] = [];
      fixture.providerReplies.reply = (body, response) => {
        bodies.push(body);
        if (body.includes("Start the command") && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: "until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
            background: true,
          });
        } else {
          reply(body, response);
        }
      };
      const { key: sessionKey, sessionId } = await fixture.invited.request<{
        key: string;
        sessionId: string;
      }>("sessions.create", { agentId: "main" }, { signal });
      const { key: other } = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main" },
        { signal },
      );
      await startHeld(fixture, signal, "sender", other, "hold-other-chat");
      await vi.waitFor(() => expect(replies.held("hold-other-chat")).toBe(true), {
        timeout: 30_000,
      });
      const [source] = listRpcSourceEntries();
      assert.isDefined(source);
      const resolveGatewayContext = getGatewayContextResolver(source[1].input);
      const gateway = resolveGatewayContext?.();
      assert.isDefined(gateway);
      replies.release("hold-other-chat");

      const identity = { channelId: "discord", accountId: "default", senderId: "222" };
      await fixture.sender.request(
        "users.linkChannelIdentity",
        { profileId: fixture.carol.id, identity },
        { signal },
      );
      const host = createHostIngressFixture("discord");
      host.replaceGatewayContext(gateway);
      const message = ingressMessage("discord", sessionKey, "222", {
        messageId: `start-as-${role ?? "administrator"}`,
        message: { rawBody: "Start the command." },
      });
      const channelIngress = await host.ingress.resolveStable(
        ingressInput(message, { identity: { authentication: "verified" } }),
      );
      const ctx = host.buildContext({ ...message, channelIngress });
      await withPluginRuntimeGatewayRequestScope(
        { resolveGatewayContext, isWebchatConnect: () => false },
        () =>
          dispatchInboundMessageWithDispatcher({
            ctx,
            cfg: gateway.getRuntimeConfig(),
            dispatcherOptions: { deliver: async () => {} },
          }),
      );
      const [command] = listRunningSessions();
      assert.isDefined(command?.cwd);
      const results = async () =>
        (
          await listSessionPendingInputs({
            agentId: "main",
            sessionKey,
            sessionId,
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          })
        ).items.map(({ state, endCause }) => ({ state, endCause }));
      if (role) {
        await setCarolRole(fixture, signal, role);
      }
      writeFileSync(path.join(command.cwd, "finish"), "");
      const seen = () => bodies.filter((body) => body.includes("OUTPUT_OF_CAROL")).length;
      if (!role) {
        await vi.waitFor(() => expect(seen()).toBe(1), { timeout: 20_000 });
      }
      await vi.waitFor(
        async () => {
          expect(listRunningSessions()).toEqual([]);
          expect((await results()).filter(({ state }) => state !== "cancelled")).toEqual([]);
        },
        { timeout: 20_000 },
      );
      await startHeld(fixture, signal, "sender", sessionKey, "hold-next-turn");
      await vi.waitFor(() => expect(replies.held("hold-next-turn")).toBe(true), {
        timeout: 20_000,
      });
      replies.release("hold-next-turn");
      await expect(
        fixture.sender.request("agent.wait", { runId: "hold-next-turn" }, { signal }),
      ).resolves.toMatchObject({ status: "ok" });
      if (role) {
        expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
      }
    },
    {
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      tools: {
        profile: "minimal",
        alsoAllow: ["exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    },
  );
});

it.skipIf(process.platform === "win32").for([
  { name: "arrives once", edit: undefined, turns: ["primary"] },
  { name: "is held back once read-only", edit: "read-only", cause: "revoked" },
  { name: "runs with a model still allowed", edit: "model", turns: ["fallback"] },
  {
    name: "is held back after a late role edit",
    edit: "read-only",
    waits: true,
    cause: "policy-refused",
  },
  { name: "ends if the role changes on the way", edit: "binding", cause: "revoked" },
  { name: "stays out of a chat reset on the way", edit: "reset", cause: "reset" },
  { name: "keeps to a new invitation's tools", edit: "invited", turns: ["primary", "primary"] },
  {
    name: "keeps to an invitation added later",
    edit: "invited",
    waits: true,
    turns: ["primary", "primary"],
  },
  {
    name: "is held back once the chat is private",
    edit: "private",
    waits: true,
    cause: "policy-refused",
  },
  { name: "arrives once after waiting", waits: true, turns: ["primary"] },
  {
    name: "arrives once after a setting changed",
    edit: "setting",
    waits: true,
    turns: ["primary"],
  },
  { name: "arrives after two failed reads", failedReads: 2, waits: true, turns: ["primary"] },
])(
  "a command result of a signed-in person who went offline $name",
  { timeout: 120_000 },
  async ({ edit, waits, failedReads = 0, turns = [], cause }, { signal }) => {
    const fallbackModelId = "still-allowed";
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const requests: Array<{ model: string; body: string }> = [];
        const replies = holdReplies(fixture);
        const reply = fixture.providerReplies.reply!;
        fixture.providerReplies.reply = (body, response) => {
          const { input, model } = JSON.parse(body) as { input: unknown[]; model: string };
          requests.push({ model, body });
          if (
            JSON.stringify(input.at(-1)).includes("Start the command") &&
            !body.includes("Generate a concise session title")
          ) {
            writeToolCall(response, "exec", {
              command: "until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
              background: true,
            });
          } else if (
            (edit === "invited" || edit === "private") &&
            body.includes("OUTPUT_OF_CAROL") &&
            !body.includes("_RESULT") &&
            !body.includes("Generate a concise session title")
          ) {
            writeToolCall(response, "exec", { command: "echo RAN_'FOR'_RESULT" });
          } else {
            reply(body.includes("OUTPUT_OF_CAROL") ? "" : body, response);
          }
        };
        const creator = edit === "invited" || edit === "private" ? fixture.sender : fixture.invited;
        const { key: sessionKey, sessionId } = await creator.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", visibility: "shared" }, { signal });
        const message = "Start the command.";
        const { runId } = await fixture.invited.request<{ runId: string }>(
          "chat.send",
          { sessionKey, message, idempotencyKey: message },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture.invited.request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
        const [command] = listRunningSessions();
        assert.isDefined(command?.cwd);
        await disconnectGatewayClient(fixture.invited);

        const editRole = async (definition: object) => {
          const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {});
          await fixture.sender.request("config.patch", {
            baseHash: hash,
            raw: JSON.stringify({ gateway: { roles: { definitions: { creator: definition } } } }),
            replacePaths: ["gateway.roles.definitions.creator.scopes"],
          });
        };
        using enqueued = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
        const bind = sessionEventHandoff.captureSessionEventTargetForHost;
        using binding = vi.spyOn(sessionEventHandoff, "captureSessionEventTargetForHost");
        if (edit === "binding" || edit === "reset") {
          binding.mockImplementationOnce(async (...args) => {
            await (edit === "reset"
              ? fixture.sender.request(
                  "sessions.reset",
                  { agentId: "main", key: sessionKey },
                  { signal },
                )
              : setCarolRole(fixture, signal, "guest"));
            return bind(...args);
          });
        }
        const applyEdit = async () => {
          if (edit === "model") {
            await editRole({
              modelPolicy: { allow: [`${fixture.model.providerId}/${fallbackModelId}`] },
            });
          } else if (edit === "setting") {
            const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {});
            await fixture.sender.request("config.patch", {
              baseHash: hash,
              raw: JSON.stringify({ messages: { ackReaction: "eyes" } }),
            });
          } else if (edit === "private") {
            await fixture.sender.request("session.visibility.set", {
              agentId: "main",
              sessionKey,
              visibility: "draft",
            });
          } else if (edit === "read-only") {
            await editRole({ scopes: ["operator.read"] });
          } else if (edit === "invited") {
            await editRole({
              sessions: { others: "invited", maxInvitedAccess: "send", invitedTools: ["process"] },
            });
            await fixture.sender.request("session.members.add", {
              agentId: "main",
              sessionKey,
              identityId: fixture.carol.id,
              access: "send",
            });
          }
        };
        if (waits) {
          await startHeld(fixture, signal, "sender", sessionKey, "hold-chat");
          await vi.waitFor(() => expect(replies.held("hold-chat")).toBe(true), {
            timeout: 20_000,
          });
        } else {
          await applyEdit();
        }
        writeFileSync(path.join(command.cwd, "finish"), "");
        if (edit === "binding" || edit === "reset") {
          await vi.waitFor(() => expect(binding).toHaveBeenCalled(), { timeout: 20_000 });
        }
        if (waits) {
          await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(1), {
            timeout: 20_000,
          });
          await applyEdit();
          failingReads.left = failedReads;
          replies.release("hold-chat");
        }
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        const ranExec = () => requests.some(({ body }) => body.includes("RAN_FOR_RESULT"));
        if (edit === "invited") {
          await denyExecUnlessRan(fixture, ranExec);
        }
        const resultTurns = () =>
          requests
            .filter(
              ({ body }) =>
                body.includes("OUTPUT_OF_CAROL") &&
                !body.includes("Generate a concise session title"),
            )
            .map(
              ({ model }) =>
                ({ [fallbackModelId]: "fallback", [fixture.model.modelId]: "primary" })[model] ??
                model,
            );
        await vi.waitFor(
          async () => {
            expect(listRunningSessions()).toEqual([]);
            expect(enqueued.mock.calls.length + (await results()).length).toBeGreaterThan(0);
            expect((await results()).filter(({ state }) => state !== "cancelled")).toEqual([]);
            await Promise.all(enqueued.mock.results.map(({ value }) => value.settled));
            expect(resultTurns()).toHaveLength(turns.length);
            expect(failingReads.left).toBe(0);
          },
          { timeout: 30_000 },
        );
        expect({
          turns: resultTurns(),
          ranExec: ranExec(),
          results: await results(),
        }).toEqual({
          turns,
          ranExec: false,
          results: cause ? [{ state: "cancelled", endCause: cause }] : [],
        });
      },
      {
        carolRole: "creator",
        fallbackModelId,
        invitedScopes: ["operator.read", "operator.write"],
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);
