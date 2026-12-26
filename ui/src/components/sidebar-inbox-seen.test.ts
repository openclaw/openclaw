import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";
import { isNewInboxEntry, SidebarInboxSeen } from "./sidebar-inbox-seen.ts";

const owners: SidebarInboxSeen[] = [];

afterEach(() => {
  owners.splice(0).forEach((owner) => owner.dispose());
});

const overload: SidebarAttentionItem = {
  type: "attention",
  category: "system",
  kind: "gatewayOverload",
  icon: "activity",
  label: "Gateway is overloaded",
  detail: "Replies may be slow",
  signature: "gatewayOverload",
  dismissal: null,
  requiresAction: true,
  severity: "error",
  action: { kind: "gatewayHealth", facts: ["Event loop delayed"], canOpenChat: false },
};

function joinRequest(inviteId: string, requestedAt: number): SidebarAttentionItem {
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdRequest",
    icon: "users",
    label: "Sam asked to join",
    detail: "Review the request",
    signature: JSON.stringify(["member", inviteId, requestedAt]),
    dismissal: null,
    requiresAction: true,
    severity: "warning",
    arrivedAtMs: requestedAt * 1000,
    action: { kind: "navigate", routeId: "access" },
  };
}

it("keeps a recurring Gateway overload new after a visit and hides a join request that was seen", async () => {
  let stored: Record<string, unknown> = {};
  const request = vi.fn(async (method: string, params?: unknown) => {
    switch (method) {
      case "users.prefs.get":
        return { status: "ok", entries: stored };
      case "users.prefs.set":
        stored = { ...stored, ...asNullableRecord(asNullableRecord(params)?.entries) };
        return { status: "ok" };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const open = async () => {
    const harness = createGatewayHarness(mockClient(request));
    harness.update({
      hello: {
        type: "hello-ok",
        protocol: 1,
        server: { bootId: "boot-a", connId: "connection-a" },
        auth: { role: "operator", scopes: ["operator.read"] },
        features: { methods: ["users.prefs.get", "users.prefs.set"] },
      },
      selfUser: { id: "bob", identity: { type: "profile", id: "bob" }, name: "Bob" },
    });
    const owner = new SidebarInboxSeen(harness.gateway, () => undefined);
    owners.push(owner);
    await waitForFast(() => expect(owner.record).toBeTruthy());
    return owner;
  };
  const seenRequest = joinRequest("invite-1", 1_700_000_000);
  const newRequest = joinRequest("invite-2", 1_700_000_600);

  const desktop = await open();
  expect([overload, seenRequest].map((entry) => isNewInboxEntry(entry, desktop.record))).toEqual([
    true,
    true,
  ]);
  desktop.markSeen([overload, seenRequest]);
  await waitForFast(() => expect(stored["ui.inbox.seen"]).toBeDefined());
  expect([overload, seenRequest].map((entry) => isNewInboxEntry(entry, desktop.record))).toEqual([
    true,
    false,
  ]);

  const afterReload = await open();
  expect(
    [overload, seenRequest, newRequest].map((entry) => isNewInboxEntry(entry, afterReload.record)),
  ).toEqual([true, false, true]);
});
