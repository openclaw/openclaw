import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { ComputerControlSession } from "./computer-control.ts";

const status = { desktop: { hostName: "Studio", actions: ["setup"] } };
const step = {
  id: "consent",
  type: "select",
  options: [{ label: "Allow and test", value: "allow" }],
};
const start = { sessionId: "fixture", done: false, step };

it.each(["saved", "unchanged", "cleared"])(
  "cancels a retained progress waiter and reconciles %s without replay",
  async (desktopOutcome) => {
    const waiting = createDeferred();
    const request = vi.fn(
      async (method: string, params: unknown, options?: { signal?: AbortSignal }) => {
        switch (method) {
          case "computer.status":
            return status;
          case "wizard.start":
            return start;
          case "wizard.next":
            if (params && typeof params === "object" && "answer" in params) {
              return { done: false, step: { type: "progress", id: "test" } };
            }
            waiting.resolve();
            return new Promise((_, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          case "wizard.cancel":
            return { desktopOutcome };
          default:
            throw new Error(method);
        }
      },
    );
    const session = new ComputerControlSession(createTestGatewayClient(request), () => {});
    await session.refresh();
    await session.start("off");
    await session.start("setup");
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { probe: false, includeDesktop: true },
      { flow: "desktop", desktopAction: "setup" },
    ]);
    const consent = session.step;
    if (!consent) {
      throw new Error("Missing consent");
    }
    const pending = session.answer(consent, "allow");
    await session.answer(consent, "allow");
    await waiting.promise;
    await session.cancel();
    await pending;
    expect(request.mock.calls.slice(2).map(([method, params]) => [method, params])).toEqual([
      ["wizard.next", { sessionId: "fixture", answer: { stepId: "consent", value: "allow" } }],
      ["wizard.next", { sessionId: "fixture" }],
      ["wizard.cancel", { sessionId: "fixture" }],
      ["computer.status", { probe: false, includeDesktop: true }],
    ]);
    expect(session.message).toBe(desktopOutcome);
    expect(session.running).toBe(false);
    await session.start("off");
    expect(request.mock.calls.filter(([method]) => method === "wizard.start")).toHaveLength(
      desktopOutcome === "saved" ? 2 : 1,
    );
  },
);

it.each([
  ["UNAVAILABLE", "SETUP_ADMISSION_BUSY", "busy"],
  ["INVALID_REQUEST", "WIZARD_NOT_FOUND", "expired"],
  ["FORBIDDEN", "MISSING_SCOPE", "unknown"],
])("refreshes status after %s without replaying setup", async (code, detail, message) => {
  const request = vi.fn(async (method: string) => {
    if (method === "computer.status") {
      return status;
    }
    throw Object.assign(new Error(), { code, details: { code: detail } });
  });
  const session = new ComputerControlSession(createTestGatewayClient(request), () => {});
  await session.refresh();
  await session.start("setup");
  expect(session.message).toBe(message);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "computer.status",
    "wizard.start",
    "computer.status",
  ]);
});

it.each(["setup", "test", "repair", "off"] as const)(
  "keeps %s failure context on an immediate error",
  async (action) => {
    const request = vi.fn(async (method: string) =>
      method === "computer.status"
        ? { desktop: { ...status.desktop, selection: "on", actions: [action] } }
        : { done: true, status: "error" },
    );
    const session = new ComputerControlSession(createTestGatewayClient(request), () => {});
    await session.refresh();
    await session.start(action);
    expect(session.message).toBe(action === "off" ? "offFailed" : "failed");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "computer.status",
      "wizard.start",
      "computer.status",
    ]);
  },
);

it("cancels a late start on the original client without presenting its consent", async () => {
  const pending = createDeferred<typeof start>();
  const request = vi.fn(async (method: string) =>
    method === "computer.status" ? status : method === "wizard.start" ? pending.promise : {},
  );
  const session = new ComputerControlSession(createTestGatewayClient(request), () => {});
  await session.refresh();
  const run = session.start("setup");
  session.dispose();
  pending.resolve(start);
  await run;
  expect(request).toHaveBeenLastCalledWith("wizard.cancel", { sessionId: "fixture" });
  expect(session.step).toBeUndefined();
});
