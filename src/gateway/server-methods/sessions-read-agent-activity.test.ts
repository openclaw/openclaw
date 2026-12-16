import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import {
  appendProjectionMessages,
  seedProjectionRow,
} from "../session-row-projection.test-support.js";
import {
  identifiedClient,
  listSessions,
  profileSessionEntry,
  requestContext,
} from "./sessions-read-cache.test-support.js";

it("projects visible agent activity beyond the page without materializing older chats", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext({ agents: { entries: { main: {}, work: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const client = identifiedClient("viewer");
    const read = (options: { involvingMe?: boolean; unreadAgentsOnly?: boolean } = {}) =>
      listSessions({
        context,
        client,
        acceptsSerializedJson: true,
        request: {
          rowMode: "sidebar",
          archived: "all",
          limit: 1,
          includeLastMessage: true,
          includeAgentActivity: true,
          ...options,
        },
      });
    const { target } = seedProjectionRow("notes", profileSessionEntry("notes", 1, "other"), "work");
    const hidden = seedProjectionRow(
      "private",
      { ...profileSessionEntry("private", 2, "other"), visibility: "draft" },
      "work",
    );
    seedProjectionRow("recent", {
      ...profileSessionEntry("recent", 3, "viewer"),
      markedUnreadAt: 4,
    });
    await appendProjectionMessages(target, { role: "assistant", content: "First", timestamp: 10 });
    await appendProjectionMessages(hidden.target, {
      role: "assistant",
      content: "Private",
      timestamp: 30,
    });
    registerAgentRunContext("work-run", {
      sessionKey: target.sessionKey,
      agentId: "work",
      projectSessionActive: true,
    });
    const work = async (personal = false) =>
      (await read({ involvingMe: personal })).agentActivity?.find(
        (item) => item.agentId === "work",
      );
    try {
      const page = await read();
      expect(page.sessions.map((row) => row.key)).toEqual(["agent:main:recent"]);
      expect(page.agentActivity).toContainEqual(
        expect.objectContaining({
          agentId: "work",
          activeKeys: [target.sessionKey],
          reply: { key: target.sessionKey, text: "First", timestamp: 10 },
        }),
      );
      const combined = await read({ unreadAgentsOnly: true });
      expect(combined.sessions).toEqual([]);
      expect(combined.unreadAgentIds).toEqual(["main"]);
      expect(combined.agentActivity).toEqual(page.agentActivity);
      expect(await work(true)).toBeUndefined();
      const projection = getSessionRowProjection(context)!;
      const before = projection.materializedCount;
      using sql = vi.spyOn(DatabaseSync.prototype, "prepare");
      expect((await work())?.reply?.text).toBe("First");
      expect(sql).not.toHaveBeenCalled();
      expect(projection.materializedCount).toBe(before);
    } finally {
      clearAgentRunContext("work-run");
    }
    expect((await work())?.activeKeys).toBeUndefined();
    await appendProjectionMessages(target, { role: "assistant", content: "Second", timestamp: 20 });
    expect((await work())?.reply?.text).toBe("Second");
    await patchSessionEntryCore(target, () => ({ archivedAt: Date.now() }));
    expect(await work()).toBeUndefined();
  }));
