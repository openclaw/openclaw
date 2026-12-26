import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import {
  isNewInboxEntry,
  type SidebarAttentionItem,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import { SidebarInboxSeen } from "./sidebar-inbox-seen.ts";
import { inboxMention } from "./sidebar-inbox.test-support.ts";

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
  recurring: true,
};

const automationReset: SidebarAttentionItem = {
  type: "attention",
  category: "system",
  kind: "automationReset",
  icon: "automations",
  label: "2 automations paused",
  detail: "Review them",
  signature: "automationReset",
  dismissal: null,
  requiresAction: true,
  severity: "warning",
  action: { kind: "navigate", routeId: "cron", search: "?paused" },
  recurring: true,
};

const missingCredentials: SidebarAttentionItem = {
  type: "attention",
  category: "system",
  kind: "modelAuthExpired",
  icon: "plug",
  label: "Anthropic",
  detail: "Missing",
  signature: "anthropic",
  dismissal: { kind: "modelAuthExpired", signature: "anthropic\nprovider:null" },
  requiresAction: true,
  severity: "error",
  recurring: true,
  action: {
    kind: "askCustodian",
    alert: { id: "modelAuthExpired:anthropic", title: "Anthropic", facts: [], question: "" },
  },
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

const reefReview: SidebarAttentionItem = {
  type: "attention",
  category: "approvals",
  kind: "reefReview",
  icon: "messageSquare",
  label: "Review a Reef message",
  detail: "Reef",
  signature: "review-1",
  dismissal: null,
  requiresAction: true,
  severity: "warning",
  action: { kind: "navigate", routeId: "channels" },
};

function profile() {
  let stored: Record<string, unknown> = {};
  let held: (() => void) | null = null;
  const state = { holdSaves: false };
  const request = vi.fn(async (method: string, params?: unknown) => {
    switch (method) {
      case "users.prefs.get":
        return { status: "ok", entries: stored };
      case "users.prefs.set":
        if (state.holdSaves) {
          await new Promise<void>((resolve) => {
            held = resolve;
          });
        }
        stored = { ...stored, ...asNullableRecord(asNullableRecord(params)?.entries) };
        return { status: "ok" };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const reads = () =>
    request.mock.calls.filter(([method]) => method === "users.prefs.get").length;
  const open = async (bootstrap?: ReturnType<typeof createConnectionBootstrapCoordinator>) => {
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
    const client = harness.gateway.snapshot.client!;
    bootstrap?.setForegroundRoute("agent:main:current");
    bootstrap?.synchronize({ client, connected: true });
    const owner = new SidebarInboxSeen(harness.gateway, () => undefined, bootstrap);
    owners.push(owner);
    if (bootstrap) {
      await Promise.resolve();
      expect(reads()).toBe(0);
      expect(owner.record).toBeUndefined();
      bootstrap.setForegroundPane({}, { sessionKey: "agent:main:current", client, ready: true });
    }
    await waitForFast(() => expect(owner.record).toBeTruthy());
    return {
      owner,
      harness,
      reconnect: (fields = {}) => harness.update({ client: mockClient(request), ...fields }),
    };
  };
  return {
    state,
    open,
    saves: () => request.mock.calls.filter(([method]) => method === "users.prefs.set").length,
    reads,
    release: () => held?.(),
    stored: () => stored["ui.inbox.seen"],
  };
}

it("keeps recurring system warnings new after a visit and hides requests that were seen", async () => {
  const seenProfile = profile();
  const seenRequest = joinRequest("invite-1", 1_700_000_000);
  const newRequest = joinRequest("invite-2", 1_700_000_600);
  const visited = [overload, automationReset, missingCredentials, seenRequest, reefReview];

  const { owner: desktop } = await seenProfile.open();
  expect(visited.map((entry) => isNewInboxEntry(entry, desktop.record))).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);
  desktop.markSeen(visited);
  await waitForFast(() => expect(seenProfile.stored()).toBeDefined());
  expect(visited.map((entry) => isNewInboxEntry(entry, desktop.record))).toEqual([
    true,
    true,
    true,
    false,
    false,
  ]);

  const { owner: afterReload } = await seenProfile.open();
  expect(
    [...visited, newRequest].map((entry) => isNewInboxEntry(entry, afterReload.record)),
  ).toEqual([true, true, true, false, false, true]);
});

it("drops a visit whose save was cut off by a reconnect and saves the next visit", async () => {
  const seenProfile = profile();
  const { owner, reconnect } = await seenProfile.open();
  seenProfile.state.holdSaves = true;
  owner.markSeen([reefReview]);
  expect(isNewInboxEntry(reefReview, owner.record)).toBe(false);
  await waitForFast(() => expect(seenProfile.saves()).toBe(1));

  reconnect();
  await waitForFast(() => expect(isNewInboxEntry(reefReview, owner.record)).toBe(true));
  seenProfile.state.holdSaves = false;
  owner.markSeen([reefReview]);
  await waitForFast(() => expect(seenProfile.saves()).toBe(2));
  expect(isNewInboxEntry(reefReview, owner.record)).toBe(false);
  seenProfile.release();
});

it("reads the seen state only after the open conversation has restored", async () => {
  const bootstrap = createConnectionBootstrapCoordinator();
  const seenProfile = profile();
  try {
    await seenProfile.open(bootstrap);
    expect(seenProfile.reads()).toBe(1);
  } finally {
    bootstrap.reset();
  }
});

it("keeps Incognito marks while a same-profile reconnect resolves the profile", async () => {
  const privateMention: SidebarInboxEntry = {
    type: "mention",
    mention: { ...inboxMention("private"), sessionKey: "agent:writer:dashboard:incognito-a1" },
    category: "mentions",
    dismissal: null,
    requiresAction: true,
    severity: "neutral",
  };
  const seenProfile = profile();
  const { owner, harness, reconnect } = await seenProfile.open();
  owner.markSeen([privateMention]);
  expect(isNewInboxEntry(privateMention, owner.record)).toBe(false);
  const selfUser = harness.gateway.snapshot.selfUser;

  reconnect({ selfUser: undefined });
  harness.update({ selfUser });
  await waitForFast(() => expect(seenProfile.reads()).toBe(2));
  expect(isNewInboxEntry(privateMention, owner.record)).toBe(false);
  expect(seenProfile.stored()).toBeUndefined();
});
