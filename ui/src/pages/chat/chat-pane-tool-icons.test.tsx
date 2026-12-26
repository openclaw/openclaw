/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-tool-icons.test/"} */
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import * as iconLoader from "../plugins/icon-loader.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { ChatPaneView } from "./chat-pane.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

afterEach(() => vi.restoreAllMocks());

it.each(["history", "live", "bridge"] as const)(
  "renders %s tool artwork outside the capped session list",
  async (mode) => {
    installTranscriptDomMocks();
    onTestFinished(resetTranscriptTestDom);
    const sessionKey = "agent:main:older-chat";
    const sessionInfo: GatewaySessionRow = {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      agentId: "main",
      sessionId: "older-session",
    };
    const history = async () => ({
      sessionInfo,
      sessionId: sessionInfo.sessionId,
      messages:
        mode !== "history"
          ? [{ role: "user", content: "Check the meeting", timestamp: 1 }]
          : [
              {
                role: "assistant",
                timestamp: 1,
                content: [
                  { type: "toolCall", id: "example-call", name: "example_tool", arguments: {} },
                ],
              },
              { role: "assistant", content: "Meeting checked.", timestamp: 2, stopReason: "stop" },
              {
                role: "system",
                timestamp: 3,
                __openclaw: {
                  id: "compact",
                  seq: 3,
                  kind: "compaction",
                  tokensBefore: 80000,
                  tokensAfter: 20000,
                },
              },
            ],
    });
    const fixture = createMountedPanes([], "main", undefined, {
      "chat.history": history,
      "chat.startup": history,
    });
    const snapshot = fixture.context.gateway.snapshot;
    fixture.pane.applyGatewaySnapshot({
      ...snapshot,
      hello: gatewayHelloForMethods([
        ...(snapshot.hello?.features?.methods ?? []),
        "plugins.list",
        "tools.effective",
      ]),
    });
    const client = expectDefined(fixture.context.gateway.snapshot.client, "pane Gateway client");
    const originalRequest = client.request.bind(client);
    const request = vi.spyOn(client, "request").mockImplementation(async (method, ...args) => {
      if (method === "tools.effective") {
        return {
          agentId: "main",
          profile: "full",
          groups: [
            {
              id: "plugin",
              label: "Tools",
              source: "plugin",
              tools: [
                {
                  id: "example_tool",
                  label: "Example",
                  description: "",
                  rawDescription: "",
                  pluginId: "example",
                  source: "plugin",
                },
              ],
            },
          ],
        };
      }
      if (method === "plugins.list") {
        return {
          plugins: [
            {
              id: "example",
              name: "Example",
              installed: true,
              enabled: true,
              state: "enabled",
              hasIcon: true,
              hasActivityIcon: true,
            },
          ],
          diagnostics: [],
          mutationAllowed: false,
        };
      }
      return originalRequest(method, ...args);
    });
    const artworkRequested = Promise.withResolvers<void>();
    vi.spyOn(iconLoader, "fetchPluginActivityIconBlobUrl").mockImplementation(async () => {
      artworkRequested.resolve();
      return "blob:tool-icon";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const container = document.body.appendChild(createApplicationContextProvider(fixture.context));
    onTestFinished(() => container.remove());
    const view = mountSolid(
      () => (
        <ApplicationProvider value={fixture.context}>
          <ChatPaneView paneId="tool-icons" sessionKey={sessionKey} active />
        </ApplicationProvider>
      ),
      { container },
    );
    onTestFinished(view.unmount);
    const artworkMethods = () =>
      request.mock.calls.filter(
        ([method]) => method === "plugins.list" || method === "tools.effective",
      );
    if (mode !== "history") {
      await waitForSolid(() => expect(view.container.textContent).toContain("Check the meeting"));
      expect(artworkMethods()).toHaveLength(0);
      const runId = "meeting-run";
      fixture.emitGatewayEvent("chat", {
        sessionKey,
        runId,
        state: "delta",
        deltaText: "Checking",
        message: { role: "assistant", content: [{ type: "text", text: "Checking" }] },
      });
      fixture.emitGatewayEvent("session.tool", {
        sessionKey,
        agentId: "main",
        runId,
        seq: 2,
        ts: Date.now(),
        stream: "tool",
        data: {
          phase: "start",
          toolCallId: "example-call",
          name: mode === "bridge" ? "tool_call" : "example_tool",
          args: mode === "bridge" ? { id: "example_tool", args: {} } : {},
        },
      });
    }
    const summary = await waitForSolid(() =>
      expectDefined(
        view.container.querySelector(
          "button.chat-tool-msg-summary:enabled, button.chat-activity-group__summary:enabled",
        ),
        "tool summary",
      ),
    );
    if (mode === "history") {
      await Promise.resolve();
      expect(artworkMethods()).toHaveLength(0);
      const compact = await waitForSolid(() =>
        expectDefined(
          view.container.querySelector<HTMLElement>(".chat-compaction-activity > summary"),
          "saved compaction",
        ),
      );
      expect(compact).not.toBe(summary);
      compact.focus();
      compact.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      compact.click();
      await waitForSolid(() =>
        expect(view.container.textContent).toContain("saved 60k tokens (75%)"),
      );
      expect(artworkMethods()).toHaveLength(0);
      expect(summary.isConnected).toBe(true);
      expect(summary.matches(":disabled")).toBe(false);
      summary.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      summary.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    }
    await waitForSolid(() => expect(artworkMethods()).toHaveLength(2));
    await artworkRequested.promise;
    expect(artworkMethods()).toHaveLength(2);
    expect(request).toHaveBeenCalledWith(
      "tools.effective",
      { sessionKey, agentId: "main" },
      expect.anything(),
    );
    await waitForSolid(() =>
      expect(view.container.querySelector('img[src="blob:tool-icon"]')).not.toBeNull(),
    );
  },
);
