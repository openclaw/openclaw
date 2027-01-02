import { setTimeout as sleep } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createAgentHarnessCompletionScope } from "../agents/agent-harness-completion-scope.js";
import { listSessionPendingInputs } from "../config/sessions/session-accessor.pending-inputs.js";
import {
  captureAgentHarnessCompletionCustody,
  deliverAgentHarnessCompletion,
  registerAgentHarnessCompletion,
} from "../plugin-sdk/agent-harness-completion.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { tryBeginGatewayRootWorkAdmission } from "../process/gateway-work-admission.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../state/openclaw-agent-pending-inputs-schema.js";
import {
  capturedGatewayClient,
  capturedGatewayContext,
  generatedMediaGateway,
} from "./generated-media-gateway.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";

type Gateway = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const childResult = "NATIVE_RESULT_51c4";
const answer = "The native helper is done.";

async function finishedNativeHelper(
  client: Gateway["sender"],
  sessionKey: string,
  signal: AbortSignal,
) {
  await client.request("test-media.context", {}, { signal });
  const resolveGatewayContext = capturedGatewayContext();
  const context = expectDefined(resolveGatewayContext?.(), "Expected the live Gateway");
  const requester = capturedGatewayClient();
  const starter = expectDefined(
    await prepareGatewayOperatorRunAuthority({ client: requester, context, sourceAuthority: null }),
    "Expected the requester's rights",
  );
  const scope = createAgentHarnessCompletionScope({
    requesterSessionKey: sessionKey,
    gatewayContextResolver: resolveGatewayContext,
  });
  const root = expectDefined(tryBeginGatewayRootWorkAdmission("test:native-result"), "root work");
  const custody = expectDefined(
    await root.run(() =>
      withPluginRuntimeGatewayRequestScope(
        {
          client: {
            ...requester,
            internal: { ...requester.internal, operatorRunAuthority: starter.authority },
          },
          context,
          resolveGatewayContext,
          isWebchatConnect: () => false,
        },
        () => captureAgentHarnessCompletionCustody(scope),
      ),
    ),
    "Expected native completion custody",
  );
  custody.settleExecution();
  starter.release();
  root.release();
  const deliver = (turn = "") =>
    deliverAgentHarnessCompletion({
      scope,
      completionCustody: custody,
      childSessionKey: `native-child:${sessionKey}`,
      childSessionId: "native-child",
      announceId: `native-result:${sessionKey}${turn}`,
      status: "succeeded",
      result: childResult,
      isSourceSessionAdmissionAllowed: () => custody.isCurrent(),
    });
  return {
    deliver,
    register: (retired: (outcome: string) => void) =>
      registerAgentHarnessCompletion<string>({
        scope,
        assignmentId: "native-child",
        isCurrent: () => true,
        readiness: () => "ready",
        observeConsumption: async () => false,
        deliver: (_completion, assertCurrent) => {
          assertCurrent();
          return deliver();
        },
        retire: async (outcome) => retired(outcome),
        settleExecution: () => {},
        onError: (error) => {
          throw error;
        },
      }),
    [Symbol.dispose]: () => custody.release(),
  };
}

it.for([
  { chat: "is idle", change: "none", reads: 1, notices: 0 },
  { chat: "no longer admits the person who asked", change: "removed", reads: 0, notices: 1 },
  { chat: "is reset while the result waits", change: "reset", reads: 0, notices: 0 },
] as const)(
  "a native helper's result when its chat $chat",
  { timeout: 180_000 },
  async ({ change, reads, notices }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, invited, carol, providerReplies, providerRequests }) => {
        const { key } = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Native helper", visibility: "shared" },
          { signal },
        );
        const target = { agentId: "main", sessionKey: key };
        const member = { ...target, identityId: carol.id };
        await sender.request("session.members.add", { ...member, access: "send" }, { signal });
        const busy = createDeferred();
        const release = createDeferred();
        let sequence = 0;
        providerReplies.reply = (body, response) => {
          const id = `native-${++sequence}`;
          const say = (text: string) =>
            writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
          if (body.includes(childResult)) {
            say(answer);
          } else if (body.includes("Keep working.")) {
            busy.resolve();
            void release.promise.then(() => response.destroyed || say("Working."));
          } else {
            say("Native helper");
          }
        };
        using helper = await finishedNativeHelper(invited, key, signal);
        const read = () => providerRequests.filter((body) => body.includes(childResult)).length;
        if (change === "removed") {
          await sender.request("session.members.remove", member, { signal });
        }
        if (change === "reset") {
          await sender.request(
            "chat.send",
            { ...target, message: "Keep working.", idempotencyKey: "busy" },
            { signal },
          );
          await withinTest(busy.promise, signal);
        }
        const delivery = helper.deliver();
        if (change === "reset") {
          await vi.waitFor(async () => {
            const { entry, storePath } = await loadSessionEntryAsync(key, { agentId: "main" });
            const waiting = await listSessionPendingInputs({
              ...target,
              storePath,
              sessionId: expectDefined(entry, "busy chat").sessionId,
            });
            expect(waiting.total).toBe(1);
          });
          await sender.request("sessions.reset", { key }, { signal });
          release.resolve();
        }
        expect(await withinTest(delivery, signal)).toEqual({ delivered: true, path: "direct" });
        const history = () =>
          sender.request<{
            messages: unknown[];
            pendingInputs?: { items: { state: string; message: unknown }[] };
          }>("chat.history", target, { signal });
        const shows = async () => {
          const { messages, pendingInputs } = await history();
          expect(JSON.stringify(messages).split(answer)).toHaveLength(reads + 1);
          expect(JSON.stringify(messages)).not.toContain("has stopped retrying");
          expect(pendingInputs?.items ?? []).toEqual(
            Array.from({ length: notices }, () =>
              expect.objectContaining({
                state: "cancelled",
                message: expect.objectContaining({
                  content: [],
                  provenance: { kind: "internal_system", sourceTool: "exec" },
                }),
              }),
            ),
          );
        };
        await vi.waitFor(shows, { timeout: 20_000 });
        if (change !== "reset") {
          expect(await helper.deliver()).toMatchObject({ delivered: true });
        }
        await sleep(5_000, undefined, { signal });
        expect(read()).toBe(reads);
        await shows();
      },
      { ...generatedMediaGateway, maxInvitedAccess: "send" },
    );
  },
);

async function openHelperChat(fixture: Gateway, signal: AbortSignal) {
  const { key } = await fixture.sender.request<{ key: string }>(
    "sessions.create",
    { agentId: "main", label: "Native helper", visibility: "shared" },
    { signal },
  );
  const target = { agentId: "main", sessionKey: key };
  await fixture.sender.request(
    "session.members.add",
    { ...target, identityId: fixture.carol.id, access: "send" },
    { signal },
  );
  const busy = createDeferred();
  const release = createDeferred();
  let sequence = 0;
  fixture.providerReplies.reply = (body, response) => {
    const id = `native-${++sequence}`;
    const say = (text: string) =>
      writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
    if (body.includes(childResult)) {
      say(answer);
    } else if (body.includes("Keep working.")) {
      busy.resolve();
      void release.promise.then(() => response.destroyed || say("Working."));
    } else {
      say("Native helper");
    }
  };
  const scope = async () => {
    const { entry, storePath } = await loadSessionEntryAsync(key, { agentId: "main" });
    return { ...target, storePath, sessionId: expectDefined(entry, "helper chat").sessionId };
  };
  const send = (message: string, idempotencyKey = message) =>
    fixture.sender.request("chat.send", { ...target, message, idempotencyKey }, { signal });
  const seen = (text: string) =>
    vi.waitFor(
      () => expect(fixture.providerRequests.some((body) => body.includes(text))).toBe(true),
      { timeout: 20_000 },
    );
  const states = async () =>
    (await listSessionPendingInputs(await scope())).items.map(({ state }) => state);
  return {
    key,
    release,
    scope,
    send,
    seen,
    states,
    async keepBusy() {
      await send("Keep working.");
      await withinTest(busy.promise, signal);
    },
    async saved() {
      await vi.waitFor(async () => expect(await states()).toHaveLength(1), { timeout: 20_000 });
    },
    async timesRead() {
      await sleep(8_000, undefined, { signal });
      for (const message of ["Anything else?", "And now?"]) {
        await send(message);
        await seen(message);
        await sleep(2_000, undefined, { signal });
      }
      const last = expectDefined(
        fixture.providerRequests.findLast((body) => body.includes("And now?")),
        "the later turn",
      );
      return last.split(childResult).length - 1;
    },
  };
}

it.for([
  { event: "Codex gives the parent the same result", change: "receipt", reads: 1, left: [] },
  { event: "the user presses Stop", change: "stop", reads: 0, left: ["cancelled"] },
  { event: "a restarted plugin hands it over again", change: "again", reads: 1, left: [] },
] as const)(
  "a saved native result is read $reads times when $event",
  { timeout: 180_000 },
  async ({ change, reads, left }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const chat = await openHelperChat(fixture, signal);
        using helper = await finishedNativeHelper(fixture.invited, chat.key, signal);
        await chat.keepBusy();
        const completion = helper.register(() => {});
        const deliveries: Promise<unknown>[] = [completion.complete("done")];
        await chat.saved();
        if (change === "receipt") {
          if (!completion.isConsumed()) {
            completion.consume();
          }
        } else if (change === "stop") {
          await fixture.sender.request(
            "sessions.abort",
            { key: chat.key, clearQueued: true },
            { signal },
          );
        } else {
          deliveries.push(helper.deliver());
        }
        chat.release.resolve();
        await withinTest(Promise.all(deliveries), signal);
        expect(await chat.timesRead()).toBe(reads);
        expect(await chat.states()).toEqual(left);
        completion.release();
      },
      { ...generatedMediaGateway, maxInvitedAccess: "send" },
    );
  },
);

it.for([
  { before: "saved the result and stopped before the plugin knew", change: "saved" },
  { before: "was v2026.12.24 and its parent had read the result", change: "old-read" },
  { before: "was v2026.12.24 and its parent hadn't read the result yet", change: "old-unread" },
] as const)(
  "a native result handed over again after a restart is read once when the Gateway $before",
  { timeout: 180_000 },
  async ({ change }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const chat = await openHelperChat(fixture, signal);
        const oldRunId = `announce:native-result:${chat.key}`;
        if (change === "saved") {
          using helper = await finishedNativeHelper(fixture.invited, chat.key, signal);
          await chat.keepBusy();
          void helper.deliver().catch(() => {});
          await chat.saved();
          await fixture.restart(async () => chat.release.resolve());
        } else if (change === "old-read") {
          await chat.send(childResult, oldRunId);
          await chat.seen(childResult);
          await sleep(2_000, undefined, { signal });
          await fixture.restart();
        } else {
          await chat.send("Hello");
          await chat.seen("Hello");
          await sleep(2_000, undefined, { signal });
          const { sessionId } = await chat.scope();
          await fixture.restart(async () => {
            const message = {
              role: "user",
              content: childResult,
              timestamp: 2,
              idempotencyKey: `${oldRunId}:user`,
              provenance: {
                kind: "inter_session",
                sourceTool: "agent_harness_completion",
                sourceSessionKey: `native-child:${chat.key}`,
              },
            };
            const { db } = openOpenClawAgentDatabase({ agentId: "main" });
            ensureSessionPendingInputsSchema(db);
            db.prepare(
              `INSERT INTO session_pending_inputs (
                input_id, session_key, session_id, idempotency_key, run_id, request_hash,
                message_json, lifecycle_generation, state, accepted_at, consumed_event_id
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)`,
            ).run(
              "old-input",
              chat.key,
              sessionId,
              message.idempotencyKey,
              oldRunId,
              "request:old",
              JSON.stringify(message),
              "old-generation",
              2,
            );
          });
        }
        using restored = await finishedNativeHelper(fixture.invited, chat.key, signal);
        expect(await withinTest(restored.deliver(), signal)).toEqual({
          delivered: true,
          path: "direct",
        });
        expect(await chat.timesRead()).toBe(1);
        expect(await chat.states()).toEqual(change === "old-unread" ? ["cancelled"] : []);
      },
      { ...generatedMediaGateway, maxInvitedAccess: "send" },
    );
  },
);
