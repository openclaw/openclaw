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
  ["setup", "busy", "UNAVAILABLE", "SETUP_ADMISSION_BUSY"],
  ["setup", "expired", "INVALID_REQUEST", "WIZARD_NOT_FOUND"],
  ["setup", "unknown", "FORBIDDEN", "MISSING_SCOPE"],
  ["setup", "failed", undefined, undefined],
  ["test", "failed", undefined, undefined],
  ["off", "offFailed", undefined, undefined],
] as const)("refreshes %s once without replay after %s", async (action, message, code, detail) => {
  const request = vi.fn(async (method: string) => {
    if (method === "computer.status") {
      return { desktop: { ...status.desktop, selection: "on", actions: [action] } };
    }
    if (code) {
      throw Object.assign(new Error(), { code, details: { code: detail } });
    }
    return { done: true, status: "error" };
  });
  const session = new ComputerControlSession(createTestGatewayClient(request), () => {});
  await session.refresh();
  await session.start(action);
  expect(session.message).toBe(message);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "computer.status",
    "wizard.start",
    "computer.status",
  ]);
});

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
