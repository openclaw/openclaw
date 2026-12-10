/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ModelCatalogEntry } from "../../api/types.ts";
import type { RouteId } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { resolveChatThinkingSelectState } from "../../lib/chat/thinking.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import {
  fixture,
  history,
  initial,
  key,
  rebuildingHistoryError,
  seedCursor,
  sibling,
  useHistoryObservationEnvironment,
} from "./chat-history-observation.test-support.ts";
import { refreshChatMetadata, retireChatMetadataRequests } from "./chat-state-refresh.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { loadChatRoute } from "./route-loader.ts";
import type { ChatRouteData } from "./session-route-data.ts";

useHistoryObservationEnvironment();

describe("history descriptor observation order", () => {
  it.each([
    { name: "shorter", ids: ["off"], reasoning: false },
    { name: "omitted", ids: undefined, reasoning: true },
  ])(
    "adopts a current $name thinking profile without reviving an older list",
    async ({ ids, reasoning }) => {
      const thinkingDefault = ids?.length === 0 ? undefined : "off";
      const previousIds = ["off", "minimal", "low", "medium", "high"];
      const base = {
        ...initial,
        modelProvider: "lmstudio",
        model: "my-local-model",
        agentRuntime: { id: "openclaw", source: "model" as const },
      };
      const prepared = {
        ...base,
        thinkingLevels: previousIds.map((id) => ({ id, label: id })),
        thinkingOptions: previousIds,
        thinkingDefault: "off",
      };
      const models: ModelCatalogEntry[] = [
        {
          provider: base.modelProvider,
          id: base.model,
          name: "Synthetic local model",
          agentRuntime: base.agentRuntime,
          reasoning,
          thinkingLevels: (ids ?? previousIds).map((id) => ({ id, label: id })),
          ...(thinkingDefault === undefined ? {} : { thinkingDefault }),
        },
      ];
      const h = await fixture(prepared, true, models);
      const state = h.makeState();
      onTestFinished(() => {
        state.connected = false;
        retireChatMetadataRequests(state);
      });
      await refreshChatMetadata(state);
      expect(state.chatModelCatalog).toEqual(models);
      expect(state.chatModelCatalogError).toBeNull();
      const profile =
        ids === undefined
          ? {}
          : {
              thinkingLevels: ids.map((id) => ({ id, label: id })),
              thinkingOptions: ids,
              ...(thinkingDefault === undefined ? {} : { thinkingDefault }),
            };
      const oldList = h.holdManaged();
      const loaded = h.begin(state);
      h.reads[0]!.pending.resolve(history({ ...base, ...profile }));
      await loaded;
      const expectedIds = ids ?? previousIds;
      const primaryRow = () => h.sessions.state.result?.sessions.find((row) => row.key === key);
      expect(primaryRow()?.thinkingLevels?.map(({ id }) => id)).toEqual(expectedIds);
      expect(state.sessionsResult).toBe(h.sessions.state.result);
      const thinking = resolveChatThinkingSelectState({
        session: selectedChatSessionRow(state),
        catalog: state.chatModelCatalog,
        sessionKey: key,
        sessionsResult: state.sessionsResult,
      });
      expect(thinking.options.map(({ value }) => value)).toEqual(
        ids === undefined ? previousIds : [],
      );
      expect(thinking.inherited.value).toBe(thinkingDefault ?? "");
      expect(primaryRow()?.thinkingDefault).toBe(thinkingDefault);

      oldList.resolve(sessionsResult([prepared, sibling], 10));
      await oldList.refresh;
      expect(primaryRow()?.thinkingLevels?.map(({ id }) => id)).toEqual(expectedIds);
      expect(h.managedRow()?.thinkingLevels?.map(({ id }) => id)).toEqual(expectedIds);
      expect(primaryRow()?.thinkingDefault).toBe(thinkingDefault);
      expect(h.managedRow()?.thinkingDefault).toBe(thinkingDefault);
    },
  );

  it("keeps the newer primary-held delta descriptor over an older full read without timestamps", async () => {
    const h = await fixture(initial, false);
    const full = h.begin(h.makeState());
    const cursorState = h.makeState();
    seedCursor(cursorState);
    const delta = h.begin(cursorState);
    expect(h.reads).toHaveLength(2);
    expect(h.reads[0]!.params).not.toHaveProperty("cursor");
    expect(h.reads[1]!.params).toHaveProperty("cursor", "cursor-observation");
    const fresh = { ...initial, updatedAt: null, label: "Current delta descriptor" };
    h.reads[1]!.pending.resolve({
      kind: "delta",
      messages: [],
      sessionInfo: fresh,
      deltaCursor: "cursor-current",
    });
    await delta;
    expect(h.sessions.state.result?.sessions.find((row) => row.key === key)?.label).toBe(
      fresh.label,
    );
    h.reads[0]!.pending.resolve(
      history({ ...initial, updatedAt: null, label: "Earlier full read" }),
    );
    await full;
    expect(h.sessions.state.result?.sessions.find((row) => row.key === key)?.label).toBe(
      fresh.label,
    );
  });

  it("uses the successful chat.startup retry's observation for shared consumers", async () => {
    const method = "chat.startup";
    const h = await fixture();
    const firstState = h.makeState();
    const first = h.begin(firstState, method === "chat.startup");
    expect(h.reads).toHaveLength(1);
    expect(h.reads[0]!.method).toBe(method);
    h.reads[0]!.pending.reject(rebuildingHistoryError(method));
    await vi.advanceTimersByTimeAsync(0);
    const between = { ...initial, label: "Roster read between attempts" };
    await h.refreshManaged(between);
    expect(h.managedRow()?.label).toBe(between.label);

    const joinedState = h.makeState();
    const joined = h.begin(joinedState, method === "chat.startup");
    expect(h.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(h.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reads).toHaveLength(2);
    expect(h.reads[1]!.method).toBe(method);
    expect(h.reads[1]!.params).toEqual(h.reads[0]!.params);
    const recovered = { ...initial, label: "Descriptor from successful retry" };
    h.reads[1]!.pending.resolve(history(recovered));
    await Promise.all([first, joined]);

    for (const state of [firstState, joinedState]) {
      expect(state.chatMessages).toHaveLength(1);
      expect(state.currentSessionId).toBe(initial.sessionId);
      expect(state.chatLoading).toBe(false);
    }
    expect(h.reads).toHaveLength(2);
    expect.soft(h.managedRow()?.label).toBe(recovered.label);
    expect
      .soft(h.sessions.state.result?.sessions.find((row) => row.key === key)?.label)
      .toBe(recovered.label);
  });

  it("starts a distinct history read when the capability changes on the same client", async () => {
    const h = await fixture();
    const state = h.makeState();
    const first = h.begin(state);
    const replacement = createTestSessionCapability(h.gateway);
    h.capabilities.push(replacement);
    await replacement.refresh({ force: true, agentId: "main" });
    state.sessions = replacement;
    const second = h.begin(state);
    expect(h.reads).toHaveLength(2);
    h.reads[0]!.pending.resolve(
      history({ ...initial, updatedAt: 100, label: "Retired capability" }),
    );
    h.reads[1]!.pending.resolve(
      history({ ...initial, updatedAt: 20, label: "Current capability" }),
    );
    await Promise.all([first, second]);

    expect(replacement.state.result?.sessions.find((row) => row.key === key)?.label).toBe(
      "Current capability",
    );
    expect(h.sessions.state.result?.sessions.find((row) => row.key === key)?.label).toBe(
      initial.label,
    );
  });

  it("observes a reset fallback page at that page read's issuance", async () => {
    const h = await fixture();
    const state = h.makeState();
    seedCursor(state);
    const loaded = h.begin(state);
    expect(h.reads[0]!.params).toHaveProperty("cursor", "cursor-observation");
    await h.refreshManaged({ ...initial, updatedAt: 5, label: "Between cursor and page" });
    h.reads[0]!.pending.resolve({ kind: "reset" });
    await vi.waitFor(() => expect(h.reads).toHaveLength(2));
    expect(h.reads[1]!.params).not.toHaveProperty("cursor");
    h.reads[1]!.pending.resolve(
      history({ ...initial, updatedAt: 20, label: "Fallback page read" }),
    );
    await loaded;

    expect(h.managedRow()?.label).toBe("Fallback page read");
  });

  it("orders short-route pane history by the retried request issuance", async () => {
    const h = await fixture({ ...initial, key: "agent:main:unrelated", sessionId: "unrelated" });
    const lifecycle = new AbortController();
    const router = createRouter<RouteId, ApplicationContext, null, ChatRouteData>({
      routes: [
        definePage({
          id: "chat",
          path: "/chat",
          component: () => null,
          loader: (context, { location, signal }) =>
            loadChatRoute(context, location, "chat", signal),
        }),
      ],
    });
    const context: ApplicationContext = {
      ...h.context,
      router,
      lifecycleAbortSignal: lifecycle.signal,
    };
    onTestFinished(() => {
      lifecycle.abort();
      router.stop();
    });
    const navigation = router.navigate("chat", context, undefined, {
      pathname: "/chat/main/observed-session-12345678",
      search: "",
      hash: "",
    });
    h.operations.push(navigation);
    await navigation;
    expect(router.getState().matches[0]?.data).toMatchObject({
      kind: "session",
      sessionKey: key,
    });
    expect(h.reads).toHaveLength(0);
    const pane = h.makeState();
    const loaded = h.begin(pane, true);
    await vi.waitFor(() => expect(h.reads).toHaveLength(1));
    expect(h.reads[0]!.method).toBe("chat.startup");
    expect(h.reads[0]!.params).toMatchObject({ sessionKey: key });
    h.reads[0]!.pending.reject(rebuildingHistoryError("chat.startup"));
    await vi.advanceTimersByTimeAsync(0);
    await h.refreshManaged({ ...initial, updatedAt: 5, label: "Between startup attempts" });
    expect(h.managedRow()?.label).toBe("Between startup attempts");
    await vi.advanceTimersByTimeAsync(499);
    expect(h.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reads).toHaveLength(2);
    expect(h.reads[1]!.method).toBe("chat.startup");
    expect(h.reads[1]!.params).toEqual(h.reads[0]!.params);
    const startupRow = {
      ...initial,
      updatedAt: 50,
      label: "Startup retry descriptor",
    };
    h.reads[1]!.pending.resolve(history(startupRow));
    await loaded;

    expect(h.reads).toHaveLength(2);
    expect(pane.chatMessages).toHaveLength(1);
    expect(pane.currentSessionId).toBe(initial.sessionId);
    expect(pane.chatLoading).toBe(false);
    expect.soft(h.managedRow()?.label).toBe(startupRow.label);
    expect.soft(h.sessions.state.result?.sessions.some((row) => row.key === key)).toBe(true);
  });
});
