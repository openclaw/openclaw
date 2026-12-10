import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { clearMcpOAuthCredentials } from "../agents/mcp-oauth.js";
import { writeConfigFile } from "../config/config.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { whenAdmittedWizardSessionSettled } from "./server-methods/setup-admission.js";
import { installMcpAuthLoginSuite } from "./server.mcp-auth-login.test-support.js";
import { collectSessionRowFrames } from "./session-row-delta-sockets.test-support.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";
import { dispatchInboundMessageMock } from "./test-helpers.runtime-state.js";
import { onceMessage, rpcReq } from "./test-helpers.server.js";

describe("MCP sign-in from a chat card", () => {
  const suite = installMcpAuthLoginSuite();
  const { identity, store, login, configure, getSession, begin, startLogin, callback, terminal } =
    suite;
  beforeEach(() => {
    dispatchInboundMessageMock.mockClear();
  });
  it("continues just the originating chat once after a recommendation's successful OAuth", async ({
    signal,
    onTestFinished,
  }) => {
    const { owner, other, readOnly } = suite;
    await writeConfigFile({
      agents: { ownership: "explicit", entries: { main: {}, research: {} } },
      gateway: { port: suite.gatewayPort, reload: { mode: "off" } },
      mcp: { servers: { docs: suite.config } },
    });
    onTestFinished(async () => {
      await configure();
    });
    const origin = { agentId: "research", sessionKey: "agent:research:recommended-connector" };
    const otherChat = { agentId: "main", sessionKey: "agent:main:other-chat" };
    for (const { sessionKey, agentId } of [origin, otherChat]) {
      const created = await rpcReq(owner, "sessions.create", { key: sessionKey, agentId });
      expect(created, JSON.stringify(created.error)).toMatchObject({ ok: true });
    }
    expect(await login(readOnly, randomUUID(), origin)).toMatchObject({ ok: false });
    expect(await login(owner, randomUUID(), { ...origin, agentId: "main" })).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: 'agent "main" does not match session key agent "research"',
      },
    });
    await clearMcpOAuthCredentials(identity());
    const cancelled = await begin(owner, origin);
    const cancelledSession = getSession(cancelled.sessionId);
    expect(await rpcReq(owner, "wizard.cancel", { sessionId: cancelled.sessionId })).toMatchObject({
      ok: true,
    });
    await whenAdmittedWizardSessionSettled(cancelledSession);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();

    const failed = await begin(owner, origin);
    expect((await callback(failed.state, "code=invalid-code")).status).toBe(200);
    expect(await terminal(failed.sessionId)).toMatchObject({ status: "error" });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();

    // Settings may authorize precisely the same endpoint but owns no chat target.
    const settings = await begin();
    expect((await callback(settings.state)).status).toBe(200);
    expect(await terminal(settings.sessionId)).toMatchObject({ status: "done" });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    await clearMcpOAuthCredentials(identity());

    const answer = "I found the requested document.";
    let tokenAtDispatch: string | undefined;
    dispatchInboundMessageMock.mockImplementationOnce(async ({ dispatcher, replyOptions }) => {
      tokenAtDispatch = (await store()).tokens?.access_token;
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      dispatcher.sendFinalReply({ text: answer });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
    });
    const card = await begin(owner, origin);
    // Subscribe after opening the card, while the browser is free to view the other chat.
    const observer = await suite.connect(["operator.admin"]);
    onTestFinished(() => observer.close());
    for (const { sessionKey, agentId } of [origin, otherChat]) {
      expect(
        await rpcReq(observer, "sessions.messages.subscribe", {
          key: sessionKey,
          agentId,
          subscriptionId: agentId,
        }),
      ).toMatchObject({ ok: true });
    }
    const frames = collectSessionRowFrames(observer);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    const sessionMessage = onceMessage(
      observer,
      (event) => event.event === "session.message",
      signal,
    );
    const [final, response] = await Promise.all([
      onceMessage(
        owner,
        (event) => event.event === "chat" && event.payload?.state === "final",
        signal,
      ),
      callback(card.state),
      sessionMessage,
    ]);
    expect(response.status).toBe(200);
    expect(tokenAtDispatch).toBe("fixture-access");
    expect(final.payload?.sessionKey).toBe(origin.sessionKey);
    expect(extractFirstTextBlock(final.payload?.message)).toBe(answer);
    expect(await terminal(card.sessionId)).toMatchObject({ status: "done" });
    expect((await callback(card.state)).status).toBe(410);
    expect(await terminal(await startLogin(owner, origin))).toMatchObject({ status: "done" });
    for (const [target, expected] of [
      [origin, [["assistant", answer]]],
      [otherChat, []],
    ] as const) {
      const history = await rpcReq<{ messages: { role: string; content: unknown }[] }>(
        other,
        "chat.history",
        target,
      );
      expect(history.payload?.messages.map((m) => [m.role, extractFirstTextBlock(m)])).toEqual(
        expected,
      );
    }
    expect(
      frames.filter((frame) => frame.event === "session.message").map((frame) => frame.payload),
    ).toEqual([
      expect.objectContaining({
        sessionKey: origin.sessionKey,
        message: expect.objectContaining({ role: "assistant" }),
      }),
    ]);
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(dispatchInboundMessageMock.mock.calls[0]?.[0]).toMatchObject({
      ctx: {
        AgentId: origin.agentId,
        SessionKey: origin.sessionKey,
        Body: expect.stringContaining("Sign-in to the MCP server docs"),
      },
      replyOptions: { queueModeOverride: "followup" },
    });
    const instructions = dispatchInboundMessageMock.mock.calls[0]?.[0].ctx.Body;
    expect(instructions).toContain(
      "If the user only picked the plugin, suggest two or three concise actions",
    );
    expect(instructions).toContain("This sign-in does not grant access to a separate app account");
  });

  it.each(["absent", "replaced"] as const)(
    "does not send to a chat that was %s after card sign-in began",
    async (state) => {
      const { owner } = suite;
      const origin = { agentId: "main", sessionKey: "agent:main:card-" + state };
      const target = { agentId: origin.agentId, key: origin.sessionKey };
      if (state === "replaced") {
        expect(await rpcReq(owner, "sessions.create", target)).toMatchObject({ ok: true });
      }
      await clearMcpOAuthCredentials(identity());
      const card = await begin(owner, origin);
      if (state === "replaced") {
        const { storePath } = await resolveGatewaySessionStoreTargetInWorker({
          cfg: suite.getInvocation().context.getRuntimeConfig(),
          ...target,
        });
        replaceSessionEntrySync(
          { ...origin, storePath },
          { sessionId: randomUUID(), updatedAt: Date.now() },
        );
      } else {
        expect(await rpcReq(owner, "sessions.create", target)).toMatchObject({ ok: true });
      }
      expect((await callback(card.state)).status).toBe(200);
      expect(await terminal(card.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens?.access_token).toBe("fixture-access");
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(await rpcReq(owner, "chat.history", origin)).toMatchObject({
        ok: true,
        payload: { messages: [] },
      });
    },
  );
});
