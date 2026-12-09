/** @vitest-environment node */
import { afterEach, expect, it, vi } from "vitest";
import { createGatewayConnectionTrace } from "./gateway-connection-trace.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("is off by default and omits raw close reasons when enabled", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  expect(createGatewayConnectionTrace()).toBeUndefined();
  vi.stubGlobal("window", { location: { search: "?gatewayTrace=1" } });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const trace = createGatewayConnectionTrace();
  expect(trace).toBeDefined();
  trace?.("local-close", "protocol", 4000, "private details");
  const line = info.mock.calls[0]?.[0] as string;
  expect(JSON.parse(line.slice("[gateway-trace] ".length))).toMatchObject({
    generation: expect.any(Number),
    atMs: expect.any(Number),
    phase: "local-close",
    initiator: "protocol",
    code: 4000,
    reason: "other",
  });
  expect(line).not.toContain("private details");
});
