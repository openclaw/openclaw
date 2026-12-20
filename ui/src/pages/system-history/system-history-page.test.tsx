/* @vitest-environment jsdom */
import type { SystemChangesListResult } from "@openclaw/gateway-protocol";
import { GATEWAY_SERVER_CAPS } from "@openclaw/gateway-protocol/frame-guards";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { SystemHistoryPage } from "./system-history-page.tsx";
import { createContext } from "./test-support.ts";
const methods = ["openclaw.changes.list", "openclaw.chat.history"];
const entry = {
  id: "change",
  at: 1700000000000,
  kind: "config-write" as const,
  source: "config-rpc" as const,
  summary: "Changed plugin settings",
  changedPaths: ["plugins.entries.example.enabled"],
};
function mount(harness: ReturnType<typeof createContext>) {
  return mountSolid(() => <SystemHistoryPage />, {
    wrapper: createSolidApplicationContextProvider(harness.context).wrapper,
  });
}
it("reviews and answers the saved browser's proposal only after explicit admin actions", async () => {
  const key = "openclaw.custodian.session.v1";
  vi.stubGlobal("localStorage", createStorageMock());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  localStorage.setItem(key, "legacy-browser");
  const more = createDeferred<SystemChangesListResult>();
  const changes = vi
    .fn()
    .mockResolvedValueOnce({ entries: [entry], nextCursor: "older" })
    .mockReturnValueOnce(more.promise)
    .mockResolvedValueOnce({ entries: [{ ...entry, summary: "Decision recorded" }] });
  const request = vi.fn(async (method: string, params: { reviewPending?: unknown }) => {
    if (method === "openclaw.changes.list") {
      return changes(params);
    }
    if (method === "openclaw.chat.history") {
      return { turns: [] };
    }
    return params.reviewPending === "inspect"
      ? {
          sessionId: "legacy-browser",
          action: "none",
          reply: "Change city to New  York?\nThis updates the plugin.",
          proposalId: "live-decision",
        }
      : { sessionId: "legacy-browser", action: "none", reply: "Denied. No change." };
  });
  const view = mount(
    createContext(request, [...methods, "openclaw.chat"], {
      gatewayCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_REVIEW_PENDING],
    }),
  );
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
  await waitForSolid(() => expect(button("Check for a pending change")).toBeDefined());
  expect(request.mock.calls.some(([method]) => method === "openclaw.chat")).toBe(false);
  button("Check for a pending change")!.click();
  await waitForSolid(() =>
    expect(
      view.container.querySelector("[role=status].system-history__transcript")?.textContent,
    ).toBe("Change city to New  York?\nThis updates the plugin."),
  );
  await waitForSolid(() => expect(button("Load more")).toBeDefined());
  button("Load more")!.click();
  button("Deny")!.click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Denied. No change."));
  expect(changes).toHaveBeenCalledTimes(2);
  more.resolve({ entries: [] });
  await waitForSolid(() => expect(view.container.textContent).toContain("Decision recorded"));
  expect(changes.mock.calls).toEqual([
    [{ limit: 50 }],
    [{ limit: 50, beforeCursor: "older" }],
    [{ limit: 50 }],
  ]);
  expect(request.mock.calls.filter(([method]) => method === "openclaw.chat")).toEqual([
    ["openclaw.chat", { sessionId: "legacy-browser", reviewPending: "inspect" }],
    [
      "openclaw.chat",
      {
        sessionId: "legacy-browser",
        reviewPending: { proposalId: "live-decision", decision: "deny" },
      },
    ],
  ]);
});
it("requires separate consent for a follow-up and opens the resulting agent chat", async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  localStorage.setItem("openclaw.custodian.session.v1", "browser");
  const decisions = vi
    .fn()
    .mockResolvedValueOnce({
      action: "none",
      reply: "Review the first change",
      proposalId: "first",
    })
    .mockResolvedValueOnce({ action: "none", reply: "Review the follow-up", proposalId: "second" })
    .mockResolvedValueOnce({
      action: "open-agent",
      reply: "Agent ready",
      agentId: "helper",
      agentDraft: "hatch",
    });
  const request = vi.fn((method: string, params: unknown) =>
    method === "openclaw.chat"
      ? decisions(params)
      : Promise.resolve(method === "openclaw.changes.list" ? { entries: [] } : { turns: [] }),
  );
  const harness = createContext(request, [...methods, "openclaw.chat"], {
    gatewayCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_REVIEW_PENDING],
  });
  const view = mount(harness);
  async function click(label: string) {
    const button = () =>
      [...view.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    await waitForSolid(() => expect(button()).toBeDefined());
    button()!.click();
  }
  await click("Check for a pending change");
  await click("Allow once");
  await waitForSolid(() => expect(view.container.textContent).toContain("Review the follow-up"));
  expect(decisions).toHaveBeenCalledTimes(2);
  await click("Allow once");
  await waitForSolid(() =>
    expect(harness.context.navigate).toHaveBeenCalledWith("chat", {
      pathname: "/chat/helper",
      search: "?draft=Wake+up%2C+my+friend%21",
    }),
  );
  expect(decisions.mock.calls).toEqual([
    [{ sessionId: "browser", reviewPending: "inspect" }],
    [{ sessionId: "browser", reviewPending: { proposalId: "first", decision: "allow-once" } }],
    [{ sessionId: "browser", reviewPending: { proposalId: "second", decision: "allow-once" } }],
  ]);
});
it("removes a displayed review when another tab clears the saved session", async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const key = "openclaw.custodian.session.v1";
  localStorage.setItem(key, "browser");
  const request = vi
    .fn()
    .mockResolvedValue({ action: "none", reply: "Review the change", proposalId: "pending" });
  const view = mount(
    createContext(request, ["openclaw.chat"], {
      gatewayCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_REVIEW_PENDING],
    }),
  );
  const button = () =>
    [...view.container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Check for a pending change",
    );
  await waitForSolid(() => expect(button()).toBeDefined());
  button()!.click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Allow once"));
  localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent("storage", { key }));
  await waitForSolid(() => expect(view.container.textContent).not.toContain("Allow once"));
  expect(request).toHaveBeenCalledTimes(1);
});
it("keeps expanded changes through a rejected page read and retries without starting an assistant", async () => {
  const more = createDeferred<SystemChangesListResult>();
  const reads = vi
    .fn()
    .mockResolvedValueOnce({ entries: [entry], nextCursor: "next" })
    .mockReturnValueOnce(more.promise)
    .mockResolvedValueOnce({ entries: [{ ...entry, summary: "Read recovered" }] });
  const request = vi.fn((method: string) =>
    method === "openclaw.changes.list"
      ? reads()
      : Promise.resolve({
          turns: [{ role: "assistant", text: "Earlier setup", at: 1700000000000 }],
        }),
  );
  const view = mount(createContext(request, methods));
  await waitForSolid(() => expect(view.container.textContent).toContain(entry.summary));
  const details = view.container.querySelector<HTMLDetailsElement>(
    ".system-history__change-paths",
  )!;
  details.open = true;
  view.container.querySelector<HTMLButtonElement>(".system-history__history-more")!.click();
  more.reject(new Error("Read interrupted"));
  await waitForSolid(() => expect(view.container.textContent).toContain("Read interrupted"));
  expect(details.open).toBe(true);
  expect(view.container.querySelector(".system-history__change-paths")).toBe(details);
  view.container.querySelector<HTMLButtonElement>(".system-history__history-error button")!.click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Read recovered"));
  expect(request.mock.calls.every(([method]) => methods.includes(method))).toBe(true);
});
it("hides old machine history and issues no reads when the same connection becomes a restricted viewer", async () => {
  const request = vi.fn((method: string) =>
    Promise.resolve(method === methods[0] ? { entries: [entry] } : { turns: [] }),
  );
  const harness = createContext(request, methods);
  const view = mount(harness);
  await waitForSolid(() => expect(view.container.textContent).toContain(entry.summary));
  const hello = harness.context.gateway.snapshot.hello!;
  request.mockClear();
  harness.setGatewaySnapshot({
    selfUser: { id: "reader", name: "Reader" },
    hello: { ...hello, auth: { role: "operator", scopes: ["operator.read"] } },
  });
  await waitForSolid(() => expect(view.container.textContent).toContain("administrator access"));
  expect(view.container.textContent).not.toContain(entry.summary);
  expect(request).not.toHaveBeenCalled();
});
