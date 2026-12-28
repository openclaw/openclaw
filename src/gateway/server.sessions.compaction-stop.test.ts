import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { captureSessionControllerStopCandidates } from "../sessions/session-controller.stop.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type CompactResult = { ok: boolean; compacted: boolean; reason?: string };
type SessionRow = { key: string; hasActiveRun?: boolean; status?: string };

function holdCompaction(fixture: Fixture) {
  const held: Array<{ response: ServerResponse; closed: boolean }> = [];
  fixture.providerReplies.reply = (body, response) => {
    if (!isCompactionSummaryRequest(body)) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    const entry = { response, closed: false };
    response.on("close", () => {
      entry.closed = true;
    });
    response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    response.write(": held\n\n");
    held.push(entry);
  };
  return held;
}

const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 15_000 });

async function seededSharedSession(fixture: Fixture, signal: AbortSignal) {
  const { key } = await fixture.sender.request<{ key: string }>(
    "sessions.create",
    { agentId: "main", label: "Compaction stop", visibility: "shared" },
    { signal },
  );
  for (const turn of ["one", "two", "three"]) {
    await fixture.sender.request(
      "agent",
      {
        agentId: "main",
        sessionKey: key,
        message: `Seed ${turn} ${"x".repeat(2_000)}`,
        idempotencyKey: `seed-${turn}`,
      },
      { signal, expectFinal: true },
    );
  }
  return key;
}

async function row(fixture: Fixture, signal: AbortSignal, key: string) {
  const { sessions } = await fixture.sender.request<{ sessions: SessionRow[] }>(
    "sessions.list",
    { limit: 50 },
    { signal },
  );
  return sessions.find((session) => session.key === key);
}

async function history(fixture: Fixture, signal: AbortSignal, key: string) {
  const { messages } = await fixture.sender.request<{ messages: unknown[] }>(
    "chat.history",
    { agentId: "main", sessionKey: key, limit: 100 },
    { signal },
  );
  return JSON.stringify(messages);
}

it("Stop ends a manual compaction for its starter, not for another writer, and reads as stopped", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const held = holdCompaction(fixture);
      const key = await seededSharedSession(fixture, signal);
      const before = await history(fixture, signal, key);

      const compaction = fixture.sender.request<CompactResult>(
        "sessions.compact",
        { key },
        { signal, timeoutMs: 60_000 },
      );
      await until(() => held.length === 1, "compaction summary request held");
      expect(await row(fixture, signal, key)).toMatchObject({ hasActiveRun: true });

      const carolChat = await fixture.invited.request<{ aborted: boolean; runIds: string[] }>(
        "chat.abort",
        { agentId: "main", sessionKey: key },
        { signal },
      );
      expect(carolChat).toMatchObject({ aborted: false, runIds: [] });
      const carolSession = await fixture.invited
        .request<{ status: string }>("sessions.abort", { agentId: "main", key }, { signal })
        .catch((error: unknown) => ({ status: String(error) }));
      expect(carolSession.status).not.toBe("aborted");
      expect(held.at(0)?.closed).toBe(false);

      const stop = await fixture.sender.request<{ status: string; abortedRunId: string }>(
        "sessions.abort",
        { agentId: "main", key, userInitiated: true },
        { signal },
      );
      expect(stop.status).toBe("aborted");
      expect(stop.abortedRunId).toEqual(expect.stringMatching(/.+/));
      await expect(compaction).resolves.toMatchObject({ ok: true, compacted: false });
      expect((await compaction).reason).toMatch(/^Stopped/);
      await until(() => held.at(0)?.closed === true, "provider stream closed");
      await fixture.sender.request("sessions.subscribe", {}, { signal });
      for (const route of ["keyless", "exact", "session"]) {
        const index = held.length;
        const next = fixture.sender.request<CompactResult>("sessions.compact", { key }, { signal });
        await until(() => held.length > index, "next summary request held");
        const [operation] = captureSessionControllerStopCandidates().flatMap(
          ({ aliases, capture }) => (aliases.has(key) ? capture.mutations : []),
        );
        if (!operation) {
          throw new Error("Missing active compaction");
        }
        if (route === "keyless") {
          await until(
            () =>
              fixture.events.sender.some(
                ({ event, payload }) =>
                  event === "session.operation" &&
                  payload !== null &&
                  typeof payload === "object" &&
                  "phase" in payload &&
                  payload.phase === "start" &&
                  "operationId" in payload &&
                  payload.operationId === operation.runId,
              ),
            "compaction operation ID delivered to starter",
          );
          const params = { runId: operation.runId };
          const denied = await fixture.invited
            .request<{ status: string }>("sessions.abort", params, { signal })
            .catch((error: unknown) => ({ status: String(error) }));
          expect(denied.status).not.toBe("aborted");
          expect(operation.cancel.signal.aborted).toBe(false);
          await expect(
            fixture.sender.request("sessions.abort", params, { signal }),
          ).resolves.toEqual({
            ok: true,
            abortedRunId: operation.runId,
            status: "aborted",
          });
        } else {
          const stopped = await fixture.sender.request(
            "chat.abort",
            { sessionKey: key, ...(route === "exact" ? { runId: operation.runId } : {}) },
            { signal },
          );
          expect(stopped).toEqual({ ok: true, aborted: true, runIds: [operation.runId] });
        }
        expect(operation.phase).toBe("released");
        await expect(next).resolves.toMatchObject({
          ok: true,
          compacted: false,
          reason: "Stopped before compaction finished.",
        });
        await until(() => held[index]?.closed === true, "provider stream closed");
      }
      expect(await history(fixture, signal, key)).toBe(before);
      await vi.waitFor(async () =>
        expect((await row(fixture, signal, key))?.hasActiveRun).not.toBe(true),
      );
    },
    { carolRole: "creator" },
  );
});
