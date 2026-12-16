import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type CompactResult = { ok: boolean; compacted: boolean; reason?: string };
type SessionRow = { key: string; hasActiveRun?: boolean; status?: string };

/** Holds every compaction summary request open; chat turns answer at once. */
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

      // Carol (non-admin, write access to others' shared sessions) did not start it: Stop refuses.
      const carolChat = await fixture.invited.request<{ aborted: boolean }>(
        "chat.abort",
        { agentId: "main", sessionKey: key },
        { signal },
      );
      expect(carolChat.aborted).toBe(false);
      const carolSession = await fixture.invited
        .request<{ status: string }>("sessions.abort", { agentId: "main", key }, { signal })
        .catch((error: unknown) => ({ status: String(error) }));
      expect(carolSession.status).not.toBe("aborted");
      expect(held.at(0)?.closed).toBe(false);

      const stop = await fixture.sender.request<{ status: string }>(
        "sessions.abort",
        { agentId: "main", key, userInitiated: true },
        { signal },
      );
      expect(stop.status).toBe("aborted");
      await expect(compaction).resolves.toMatchObject({ ok: true, compacted: false });
      expect((await compaction).reason).toMatch(/^Stopped/);
      await until(() => held.at(0)?.closed === true, "provider stream closed");
      expect(await history(fixture, signal, key)).toBe(before);
      await vi.waitFor(async () =>
        expect((await row(fixture, signal, key))?.hasActiveRun).not.toBe(true),
      );
    },
    { carolRole: "creator" },
  );
});
