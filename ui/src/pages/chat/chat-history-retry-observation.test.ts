/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import {
  fixture,
  history,
  initial,
  key,
  sibling,
  useHistoryObservationEnvironment,
} from "./chat-history-observation.test-support.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { createRenderTestChatPane } from "./chat-pane.test-support.ts";
import { retireChatMetadataRequests } from "./chat-state-refresh.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { disposeChatView, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

useHistoryObservationEnvironment();

it.each([false, true])(
  "publishes Retry history through the page owner (startup: %s)",
  async (startup) => {
    installTranscriptDomMocks();
    const h = await fixture();
    const pane = createRenderTestChatPane();
    const state = pane.initialize(h.context);
    state.client = h.client;
    state.connected = true;
    state.connectionEpoch = 1;
    state.sessionKey = key;
    state.sessionsResult = h.sessions.state.result;
    state.sessionsResultAgentId = h.sessions.state.agentId;
    const container = createComposerContainer();
    document.body.append(container);
    const renderCurrent = () => {
      pane.render();
      renderChatPropsInto(container, {
        ...expectDefined(pane.chatProps, "Rendered chat props"),
        historyState: state,
      });
    };
    onTestFinished(async () => {
      disposeChatView(container);
      container.remove();
      retireChatMetadataRequests(state);
      await vi.dynamicImportSettled();
      resetTranscriptTestDom();
    });

    const failed = h.begin(state, startup);
    expectDefined(h.reads[0], "Initial history request").pending.reject(
      new Error("Temporary history failure"),
    );
    await failed;
    expect(getChatHistoryLoadState(state).phase).toBe("failed");
    const older = h.holdManaged();
    renderCurrent();
    expect(container.querySelector(".chat-history-error__stage p")?.textContent).toContain(
      "Temporary history failure",
    );
    const retry = expectDefined(
      container.querySelector<HTMLButtonElement>(".chat-history-error button"),
      "Retry button",
    );
    expect(retry.textContent?.trim()).toBe("Retry");
    retry.click();
    retry.click();
    expect(h.reads.map((read) => read.method)).toEqual([
      startup ? "chat.startup" : "chat.history",
      startup ? "chat.startup" : "chat.history",
    ]);
    const fresh = {
      ...initial,
      updatedAt: 30,
      label: "Current retry descriptor",
      placement: createActiveSessionPlacement({
        updatedAtMs: 30,
        stateChangedAtMs: 30,
        environmentId: "worker:retry",
        workspaceBaseManifestRef: "retry-base",
        remoteWorkspaceDir: "/workspace/synthetic",
      }),
    } satisfies GatewaySessionRow;
    expectDefined(h.reads[1], "Retry history request").pending.resolve(history(fresh));
    await vi.waitFor(() => expect(getChatHistoryLoadState(state).phase).toBe("committed"));
    renderCurrent();
    expect(container.querySelector(".chat-history-error")).toBeNull();
    expect(state.chatMessages).toEqual([
      { role: "assistant", content: "Observed transcript", __openclaw: { seq: 1 } },
    ]);
    expect
      .soft(h.sessions.state.result?.sessions.find((row) => row.key === key))
      .toMatchObject(fresh);
    expect.soft(h.managedRow()).toMatchObject(fresh);
    expect.soft(selectedChatSessionRow(state)).toMatchObject(fresh);

    older.resolve(sessionsResult([initial, sibling], 10));
    await older.refresh;
    expect
      .soft(h.sessions.state.result?.sessions.find((row) => row.key === key))
      .toMatchObject(fresh);
    expect.soft(h.managedRow()).toMatchObject(fresh);
    expect.soft(selectedChatSessionRow(state)).toMatchObject(fresh);
    expect(h.sessions.state.result?.sessions.map((row) => row.key).toSorted()).toEqual(
      [key, sibling.key].toSorted(),
    );
    expect(h.reads).toHaveLength(2);
  },
);
