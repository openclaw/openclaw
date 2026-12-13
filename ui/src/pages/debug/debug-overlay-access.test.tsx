import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { DebugOverlayContent } from "./debug-overlay-content.tsx";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function createDiagnosticsContext(
  request: (method: string) => Promise<unknown>,
  scopes: readonly string[],
  capabilities?: string[],
): ApplicationContext {
  const { gateway, publish } = createApplicationGateway();
  const hello = gatewayHelloForMethods(["system.info"], scopes);
  publish({
    ...gateway.snapshot,
    phase: "connected",
    // SAFETY: Diagnostics only use the request method on this client fixture.
    client: { request } as unknown as GatewayBrowserClient,
    hello: { ...hello, features: { ...hello.features, capabilities } },
  });
  Object.assign(gateway, { eventLog: [], subscribeEventLog: () => () => undefined });
  // SAFETY: This renderer only consumes the Gateway context capability.
  return { gateway } as ApplicationContext;
}

it("shows unavailable vitals and pauses the compact tray for session-only connections", async () => {
  vi.useFakeTimers();
  const request = vi.fn(async (method: string) =>
    method === "sessions.list" ? { sessions: [] } : { lanes: [], dynamic: null },
  );
  const context = createDiagnosticsContext(request, ["operator.sessions.read"]);
  const [minimized, setMinimized] = createSignal(false);
  const { container: content } = mountSolid(() => (
    <DebugOverlayContent context={context} minimized={minimized()} />
  ));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  const status = [...content.querySelectorAll(".debug-overlay__section")].find(
    (section) => section.querySelector("h3")?.textContent?.trim() === "Event loop / status",
  );
  expect(status?.textContent).toContain("Unavailable");
  expect(request.mock.calls.some(([method]) => method === "system.info")).toBe(false);
  expect(request.mock.calls.some(([method]) => method === "diagnostics.lanes")).toBe(false);
  setMinimized(true);
  flush();
  const count = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(count);
  expect(content.querySelector(".debug-overlay__compact-loading")?.textContent).toContain(
    "Unavailable",
  );
});

it("retires the previous Gateway before expanding replacement diagnostics in the same turn", async () => {
  vi.useFakeTimers();
  const previousRequest = vi.fn(async () => ({}));
  const replacementRequest = vi.fn(async (method: string) => {
    if (method === "system.info") {
      return { eventLoop: { cpuCoreRatio: 0.25 } };
    }
    return method === "sessions.list" ? { sessions: [] } : { lanes: [], dynamic: null };
  });
  const [context, setContext] = createSignal(
    createDiagnosticsContext(previousRequest, ["operator.sessions.read"]),
  );
  const [minimized, setMinimized] = createSignal(true);
  const { container } = mountSolid(() => (
    <DebugOverlayContent context={context()} minimized={minimized()} />
  ));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(container.querySelector(".debug-overlay__compact-loading")?.textContent).toContain(
    "Unavailable",
  );

  setContext(createDiagnosticsContext(replacementRequest, ["operator.read"]));
  setMinimized(false);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  flush();

  expect(previousRequest).not.toHaveBeenCalled();
  expect(container.querySelector(".gateway-vital--cpu")?.textContent).toContain("0.25 cores");
});

it("marks session health busy until the first system.info resolves", async () => {
  const pending = Promise.withResolvers<unknown>();
  const context = createDiagnosticsContext(
    async (method) =>
      method === "system.info"
        ? pending.promise
        : method === "sessions.list"
          ? { sessions: [] }
          : { lanes: [], dynamic: null },
    ["operator.read"],
  );
  const { container } = mountSolid(() => (
    <DebugOverlayContent context={context} minimized={false} />
  ));
  const section = () =>
    [...container.querySelectorAll("section")].find(
      (el) => el.querySelector("h3")?.textContent === "Session / Chat Health",
    );
  expect(section()?.getAttribute("aria-busy")).toBe("true");
  expect(section()?.textContent).not.toContain("Unavailable");
  pending.resolve({});
  await vi.waitFor(() => {
    flush();
    expect(section()?.getAttribute("aria-busy")).toBe("false");
    expect(section()?.textContent).toContain("Unavailable");
  });
});

it.each([
  {
    kind: "older Gateway",
    health: undefined,
    values: ["—", "—", "—", "—"],
    tones: ["unavailable", "unavailable", "unavailable", "unavailable"],
  },
  {
    kind: "empty window",
    health: {
      stuckCount: 0,
      turnErrors: 0,
      replyLatency: { p95Ms: null, sampleCount: 0 },
      pendingQueue: { depth: 0, maxWaitMs: 0 },
    },
    values: ["0", "0", "—", "0"],
    tones: ["ok", "ok", "empty", "ok"],
  },
  {
    kind: "aggregate only",
    health: {
      stuckCount: 1,
      turnErrors: 2,
      replyLatency: { p95Ms: 30000, sampleCount: 42 },
      pendingQueue: { depth: 5, maxWaitMs: 30000 },
    },
    values: ["1", "2", null, "5"],
    tones: ["warn", "warn", "warn", "warn"],
  },
  {
    kind: "admin with samples",
    health: {
      stuckCount: 3,
      stuckSamples: [{ sessionKey: "agent:demo:chat", idleMs: 155000 }],
      turnErrors: 5,
      replyLatency: { p95Ms: 130000, sampleCount: 8 },
      pendingQueue: { depth: 4, maxWaitMs: 120000 },
    },
    values: ["3", "5", null, "4"],
    tones: ["critical", "critical", "critical", "critical"],
  },
])(
  "shows session health above status with one system read: $kind",
  async ({ kind, health, values, tones }) => {
    vi.useFakeTimers();
    const request = vi.fn(async (method: string) =>
      method === "system.info"
        ? { sessionHealth: health }
        : method === "sessions.list"
          ? { sessions: [] }
          : { lanes: [], dynamic: null },
    );
    const context = createDiagnosticsContext(
      request,
      [kind === "admin with samples" ? "operator.admin" : "operator.read"],
      kind === "older Gateway" ? undefined : ["system-info-session-health"],
    );
    const { container } = mountSolid(() => (
      <DebugOverlayContent context={context} minimized={false} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    flush();
    const section = [...container.querySelectorAll("section")].find(
      (el) => el.querySelector("h3")?.textContent === "Session / Chat Health",
    );
    expect(section?.nextElementSibling?.querySelector("h3")?.textContent).toBe(
      "Event loop / status",
    );
    const cards = [...(section?.querySelectorAll<HTMLElement>(".session-health__card") ?? [])];
    expect(cards.map((card) => card.dataset.tone)).toEqual(tones);
    for (const [i, value] of values.entries()) {
      if (value !== null) {
        expect(cards[i]?.querySelector("dd")?.textContent).toBe(value);
      }
    }
    expect(cards[2]?.textContent).toContain(
      health ? `Samples: ${health.replyLatency.sampleCount}` : "Unavailable",
    );
    expect(
      section
        ?.querySelector(".session-health__samples")
        ?.textContent?.includes("agent:demo:chat") ?? false,
    ).toBe(kind === "admin with samples");
    expect(request.mock.calls.filter(([m]) => m === "system.info")).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      "system.info",
      kind === "older Gateway" ? {} : { includeSessionHealth: true },
      expect.anything(),
    );
  },
);
