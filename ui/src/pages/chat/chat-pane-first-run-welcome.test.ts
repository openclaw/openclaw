/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { mockDocumentVisibility } from "../../test-helpers/mock-cleanup.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";

const welcome: GatewaySessionRow = {
  key: "agent:main:dashboard:welcome",
  sessionId: "saved-welcome",
  agentId: "main",
  kind: "direct",
  updatedAt: 1,
};
const message = { role: "assistant", content: [{ type: "text", text: "A generated greeting" }] };

it("starts only after the saved empty welcome is presented and shows the persisted greeting", async () => {
  const showDocument = mockDocumentVisibility();
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const history = createDeferred();
  const generation = createDeferred();
  let generated = false;
  const read = async () => {
    await history.promise;
    return {
      sessionInfo: welcome,
      sessionId: welcome.sessionId,
      messages: generated ? [message] : [],
    };
  };
  const start = vi.fn(async () => {
    await generation.promise;
    generated = true;
    return { started: true };
  });
  const mounted = createMountedPanes([welcome], "main", undefined, {
    "chat.startup": read,
    "chat.history": read,
    "openclaw.setup.welcome.start": start,
  });
  mounted.pane.connectedClient = null;
  const pane = mounted.mount(welcome.key);
  await waitForSolid(() => expect(pane.querySelector("textarea")).not.toBeNull());
  expect(start).not.toHaveBeenCalled();
  pane.visuallyPresented = false;
  history.resolve();
  await waitForSolid(() => expect(pane.transcriptReady).toBe(true));
  await pane.updateComplete;
  expect(start).not.toHaveBeenCalled();
  showDocument("hidden");
  pane.visuallyPresented = true;
  flush();
  expect(start).not.toHaveBeenCalled();
  showDocument("visible");
  await waitForSolid(() => expect(start).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenCalledWith(
    "openclaw.setup.welcome.start",
    { sessionKey: welcome.key },
    { timeoutMs: null },
  );
  expect(pane.state.chatMessages).toEqual([]);
  generation.resolve();
  await waitForSolid(() => expect(pane.textContent).toContain("A generated greeting"));
  expect(start).toHaveBeenCalledTimes(1);
});

it("reports a failed welcome without inventing a reply or starting it again", async () => {
  const start = vi.fn().mockRejectedValue(new Error("The model did not finish the welcome."));
  const mounted = createMountedPanes([welcome], "main", undefined, {
    "openclaw.setup.welcome.start": start,
  });
  mounted.pane.connectedClient = null;
  const pane = mounted.mount(welcome.key);
  await waitForSolid(() =>
    expect(pane.textContent).toContain("The model did not finish the welcome."),
  );
  expect(pane.state.chatMessages).toEqual([]);
  expect(start).toHaveBeenCalledTimes(1);
});

it.each(["unrelated", "missing", "populated"])("does not start for %s history", async (kind) => {
  const row = kind === "unrelated" ? { ...welcome, key: "agent:main:other" } : welcome;
  const start = vi.fn();
  const read = () => ({
    sessionInfo: kind === "missing" ? undefined : row,
    sessionId: kind === "missing" ? undefined : row.sessionId,
    messages: kind === "populated" ? [message] : [],
  });
  const mounted = createMountedPanes(kind === "missing" ? [] : [row], "main", undefined, {
    "chat.startup": read,
    "chat.history": read,
    "openclaw.setup.welcome.start": start,
  });
  mounted.pane.connectedClient = null;
  const pane = mounted.mount(row.key);
  await waitForSolid(() => expect(pane.transcriptReady).toBe(true));
  await waitForSolid(() => expect(pane.querySelector("textarea")).not.toBeNull());
  expect(start).not.toHaveBeenCalled();
});
