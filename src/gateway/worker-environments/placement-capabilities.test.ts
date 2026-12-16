import { expect, it } from "vitest";
import {
  resolveWorkerPlacementCapabilities,
  resolveWorkerPlacementRuntimeChangeError,
} from "./placement-capabilities.js";

const placement = { executionMode: "remote-exec", state: "active" } as const;
const device = (inference?: string) => ({
  providerId: "device",
  profileSnapshot: { settings: { device: "build-mac", ...(inference ? { inference } : {}) } },
});

it("refuses switching a worker-inference device placement to the OpenClaw runtime", () => {
  const openclaw = resolveWorkerPlacementCapabilities("openclaw");

  expect(
    resolveWorkerPlacementRuntimeChangeError(
      placement,
      openclaw,
      "Session s",
      false,
      device("worker"),
    ),
  ).toContain("worker-local inference, which OpenClaw runtimes don't support");
  expect(
    resolveWorkerPlacementRuntimeChangeError(
      placement,
      openclaw,
      "Session s",
      false,
      device("bogus"),
    ),
  ).toContain("worker-local inference");
  expect(
    resolveWorkerPlacementRuntimeChangeError(placement, openclaw, "Session s", false, device()),
  ).toBeUndefined();
  expect(
    resolveWorkerPlacementRuntimeChangeError(
      placement,
      { executionMode: "remote-exec" },
      "Session s",
      false,
      device("worker"),
    ),
  ).toBeUndefined();
});
