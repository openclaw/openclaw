import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { isNewInboxEntry, type SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import { SidebarInboxSeen } from "./sidebar-inbox-seen.ts";
import { inboxMention } from "./sidebar-inbox.test-support.ts";

const owners: SidebarInboxSeen[] = [];

afterEach(() => {
  owners.splice(0).forEach((owner) => owner.dispose());
});

const isNew = (entry: SidebarInboxEntry, record: ReadonlySet<string> | null | undefined) =>
  record ? isNewInboxEntry(entry, record) : undefined;

function mention(id: string, sessionKey?: string): SidebarInboxEntry {
  return {
    type: "mention",
    mention: { ...inboxMention(id), ...(sessionKey && { sessionKey }) },
    category: "mentions",
    dismissal: null,
    requiresAction: true,
    severity: "neutral",
  };
}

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
  const reads = () => request.mock.calls.filter(([method]) => method === "users.prefs.get").length;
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

it("hides a request after a visit and across a reload, and counts the next one", async () => {
  const seenProfile = profile();
  const seenRequest = mention("first");
  const newRequest = mention("second");

  const { owner: desktop } = await seenProfile.open();
  expect(isNew(seenRequest, desktop.record)).toBe(true);
  desktop.markSeen([seenRequest]);
  await waitForFast(() => expect(seenProfile.stored()).toBeDefined());

  const { owner: afterReload } = await seenProfile.open();
  expect([seenRequest, newRequest].map((entry) => isNew(entry, afterReload.record))).toEqual([
    false,
    true,
  ]);
});

it("drops a visit whose save was cut off by a reconnect and saves the next visit", async () => {
  const seenProfile = profile();
  const request = mention("first");
  const { owner, reconnect } = await seenProfile.open();
  seenProfile.state.holdSaves = true;
  owner.markSeen([request]);
  expect(isNew(request, owner.record)).toBe(false);
  await waitForFast(() => expect(seenProfile.saves()).toBe(1));

  reconnect();
  await waitForFast(() => expect(isNew(request, owner.record)).toBe(true));
  seenProfile.state.holdSaves = false;
  owner.markSeen([request]);
  await waitForFast(() => expect(seenProfile.saves()).toBe(2));
  expect(isNew(request, owner.record)).toBe(false);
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
  const privateMention = mention("private", "agent:writer:dashboard:incognito-a1");
  const seenProfile = profile();
  const { owner, harness, reconnect } = await seenProfile.open();
  owner.markSeen([privateMention]);
  expect(isNew(privateMention, owner.record)).toBe(false);
  const selfUser = harness.gateway.snapshot.selfUser;

  reconnect({ selfUser: undefined });
  harness.update({ selfUser });
  await waitForFast(() => expect(seenProfile.reads()).toBe(2));
  expect(isNew(privateMention, owner.record)).toBe(false);
  expect(seenProfile.stored()).toBeUndefined();
});
