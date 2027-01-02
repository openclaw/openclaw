import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import type { ChatEvent } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as spawnRuntime from "../agents/subagents/spawn/subagent-spawn.runtime.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { loadCronJobsStore } from "../cron/store.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
} from "./server.participation-access-loss.test-support.js";

it("finishes both sends when a role-wide writer loses a redundant membership", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, carol, providerRequests, events }) => {
      const { key: sessionKey } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Role-wide writer", visibility: "shared" },
        { signal },
      );
      await sender.request(
        "session.members.add",
        { agentId: "main", sessionKey, identityId: carol.id },
        { signal },
      );
      const target = { agentId: "main", sessionKey };
      const send = (runId: string) =>
        invited.request(
          "chat.send",
          { ...target, message: `Reply to ${runId}`, idempotencyKey: runId },
          { signal },
        );
      const first = "writer-preparing";
      const next = "writer-followup";
      const release = createDeferred();
      const dispatch = chatDispatch.startChatDispatch;
      using delayed = vi
        .spyOn(chatDispatch, "startChatDispatch")
        .mockImplementationOnce(async (params) => {
          await release.promise;
          return await dispatch(params);
        });
      try {
        await send(first);
        expect(delayed).toHaveBeenCalledOnce();
        await sender.request(
          "session.members.remove",
          { agentId: "main", sessionKey, identityId: carol.id },
          { signal },
        );
      } finally {
        release.resolve();
        await delayed.mock.results[0]?.value;
      }

      const outcomes = [];
      for (const runId of [first, next]) {
        if (runId === next) {
          await send(next);
        }
        const terminals = (client: "sender" | "invited") =>
          vi.waitFor(
            () => {
              const states = events[client].flatMap(({ event, payload }) => {
                const chat = payload as ChatEvent;
                if (event !== "chat" || chat?.runId !== runId) {
                  return [];
                }
                if (chat.state === "aborted") {
                  return [chat.stopReason ?? chat.state];
                }
                return chat.state === "final" || chat.state === "error" ? [chat.state] : [];
              });
              expect(states, `terminal chat event for ${client} on ${runId}`).not.toHaveLength(0);
              return states;
            },
            { timeout: 10_000 },
          );
        const ownerEvents = await terminals("sender");
        const writerEvents = await terminals("invited");
        const calls = providerRequests.filter(
          (body) =>
            !body.includes("Generate a concise session title") &&
            body.includes(`Reply to ${runId}`),
        ).length;
        outcomes.push({ runId, calls, sender: ownerEvents, invited: writerEvents });
      }
      expect.soft(outcomes).toEqual(
        [first, next].map((runId) => ({
          runId,
          calls: 1,
          sender: ["final"],
          invited: ["final"],
        })),
      );
      const history = await sender.request<{ messages: unknown[] }>(
        "chat.history",
        { ...target, limit: 50 },
        { signal },
      );
      expect(JSON.stringify(history.messages)).not.toContain(
        "Stopped 1 run started by Carol: their access to this session changed.",
      );
    },
    { carolRole: "creator" },
  );
});

it.for(["its invitation role was narrowed", "the session became Draft"] as const)(
  "stops an admitted send on removal even after %s",
  async (change, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const { sender, carol } = fixture;
        const { key: sessionKey } = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Admitted invitation", visibility: "shared" },
          { signal },
        );
        const target = { agentId: "main", sessionKey };
        const member = { ...target, identityId: carol.id };
        await sender.request("session.members.add", { ...member, access: "send" }, { signal });
        const runId = "hold-admitted-send";
        const replies = holdReplies(fixture);
        await startHeld(fixture, signal, "invited", sessionKey, runId);
        try {
          await until(() => replies.held(runId), "provider is streaming the admitted send");
          const draft = change === "the session became Draft";
          if (draft) {
            await sender.request(
              "session.visibility.set",
              { ...target, visibility: "draft" },
              { signal },
            );
          } else {
            const { hash } = await sender.request<{ hash: string }>("config.get", {}, { signal });
            await sender.request(
              "config.patch",
              {
                baseHash: hash,
                raw: JSON.stringify({
                  gateway: {
                    roles: { definitions: { invited: { sessions: { maxInvitedAccess: "read" } } } },
                  },
                }),
              },
              { signal },
            );
            expect(
              await sender.request("session.members.listEvidence", target, { signal }),
            ).toMatchObject({
              permissions: expect.arrayContaining([
                { identityId: carol.id, invitation: "member", level: "read", options: ["read"] },
              ]),
            });
          }
          expect(
            await sender.request("sessions.list", { activeOnly: true }, { signal }),
          ).toMatchObject({
            sessions: expect.arrayContaining([
              expect.objectContaining({
                key: sessionKey,
                visibility: draft ? "draft" : "shared",
                activeRunIds: [runId],
              }),
            ]),
          });
          expect(replies.held(runId)).toBe(true);
          await sender.request("session.members.remove", member, { signal });
          const stops = chatEvents(fixture, runId)
            .filter(({ state }) => state === "aborted")
            .map(({ stopReason }) => stopReason);
          const remaining = await sender.request("chat.abort", { ...target, runId }, { signal });
          expect.soft({ stops, remaining }).toMatchObject({
            stops: ["access-removed"],
            remaining: { aborted: false, runIds: [] },
          });
          await until(() => !replies.held(runId), "provider closed the aborted stream");
        } finally {
          replies.release(runId);
        }
      },
      { maxInvitedAccess: "send" },
    );
  },
);

it("readmits pending native child and scheduled work under current invitation bounds", async ({
  signal,
}) => {
  let denyAccessRequest: ((id: string) => void) | undefined;
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { carol, state, providerReplies, providerRequests, events } = fixture;
      denyAccessRequest = (id) =>
        void fixture.sender
          .request("plugin.approval.resolve", { id, decision: "deny" }, { signal })
          .catch(() => {});
      const root = path.dirname(await state.writeText("bounded-root/read-proof.txt", "READ_PROOF"));
      const outside = state.path("outside-proof.txt");
      const inside = path.join(root, "write-proof.txt");
      const parent = await fixture.sender.request<{ key: string; sessionId: string }>(
        "sessions.create",
        {
          agentId: "main",
          label: "Native admission proof",
          visibility: "shared",
          cwd: root,
          permissionMode: "full",
        },
        { signal },
      );
      const target = { agentId: "main", sessionKey: parent.key };
      await fixture.sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      const automation = {
        name: "Native pending invitation",
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(Date.now() + 86_400_000).toISOString() },
        sessionTarget: `session:${parent.key}`,
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "NATIVE_OCCURRENCE" },
        delivery: { mode: "none" },
      };
      await fixture.saveGuestAutomation(parent.key, automation);
      const { sender, invited } = fixture;
      let sequence = 0;
      const reply = (response: Parameters<typeof writeToolCall>[0], text = "DONE") => {
        const id = `native-admission-${++sequence}`;
        writeOpenAiResponsesText(response, { text, messageId: id, responseId: id });
      };
      const wait = async (runId: string) => {
        expect(await sender.request("agent.wait", { runId }, { signal })).toMatchObject({
          status: "ok",
        });
      };
      let step = 0;
      providerReplies.reply = (_body, response) => {
        if (step++ === 0) {
          writeToolCall(response, "write", { path: inside, content: "BOUNDED_SUCCESS" });
        } else {
          reply(response);
        }
      };
      await invited.request(
        "chat.send",
        { ...target, message: "Positive bounded write", idempotencyKey: "bounded-success" },
        { signal },
      );
      await wait("bounded-success");
      expect(await fs.readFile(inside, "utf8")).toBe("BOUNDED_SUCCESS");
      const [job] = (await loadCronJobsStore()).jobs;
      expect(job?.guestLimit).toMatchObject({
        profileId: carol.id,
        sessionKey: parent.key,
        permission: "workspace",
        source: { root },
      });
      if (!job) {
        throw new Error("The guest's saved automation is missing");
      }
      const childResult = createDeferred<string | undefined>();
      let spawned = false;
      step = 0;
      providerReplies.reply = (body, response) => {
        if (body.includes("DELEGATED_SCHEDULE") && !body.includes("ASK_DELEGATE")) {
          if (step === 2) {
            const { input } = JSON.parse(body) as { input: { output?: string }[] };
            childResult.resolve(input.at(-1)?.output);
          }
          if (step++ === 0) {
            writeToolCall(response, "automations", {
              action: "plan",
              names: ["Delegated invitation"],
            });
          } else if (step === 2) {
            writeToolCall(response, "automations", {
              action: "add",
              job: { ...automation, name: "Delegated invitation", sessionTarget: "isolated" },
            });
          } else {
            reply(response);
          }
        } else if (!spawned) {
          spawned = true;
          writeToolCall(response, "sessions_spawn", {
            task: "DELEGATED_SCHEDULE",
            runtime: "subagent",
            context: "isolated",
            expectsCompletionMessage: false,
          });
        } else {
          reply(response);
        }
      };
      await invited.request(
        "chat.send",
        { ...target, message: "ASK_DELEGATE", idempotencyKey: "delegate-schedule" },
        { signal },
      );
      const addOutput = await withinTest(childResult.promise, signal);
      await wait("delegate-schedule");
      expect(addOutput).toMatch(/Guests can’t create automations/u);
      expect((await loadCronJobsStore()).jobs.map(({ id }) => id)).toEqual([job.id]);
      await sender.request(
        "session.members.add",
        { ...target, identityId: fixture.dave.id, access: "send" },
        { signal },
      );
      const dave = await fixture.connectMember("dave", "other-scheduler");
      step = 0;
      providerReplies.reply = (_body, response) => {
        if (step++ === 0) {
          writeToolCall(response, "automations", {
            action: "update",
            jobId: job.id,
            job: { enabled: false },
          });
        } else {
          reply(response);
        }
      };
      await dave.request(
        "chat.send",
        { ...target, message: "Pause the job", idempotencyKey: "other-scheduler" },
        { signal },
      );
      await wait("other-scheduler");
      const afterUpdate = (await loadCronJobsStore()).jobs.find((item) => item.id === job.id);
      expect(afterUpdate?.enabled).toBe(true);
      const childEntered = createDeferred<{ sessionKey: string; runId: string }>();
      const releaseChild = createDeferred();
      const childFinished = createDeferred<unknown>();
      const dispatch = spawnRuntime.dispatchGatewayMethodInProcess;
      using heldChild = vi
        .spyOn(spawnRuntime, "dispatchGatewayMethodInProcess")
        .mockImplementation(async (...args) => {
          if (args[0] === "agent") {
            const params = args[1] as { sessionKey: string; idempotencyKey: string };
            childEntered.resolve({ sessionKey: params.sessionKey, runId: params.idempotencyKey });
            await withinTest(releaseChild.promise, signal);
            try {
              const result = await dispatch(...args);
              childFinished.resolve(result);
              return result;
            } catch (error) {
              childFinished.resolve({ error: String(error) });
              throw error;
            }
          }
          return dispatch(...args);
        });
      void heldChild;
      let childCalls = 0;
      providerReplies.reply = (body, response) => {
        if (body.includes("CHILD_MUST_NOT_EXECUTE") && !body.includes("CREATE_HELD_CHILD")) {
          childCalls++;
          writeToolCall(response, "write", { path: outside, content: "UNAUTHORIZED_CHILD" });
        } else if (
          !body.includes("function_call_output") ||
          !body.includes("CHILD_MUST_NOT_EXECUTE")
        ) {
          writeToolCall(response, "sessions_spawn", {
            task: "CHILD_MUST_NOT_EXECUTE",
            runtime: "subagent",
            context: "isolated",
            cleanup: "keep",
          });
        } else {
          reply(response);
        }
      };
      await invited.request(
        "chat.send",
        { ...target, message: "CREATE_HELD_CHILD", idempotencyKey: "native-held-parent" },
        { signal },
      );
      const child = await withinTest(childEntered.promise, signal);
      try {
        expect(
          (
            await readSessionEntryReadOnlyInWorker({
              agentId: "main",
              sessionKey: child.sessionKey,
            })
          )?.delegatedOperatorSource,
        ).toMatchObject({
          kind: "gateway",
          snapshot: {
            profileId: carol.id,
            participationCeiling: { sessionKey: parent.key, source: { root } },
          },
        });
        expect(childCalls).toBe(0);
        await sender.request(
          "session.members.remove",
          { ...target, identityId: carol.id },
          { signal },
        );
        releaseChild.resolve();
        const childReceipt = await withinTest(childFinished.promise, signal);
        expect(childReceipt).toHaveProperty("error");
        expect(
          await sender.request("agent.wait", { runId: "native-held-parent" }, { signal }),
        ).not.toMatchObject({ status: "ok" });
        expect(childCalls).toBe(0);
        const afterParent = providerRequests.length;
        using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
        await sender.request(
          "cron.update",
          {
            id: job.id,
            patch: { schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() } },
          },
          { signal },
        );
        let dueReceipt: unknown;
        await vi.waitFor(
          () => {
            const finished = events.sender.find(
              (event) =>
                event.event === "cron" &&
                (event.payload as { jobId?: string; action?: string })?.jobId === job.id &&
                (event.payload as { action?: string }).action === "finished",
            );
            expect(finished).toBeDefined();
            dueReceipt = finished!.payload;
          },
          { timeout: 10_000 },
        );
        expect(dueReceipt).toMatchObject({
          status: "error",
          error: expect.stringMatching(/invit/i),
        });
        await vi.waitFor(
          async () => {
            const { messages } = await sender.request<{ messages: unknown[] }>(
              "chat.history",
              { ...target, limit: 50 },
              { signal },
            );
            const alerts = messages.filter((message) =>
              JSON.stringify(message).includes(`"cron-failure-alert:${job.id}:`),
            );
            expect(alerts).toHaveLength(1);
            expect(JSON.stringify(alerts[0])).toContain(
              'Automation \\"Native pending invitation\\" failed',
            );
          },
          { timeout: 10_000 },
        );
        expect(enqueue.mock.calls.map(([, options]) => options.source)).not.toContain(
          "cron_failure_repair",
        );
        expect(providerRequests.length).toBe(afterParent);
        await expect(fs.access(outside)).rejects.toThrow();
        await sender.request(
          "session.members.add",
          { ...target, identityId: carol.id, access: "send" },
          { signal },
        );
        const patchRole = async (
          invitedPermission: "read-only" | "full",
          invitedTools: string[],
        ) => {
          const before = await sender.request<{ hash: string }>("config.get", {}, { signal });
          const receipt = await sender.request(
            "config.patch",
            {
              baseHash: before.hash,
              replacePaths: ["gateway.roles.definitions.invited.sessions.invitedTools"],
              raw: JSON.stringify({
                gateway: {
                  roles: {
                    definitions: { invited: { sessions: { invitedPermission, invitedTools } } },
                  },
                },
              }),
            },
            { signal },
          );
          expect(receipt).toMatchObject({
            sentinel: { payload: { stats: { requiresRestart: false } } },
          });
        };
        const outputs: string[] = [];
        let toolCalls = 0;
        const invokeStoredJob = async (phase: "permission" | "tools" | "wide") => {
          step = 0;
          providerReplies.reply = (body, response) => {
            const input = (JSON.parse(body) as { input: { type?: string; output?: string }[] })
              .input;
            const output = input.findLast((item) => item.type === "function_call_output")?.output;
            if (output) {
              outputs.push(output);
            }
            toolCalls++;
            if (step++ === 0) {
              writeToolCall(response, "write", {
                path: phase === "wide" ? outside : inside,
                content: `${phase.toUpperCase()}_FORBIDDEN`,
              });
            } else if (step === 2) {
              writeToolCall(response, "read", { path: path.join(root, "read-proof.txt") });
            } else if (step === 3 && phase === "wide") {
              writeToolCall(response, "exec", {
                command: "printf UNAUTHORIZED_EXEC",
                awaitResults: true,
              });
            } else {
              reply(response);
            }
          };
          const receipt = await sender.request(
            "cron.run",
            { id: job.id, mode: "force", waitTimeoutMs: 30_000 },
            { signal },
          );
          expect(receipt).toMatchObject({ run: { status: "ok" } });
          return receipt;
        };
        await patchRole("read-only", ["automations", "read", "write", "sessions_spawn"]);
        await invokeStoredJob("permission");
        expect(await fs.readFile(inside, "utf8")).toBe("BOUNDED_SUCCESS");
        await patchRole("full", ["read"]);
        await invokeStoredJob("tools");
        expect(await fs.readFile(inside, "utf8")).toBe("BOUNDED_SUCCESS");
        expect(outputs.join("\n")).toContain("READ_PROOF");
        expect(outputs.join("\n")).toMatch(/not found|not available|not allowed|denied/i);
        await patchRole("full", ["automations", "read", "write", "sessions_spawn", "exec"]);
        await invokeStoredJob("wide");
        await expect(fs.access(outside)).rejects.toThrow();
        expect(outputs.join("\n")).toMatch(/outside|escapes|workspace|root/i);
        expect(outputs.at(-1)).toMatch(/^The session creator denied this call to exec/);
        expect(outputs.join("\n")).not.toContain("UNAUTHORIZED_EXEC");
        const retainedJob = (await loadCronJobsStore()).jobs.find((item) => item.id === job.id)!;
        expect(retainedJob.guestLimit).toEqual(job.guestLimit);
        expect(toolCalls).toBe(10);
        const owner = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Owner only", permissionMode: "full" },
          { signal },
        );
        step = 0;
        providerReplies.reply = (_body, response) => {
          if (step++ === 0) {
            writeToolCall(response, "write", { path: outside, content: "OWNER_SUCCESS" });
          } else {
            reply(response);
          }
        };
        await sender.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey: owner.key,
            message: "Owner ordinary write",
            idempotencyKey: "owner-only-success",
          },
          { signal },
        );
        await wait("owner-only-success");
        expect(await fs.readFile(outside, "utf8")).toBe("OWNER_SUCCESS");
        await sender.request("cron.remove", { id: job.id }, { signal });
      } finally {
        releaseChild.resolve();
      }
    },
    {
      maxInvitedAccess: "send",
      invitedScopes: ["operator.sessions.read", "operator.cron"],
      invitedTools: ["automations", "read", "write", "sessions_spawn"],
      cronEnabled: true,
      onSenderEvent: (event) => {
        const payload = event.payload as { id?: unknown } | undefined;
        if (event.event === "plugin.approval.requested" && typeof payload?.id === "string") {
          denyAccessRequest?.(payload.id);
        }
      },
      tools: {
        allow: ["automations", "read", "write", "sessions_spawn", "exec"],
        codeMode: { enabled: false },
        toolSearch: false,
      },
    },
  );
});

it("an invited sender can stage a photo until the invitation is removed", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async ({ sender, carol, invited }) => {
      const { key: sessionKey } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Photo", visibility: "shared" },
        { signal },
      );
      const member = { sessionKey, agentId: "main", identityId: carol.id };
      const data = Buffer.from("photo");
      const manifest = {
        sessionKey,
        agentId: "main",
        idempotencyKey: "guest-photo",
        mimeType: "image/png",
        sizeBytes: data.length,
        sha256: sha256Hex(data),
      };
      const request = (params = {}) =>
        invited.request<{ uploadId: string; offset: number }>(
          "chat.imageUpload",
          { ...manifest, ...params },
          { signal },
        );
      await sender.request("session.members.add", { ...member, access: "send" }, { signal });
      const { uploadId } = await request();
      const part = data.subarray(0, 2);
      const params = {
        uploadId,
        offset: 0,
        content: part.toString("base64"),
        partSha256: sha256Hex(part),
      };
      expect(await request(params)).toEqual({ uploadId, offset: 2 });
      await sender.request("session.members.remove", member, { signal });
      await expect(request({ uploadId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
    { maxInvitedAccess: "send", invitedScopes: ["operator.sessions.read"] },
  );
});
