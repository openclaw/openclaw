import { expect, it, onTestFinished, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createSessionCapability } from "./index.ts";
import {
  createGatewayHarness,
  sessionChangedEvent,
  sessionsResult,
} from "./session-capability.test-support.ts";

it("holds automatic roster reads across cold hello and reconnect until the drawer opens", async () => {
  const request = vi.fn(async (method: string) =>
    method === "sessions.list" ? sessionsResult([]) : {},
  );
  const harness = createGatewayHarness({ request } as unknown as GatewayBrowserClient);
  const sessions = createSessionCapability(
    harness.gateway,
    { state: { selectedId: "main" }, subscribe: () => () => undefined },
    { deferInitialRoster: true },
  );
  onTestFinished(() => sessions.dispose());
  const lists = () => request.mock.calls.filter(([method]) => method === "sessions.list");
  harness.publish(true);
  harness.emitEvent(sessionChangedEvent("agent:main:main"));
  harness.publish(false);
  harness.publish(true);
  expect(lists()).toHaveLength(0);

  sessions.setAutomaticRosterDeferred?.(false);
  sessions.setAutomaticRosterDeferred?.(false);
  await vi.waitFor(() => expect(lists()).toHaveLength(1));
});
