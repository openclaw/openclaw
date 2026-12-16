import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";

const { suggest } = vi.hoisted(() => ({ suggest: vi.fn() }));
vi.mock("../dashboard-session-title.js", () => ({ suggestSessionTitleFromHistory: suggest }));

const scope = { agentId: "main", sessionKey: "agent:main:title", sessionId: "title-session" };
const suggestion = { title: "Plan a garden", needsRefinement: false };
async function fixture() {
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
  for (const message of [
    { role: "system", content: "hidden system" },
    { role: "user", content: "Internal event", provenance: { kind: "internal_system" } },
    { role: "user", content: "Plan a garden" },
    { role: "toolResult", content: "tool output" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden reasoning" },
        { type: "text", text: "What grows locally?" },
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
      sessionId: scope.sessionId,
      ...params,
    });
}
function withTitleTest(run: (rpc: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    try {
      await run(await fixture());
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
    expect(await rpc()).toMatchObject([false, undefined, { code: "UNAVAILABLE" }]);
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
