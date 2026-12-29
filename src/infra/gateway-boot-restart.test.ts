import { expect, it } from "vitest";
import { describeGatewayBootRestart } from "./gateway-boot-restart.js";

it("classifies why the Gateway is starting from its predecessor boot", () => {
  const describe = (outcome: string | null, reason: string | null, startupReason?: string) =>
    describeGatewayBootRestart({ outcome, reason, startup_reason: startupReason ?? null });
  expect(describeGatewayBootRestart(undefined)).toEqual({ kind: "first_start" });
  expect(describe(null, null)).toEqual({ kind: "crash", previousExit: "unclean" });
  expect(describe("startup_failed", "gateway.port_in_use: listen failed")).toEqual({
    kind: "crash",
    previousExit: "startup_failed",
    reason: "gateway.port_in_use",
  });
  expect(
    describe(
      "clean_stop",
      "restart (SIGUSR2: update.run); gateway.restart_startup_request_timeout",
    ),
  ).toEqual({ kind: "update", previousExit: "clean_stop", reason: "update.run" });
  expect(
    describe("planned_restart", "restart (SIGUSR2: config reload: gateway.port, gateway.bind)"),
  ).toEqual({ kind: "config", previousExit: "planned_restart", reason: "config reload" });
  expect(describe("forced_stop", "gateway.stop_close_failed")).toEqual({
    kind: "crash",
    previousExit: "forced_stop",
    reason: "gateway.stop_close_failed",
  });
  expect(describe("startup_failed", "Invalid bind host 10.0.0.300 (custom)")).toEqual({
    kind: "crash",
    previousExit: "startup_failed",
  });
  expect(
    describe(
      "startup_failed",
      "Tailscale backend is stopped; start Tailscale and retry.",
      "gateway.tailscale_backend_stopped",
    ),
  ).toEqual({
    kind: "crash",
    previousExit: "startup_failed",
    reason: "gateway.tailscale_backend_stopped",
  });
  expect(describe("planned_restart", "restart (SIGUSR2: config.apply)")).toEqual({
    kind: "config",
    previousExit: "planned_restart",
    reason: "config.apply",
  });
  expect(describe("planned_restart", "restart (SIGUSR2: configCustomerA)")).toEqual({
    kind: "manual",
    previousExit: "planned_restart",
  });
  expect(describe("clean_stop", "stop (SIGTERM)")).toEqual({
    kind: "manual",
    previousExit: "clean_stop",
    reason: "SIGTERM",
  });
});
