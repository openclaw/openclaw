import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { phase } from "../../../test-helpers/solid-menu.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createSessionContext } from "../chat-application-context.test-support.ts";
import { createSessionCapabilityFixture } from "../chat-session-capability.test-support.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatNotice } from "./chat-notice-view.tsx";

it.each(["ready", "error"] as const)(
  "settles complete retry facts before publishing the notice: %s",
  async (outcome) => {
    const key = "agent:main:retry";
    const resetAt = Date.now() + 120_000;
    const session = createDeferred<{ session: GatewaySessionRow }>();
    let response = session.promise;
    const readySession: GatewaySessionRow = {
      key,
      kind: "direct",
      modelProvider: "fixture",
      model: "current",
      lastSubmittedModel: { provider: "fixture", model: "current" },
    };
    const client = createTestGatewayClient((method) =>
      method === "cron.status"
        ? { enabled: true }
        : {
            jobs: [],
            total: 0,
            offset: 0,
            limit: 200,
            hasMore: false,
            nextOffset: null,
            snapshotRevision: "current",
          },
    );
    const context = createSessionContext(
      client,
      createSessionCapabilityFixture({ describe: () => response }),
    );
    const provider = createSolidApplicationContextProvider(context);
    const onRetryRun = vi.fn();
    const view = mountSolid(
      () => (
        <ChatLazyBoundary fallback={<span>Reading retry facts</span>}>
          <ChatNotice
            item={{
              kind: "notice",
              key: "failure",
              label: "",
              text: "",
              timestamp: 1,
              runError: {
                runId: "failed-run",
                summary: "Quota exhausted",
                cause: {
                  provider: "fixture",
                  failoverReason: "rate_limit",
                  rateLimitResetAt: resetAt,
                },
              },
            }}
            recovery={{
              sessionKey: key,
              currentAgentId: "main",
              selectedSession: { key, kind: "direct", rowMode: "compact" },
              failureActionsRunId: "failed-run",
              onRetryRun,
            }}
          />
        </ChatLazyBoundary>
      ),
      { wrapper: provider.wrapper },
    );
    await waitForSolid(() => {
      expect(view.queryByText("Reading retry facts")).not.toBeNull();
      expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(view.queryByRole("button", { name: /^Try at / })).toBeNull();
    });
    if (outcome === "ready") {
      session.resolve({ session: readySession });
      await waitForSolid(() =>
        expect(view.getByRole("button", { name: /^Try at / })).not.toBeNull(),
      );
    } else {
      session.reject(new Error("Descriptor read unavailable"));
      await waitForSolid(() =>
        expect(view.getByText("Couldn’t check scheduled retry. Try again.")).not.toBeNull(),
      );
    }
    const toggle = view.container.querySelector<HTMLButtonElement>(".chat-run-failure__toggle")!;
    const panel = view.container.querySelector<HTMLElement>(".chat-run-failure__panel")!;
    await userEvent.click(toggle);
    await phase(panel, "open");
    expect(panel.ownerDocument).toBe(toggle.ownerDocument);
    await userEvent.keyboard("{Escape}");
    await phase(panel, "hidden");
    view.getByRole("button", { name: "Try again" }).click();
    expect(onRetryRun).toHaveBeenCalledWith("failed-run");
    expect(view.container.querySelector(".chat-run-failure__log")?.textContent).toBe(
      "Quota exhausted",
    );
    if (outcome === "error") {
      response = Promise.resolve({ session: readySession });
      view.getByText("Couldn’t check scheduled retry. Try again.").click();
      await waitForSolid(() =>
        expect(view.getByRole("button", { name: /^Try at / })).not.toBeNull(),
      );
    }
  },
);
