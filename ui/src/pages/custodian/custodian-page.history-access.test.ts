/* @vitest-environment jsdom */

import type { SystemChangesListResult } from "@openclaw/gateway-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { createContext, mountPage } from "./custodian-page.test-harness.ts";

function historyTrigger(page: HTMLElement) {
  return page.querySelector<HTMLButtonElement>(".custodian__history-toggle");
}

describe("Custodian change History access", () => {
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it("does not offer advertised administrative History to a read-only operator", async () => {
    const request = vi.fn();
    const harness = createContext(request, ["openclaw.chat", "openclaw.changes.list"]);
    const hello = harness.context.gateway.snapshot.hello!;
    harness.setGatewaySnapshot({
      hello: { ...hello, auth: { ...hello.auth, scopes: ["operator.read"] } },
    });
    const { page } = await mountPage(harness.context, { onboarding: false });

    await waitForFast(() => expect(page.querySelector(".custodian__error")).not.toBeNull());
    expect(page.querySelector(".custodian__history-toggle")).toBeNull();
    expect(request).not.toHaveBeenCalledWith("openclaw.changes.list", expect.anything());
  });

  it("retains and can close admitted History through a same-client reconnect", async () => {
    const pending = createDeferred<SystemChangesListResult>();
    const request = vi.fn((method: string) =>
      method === "openclaw.changes.list"
        ? pending.promise
        : Promise.resolve({ sessionId: "custodian-session", reply: "Ready.", action: "none" }),
    );
    const harness = createContext(request, ["openclaw.chat", "openclaw.changes.list"]);
    const { page } = await mountPage(harness.context, { onboarding: false });
    historyTrigger(page)?.click();
    await waitForFast(() =>
      expect(page.querySelector(".custodian__history")?.getAttribute("aria-busy")).toBe("true"),
    );
    const summary = "Settings updated synthetic configuration";
    pending.resolve({
      entries: [
        {
          id: "config-audit:retained",
          at: 1_700_000_000_000,
          kind: "config-write",
          source: "config-rpc",
          summary,
        },
      ],
    });
    await waitForFast(() =>
      expect(page.querySelector(".custodian__history")?.textContent).toContain(summary),
    );

    harness.setGatewaySnapshot({ phase: "reconnecting" });
    await page.updateComplete;
    expect(historyTrigger(page)?.getAttribute("aria-expanded")).toBe("true");
    expect(page.querySelector(".custodian__history")?.textContent).toContain(summary);
    historyTrigger(page)?.click();
    await page.updateComplete;
    expect(page.querySelector(".custodian__history")).toBeNull();
    expect(historyTrigger(page)?.disabled).toBe(true);

    harness.setGatewaySnapshot({ phase: "connected" });
    await waitForFast(() => expect(historyTrigger(page)?.disabled).toBe(false));
    expect(
      request.mock.calls.filter(([method]) => method === "openclaw.changes.list"),
    ).toHaveLength(1);
  });
});
