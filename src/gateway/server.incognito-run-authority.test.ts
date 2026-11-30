import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

// Carol is a Gateway admin, the only kind of person who can open an Incognito session.
const INCOGNITO_ADMIN: Parameters<typeof withInvitedGuestGateway>[2] = {
  carolRole: "administrator",
  invitedScopes: ["operator.admin"],
  fallbackModelId: "fallback-model",
  tools: {
    profile: "minimal",
    alsoAllow: ["exec"],
    exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: false },
  },
};

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type ProviderCall = { model: string; body: string };

let describeState = () => "";
const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), `${what} ${describeState()}`).toBe(true), {
    timeout: 60_000,
  });

async function startIncognitoRun(fixture: Fixture, signal: AbortSignal, runId: string) {
  describeState = () =>
    JSON.stringify({
      requests: fixture.providerRequests.map((body) => body.slice(-300)),
      events: fixture.events.invited
        .filter(({ event }) => event === "chat" || event === "agent")
        .map(({ payload }) => JSON.stringify(payload).slice(0, 300)),
    });
  const { key } = await fixture.invited.request<{ key: string }>(
    "sessions.create",
    { agentId: "main", incognito: true },
    { signal },
  );
  await fixture.invited.request(
    "chat.send",
    { agentId: "main", sessionKey: key, message: `RUN ${runId}`, idempotencyKey: runId },
    { signal },
  );
  return key;
}

/**
 * Holds the turn's first model call. On release it asks for one exec call; the primary model
 * then fails, so the reply needs the fallback model. Every step after the hold retains the
 * run's authority again (exec spawn, model fallback).
 */
async function scriptExecThenFallback(fixture: Fixture, runId: string) {
  // Model fallback is the proof here; retry pacing has its own coverage.
  await fixture.state.writeText(
    "agents/main/agent/settings.json",
    JSON.stringify({ retry: { provider: { maxRetries: 0 } } }),
  );
  const release = createDeferred<void>();
  const calls: ProviderCall[] = [];
  const closed: string[] = [];
  fixture.providerReplies.reply = (body: string, response: ServerResponse) => {
    if (!body.includes(`RUN ${runId}`) || body.includes("Generate a concise session title")) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    const { model } = JSON.parse(body) as { model: string };
    calls.push({ model, body });
    if (!body.includes("function_call_output")) {
      response.on("close", () => {
        if (!response.writableEnded) {
          closed.push(model);
        }
      });
      void release.promise.then(() =>
        writeToolCall(response, "exec", { command: "printf spawn-proof" }),
      );
      return;
    }
    if (model !== "fallback-model") {
      const error = { message: "Rate limit exceeded", type: "rate_limit_exceeded" };
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { ...error, code: error.type } }));
      return;
    }
    writeOpenAiResponsesText(response, {
      text: "Finished on the fallback model.",
      messageId: "fallback-reply",
      responseId: "fallback-response",
    });
  };
  return { release: () => release.resolve(), calls, closed };
}

type ChatEvent = { runId?: string; state?: string };
const chatStates = (fixture: Fixture, runId: string) =>
  fixture.events.invited.flatMap(({ event, payload }) => {
    const chat: ChatEvent | undefined = event === "chat" ? (payload as ChatEvent) : undefined;
    return chat?.runId === runId ? [chat.state] : [];
  });

it("finishes a started Incognito turn after a role-definition edit and refuses the next message", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const runId = "incognito-role-edit";
      const script = await scriptExecThenFallback(fixture, runId);
      const sessionKey = await startIncognitoRun(fixture, signal, runId);
      await until(() => script.calls.length === 1, "held first model call");

      // A config edit is not a permission writer: it applies to the next request only.
      const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {}, { signal });
      await fixture.sender.request(
        "config.patch",
        {
          baseHash: hash,
          raw: JSON.stringify({
            gateway: { roles: { definitions: { administrator: { agents: ["other"] } } } },
          }),
        },
        { signal },
      );
      script.release();

      await until(() => chatStates(fixture, runId).includes("final"), "run final");
      expect(chatStates(fixture, runId)).not.toContain("error");
      const fallbackCall = script.calls.find((call) => call.model === "fallback-model");
      expect(fallbackCall?.body).toContain("spawn-proof");

      await expect(
        fixture.invited.request(
          "chat.send",
          { agentId: "main", sessionKey, message: "after edit", idempotencyKey: "after-edit" },
          { signal },
        ),
      ).rejects.toThrow();
    },
    INCOGNITO_ADMIN,
  );
}, 240_000);

it("stops a running Incognito turn when users.setRole removes its starter's access", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const runId = "incognito-role-loss";
      const script = await scriptExecThenFallback(fixture, runId);
      await startIncognitoRun(fixture, signal, runId);
      await until(() => script.calls.length === 1, "held first model call");

      await fixture.sender.request(
        "users.setRole",
        { profileId: fixture.carol.id, role: "guest" },
        { signal },
      );
      await until(() => script.closed.length === 1, "stopped model stream");
      script.release();
      // The stopped turn never reaches its exec call or the fallback model.
      expect(script.calls).toHaveLength(1);
    },
    INCOGNITO_ADMIN,
  );
}, 240_000);
