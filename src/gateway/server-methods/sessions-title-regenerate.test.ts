import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  appendTranscriptMessages,
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { formatSessionTitleContext } from "../session-title-context.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";

const { suggest } = vi.hoisted(() => ({ suggest: vi.fn() }));
vi.mock(import("../dashboard-session-title.js"), async (original) => ({
  ...(await original()),
  suggestSessionTitleFromHistory: suggest,
}));

const scope = { agentId: "main", sessionKey: "agent:main:title", sessionId: "title-session" };
const suggestion = { title: "Plan a garden", needsRefinement: false };
async function fixture(empty = false) {
  const cfg = rolePolicyConfig();
  setRuntimeConfigSnapshot(cfg);
  const client = roleClient("write", "title-owner");
  client.connId = "title-client";
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    label: "Original",
    createdActor: {
      type: "human",
      source: "profile",
      id: expectDefined(client.authenticatedUserProfile, "profile").profileId,
    },
  });
  for (const message of empty
    ? []
    : [
        { role: "system", content: "hidden system" },
        { role: "user", content: "Internal event", provenance: { kind: "internal_system" } },
        { role: "user", text: "Plan a garden" },
        { role: "toolResult", content: "tool output" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hidden reasoning" },
            { type: "text", text: "<think>private</think><final>What grows locally?</final>" },
          ],
        },
      ]) {
    await appendTranscriptMessage(scope, { message });
  }
  const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
  suggest.mockReset().mockResolvedValue(suggestion);
  return (params: Record<string, unknown> = {}, caller = client) =>
    chatRpc(context, caller, "sessions.title.regenerate", {
      key: scope.sessionKey,
      ...params,
    });
}
function withTitleTest(
  run: (rpc: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  empty = false,
) {
  return withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    try {
      await run(await fixture(empty));
    } finally {
      await disposeSessionReadContexts();
    }
  });
}
it("suggests from visible dialogue without renaming the session or appending messages", () =>
  withTitleTest(async (rpc) => {
    const before = await loadTranscriptEvents(scope);
    expect(await rpc()).toMatchObject([true, suggestion]);
    expect(suggest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messages: [
          { role: "user", text: "Plan a garden" },
          { role: "assistant", text: "What grows locally?" },
        ],
      }),
    );
    expect(loadSessionEntry(scope)?.label).toBe("Original");
    expect(await loadTranscriptEvents(scope)).toEqual(before);
  }));
it("refuses invalid, stale and read-only requests before inference", () =>
  withTitleTest(async (rpc) => {
    expect((await rpc({ sessionId: "old" }))[0]).toBe(false);
    expect((await rpc({ messages: [] }))[0]).toBe(false);
    const viewer = roleClient("view", "title-viewer");
    viewer.connId = "viewer";
    expect((await rpc({}, viewer))[0]).toBe(false);
    expect(suggest).not.toHaveBeenCalled();
  }));
it("does not publish missing suggestions or results for a replaced session", () =>
  withTitleTest(async (rpc) => {
    suggest.mockResolvedValueOnce(null);
    expect(await rpc()).toMatchObject([
      false,
      undefined,
      { code: "UNAVAILABLE", message: expect.stringContaining("Try again") },
    ]);
    suggest.mockImplementationOnce(async () => {
      await patchSessionEntryCore(scope, () => ({ sessionId: "replacement" }));
      return suggestion;
    });
    expect((await rpc())[0]).toBe(false);
    expect(suggest).toHaveBeenCalledTimes(2);
  }));

it("discards the suggestion if a writer loses access during generation", () =>
  withTitleTest(async (rpc) => {
    const writer = roleClient("write", "title-writer");
    writer.connId = "writer";
    const profile = expectDefined(writer.authenticatedUserProfile, "writer profile");
    suggest.mockImplementationOnce(() => {
      setUserProfileRole(profile.profileId, "view");
      return suggestion;
    });
    expect((await rpc({}, writer))[0]).toBe(false);
    expect(suggest).toHaveBeenCalledOnce();
  }));

it.each([80, 500])(
  "keeps a user clarification after %i updates outside the recent page",
  (updates) =>
    withTitleTest(async (rpc) => {
      await appendTranscriptMessages(scope, {
        messages: Array.from({ length: updates }, (_, index) => ({
          eventId: `early-${index}`,
          message: { role: "assistant", content: `First pass ${index}` },
        })),
      });
      await appendTranscriptMessage(scope, {
        message: { role: "user", content: "Preserve leading zeros in CSV account IDs" },
      });
      await appendTranscriptMessages(scope, {
        messages: Array.from({ length: 501 }, (_, index) => ({
          eventId: `reply-${index}`,
          message: {
            role: "assistant",
            content: `<think>private</think><final>Update ${index}</final>`,
          },
        })),
      });
      expect(await rpc()).toMatchObject([true, suggestion]);
      const messages = suggest.mock.calls[0]?.[0].messages;
      expect(messages[0]).toEqual({ role: "user", text: "Plan a garden" });
      expect(messages.filter((message: { role: string }) => message.role === "user")).toEqual([
        { role: "user", text: "Plan a garden" },
        { role: "user", text: "Preserve leading zeros in CSV account IDs" },
      ]);
      expect(messages.at(-1)).toEqual({ role: "assistant", text: "Update 500" });
      expect(JSON.stringify(messages)).not.toContain("private");
    }),
);
it("explains how to name an empty chat without invoking the model", () =>
  withTitleTest(async (rpc) => {
    expect(await rpc()).toMatchObject([
      false,
      undefined,
      { code: "INVALID_REQUEST", message: expect.stringContaining("Send a message") },
    ]);
    expect(suggest).not.toHaveBeenCalled();
  }, true));

it("uses the selected agent for a bare key shared by two agents", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg = {
        ...rolePolicyConfig(),
        session: { scope: "per-sender" as const },
        agents: { ownership: "explicit" as const, entries: { ops: {}, research: {} } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      try {
        const client = roleClient("write", "title-owner");
        client.connId = "title-client";
        for (const agentId of ["ops", "research"]) {
          const target = { agentId, sessionKey: "global", sessionId: `global-${agentId}` };
          await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
          await appendTranscriptMessage(target, {
            message: { role: "user", content: `Request for ${agentId}` },
          });
        }
        const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
        suggest.mockReset().mockResolvedValue(suggestion);
        expect(
          await chatRpc(context, client, "sessions.title.regenerate", {
            key: "global",
            agentId: "research",
          }),
        ).toMatchObject([true, suggestion]);
        expect(suggest).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            agentId: "research",
            messages: [{ role: "user", text: "Request for research" }],
          }),
        );
      } finally {
        await disposeSessionReadContexts();
      }
    },
  );
});

it("keeps the latest change of direction between byte-limited opening and recent pages", () =>
  withTitleTest(async (rpc) => {
    const replies = (prefix: string, count: number, content: string) =>
      Array.from({ length: count }, (_, index) => ({
        eventId: `${prefix}-${index}`,
        message: { role: "assistant", content },
      }));
    await appendTranscriptMessages(scope, {
      messages: [
        { eventId: "clarify", message: { role: "user", content: "Check Android login" } },
        ...replies("large", 127, "花".repeat(8000)),
        { eventId: "switch", message: { role: "user", content: "Actually fix CSV export" } },
        ...replies("recent", 501, "Working"),
        { eventId: "continue", message: { role: "user", content: "Continue" } },
      ],
    });
    expect(await rpc()).toMatchObject([true, suggestion]);
    const messages = suggest.mock.calls[0]?.[0].messages;
    expect(
      messages
        .filter((message: { role: string }) => message.role === "user")
        .map((message: { text: string }) => message.text),
    ).toEqual(["Plan a garden", "Check Android login", "Actually fix CSV export", "Continue"]);
  }));

it("does not duplicate the opener when hidden updates overlap opening pages", () =>
  withTitleTest(async (rpc) => {
    await appendTranscriptMessages(scope, {
      messages: [
        ...Array.from({ length: 198 }, (_, i) => ({
          eventId: `hidden-${i}`,
          message: { role: "assistant", content: "NO_REPLY" },
        })),
        { eventId: "explain", message: { role: "user", content: "Preserve CSV leading zeros" } },
        ...Array.from({ length: 560 }, (_, i) => ({
          eventId: `update-${i}`,
          message: { role: i % 10 === 0 ? "user" : "assistant", content: `Update ${i}` },
        })),
      ],
    });
    expect(await rpc()).toMatchObject([true, suggestion]);
    const messages = suggest.mock.calls[0]?.[0].messages;
    expect(messages.slice(0, 2)).toEqual([
      { role: "user", text: "Plan a garden" },
      { role: "user", text: "Preserve CSV leading zeros" },
    ]);
  }));

it("retains the actual request after a long paste while keeping the total title input under the limit", () =>
  withTitleTest(async (rpc) => {
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: `Revised ${"🤖".repeat(4000)} actual goal` },
    });
    expect(await rpc()).toMatchObject([true, suggestion]);
    const input = formatSessionTitleContext(suggest.mock.calls[0]?.[0].messages);
    expect(input).toMatch(/Plan a garden.*Revised.*actual goal/su);
    expect(input.length).toBeLessThanOrEqual(8000);
    expect(input).not.toMatch(/\p{Surrogate}/u);
  }));

it("uses the projected user message before the browser replaces it with a size placeholder", () =>
  withTitleTest(async (rpc) => {
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: `Opening ${"花".repeat(50000)} actual goal` },
    });
    expect(await rpc()).toMatchObject([true, suggestion]);
    const input = formatSessionTitleContext(suggest.mock.calls[0]?.[0].messages);
    expect(input).toMatch(/Opening.*actual goal/su);
    expect(input).not.toContain("chat.history omitted");
    expect(input.length).toBeLessThanOrEqual(8000);
  }));
