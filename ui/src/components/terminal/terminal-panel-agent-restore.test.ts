/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import {
  createTerminalController,
  defineTestTerminalPanelElement,
  terminalOpenResult,
  type CreateGhosttyTerminalMock,
} from "./terminal-panel.test-support.ts";
import { terminalIntentQueue } from "./terminal-pending-actions.ts";

const createGhosttyTerminalMock: CreateGhosttyTerminalMock = vi.fn();

defineTestTerminalPanelElement(createGhosttyTerminalMock);

beforeEach(async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  await i18n.setLocale("en");
});

afterEach(() => {
  createGhosttyTerminalMock.mockReset();
  vi.unstubAllGlobals();
});

/** An embedded panel whose one listed session is the session it opens. */
function embeddedSessionClient(sessionId: string): TerminalGatewayClient {
  createGhosttyTerminalMock.mockResolvedValue(createTerminalController());
  const session = terminalOpenResult(sessionId);
  return {
    forceReconnect() {},
    // SAFETY: The fixture returns the declared response for each terminal method.
    request: async <T>(method: string) =>
      (method === "terminal.open"
        ? session
        : method === "terminal.list"
          ? { sessions: [{ ...session, attached: true, createdAtMs: 1 }] }
          : { ok: true }) as T,
    addEventListener: () => () => {},
  };
}

it("shows the terminal an agent requested before the embedded panel mounted", async () => {
  const { TerminalPanelHost } = await import("./terminal-panel-registration.tsx");
  const client = embeddedSessionClient("agent-requested-session");
  // screen terminal_show on a chat route queues a restore before the side panel exists.
  await terminalIntentQueue.queue(
    { kind: "restore", agentId: null },
    { deferUntilHostChange: true },
  );
  const container = document.body.appendChild(document.createElement("div"));
  const mounted = mountSolid(
    () => TerminalPanelHost({ client, available: true, embedded: true, mobile: false }),
    { container },
  );
  try {
    await waitForFast(() => expect(container.querySelector(".tp-composer input")).not.toBeNull());
    expect(container.querySelector(".tp-viewport--covered")).toBeNull();
    await waitForFast(() => expect(terminalIntentQueue.hasActions).toBe(false));
  } finally {
    container.querySelector("openclaw-terminal-panel")?.closeTerminalPanel();
    mounted.unmount();
    container.remove();
  }
});
