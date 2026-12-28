/* @vitest-environment jsdom */

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, SessionMembersListEvidenceResult } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import {
  createPaneHeaderWorkspaceFixture,
  nativeHistoryMessage,
} from "./chat-pane.test-support.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { renderPaneHeaderInto } from "./components/chat-pane-header.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);
type Evidence = SessionMembersListEvidenceResult;
const baseRow = { sessionId: "current", kind: "direct", sharingRole: "owner" } as const;

async function mountSharingHeader(row: GatewaySessionRow, read: () => Promise<Evidence>) {
  const mounted = createMountedPanes([row], row.agentId, undefined, {
    "sessions.list": () => sessionsResult([row], 1),
  });
  const client = mounted.context.gateway.snapshot.client!;
  const originalRequest = client.request.bind(client);
  const sharingRead = vi.fn(read);
  const request = vi
    .spyOn(client, "request")
    .mockImplementation(async (method, params, options) =>
      method === "session.members.listEvidence"
        ? sharingRead()
        : originalRequest(method, params, options),
    );
  const hello = mounted.context.gateway.snapshot.hello!;
  hello.features = {
    ...hello.features,
    methods: [
      ...(hello.features?.methods ?? []),
      "session.visibility.set",
      "session.members.listEvidence",
    ],
  };
  await mounted.sessions.refresh({ agentId: row.agentId, force: true });
  const pane = mounted.mount(row.key);
  await refreshPane(pane);
  const container = document.body.appendChild(document.createElement("div"));
  const draw = () => {
    const workspace = createPaneHeaderWorkspaceFixture(pane.state);
    const selected = selectedChatSessionRow(pane.state);
    renderPaneHeaderInto(
      pane.renderPaneHeader(workspace, selected, false, undefined, false, null),
      container,
    );
  };
  const settle = async () => {
    await Promise.all(request.mock.results.map((result) => result.value));
    draw();
  };
  return { mounted, sharingRead, request, container, draw, settle };
}

it.each([
  { key: "agent:main:current", agentId: "main" },
  { key: "global", agentId: "research" },
])("updates the $key Public badge when another client changes sharing", async (target) => {
  const row: GatewaySessionRow = {
    ...target,
    ...baseRow,
    visibility: "draft",
  };
  const evidence = (token?: string): Evidence => ({
    sessionKey: row.key,
    members: [],
    identities: [],
    role: "owner",
    allowedVisibilities: ["shared", "draft"],
    ...(token ? { publicShare: { token, createdAt: 1 } } : {}),
  });
  let published = false;
  const { mounted, sharingRead, container, draw, settle } = await mountSharingHeader(
    row,
    async () => evidence(published ? "synthetic-public-locator" : undefined),
  );
  const indicator = () =>
    container.querySelector(".chat-pane__sharing-trigger[data-public='true']");
  const changed = (key: string | null = row.key, agentId = row.agentId) => {
    mounted.emitGatewayEvent("sessions.changed", {
      reason: "sharing",
      ...(key ? { sessionKey: key, agentId } : {}),
    });
    draw();
  };
  draw();
  await settle();
  expect(sharingRead).toHaveBeenCalledOnce();
  expect(indicator()).toBeNull();

  published = true;
  changed(row.key === "global" ? "global" : "agent:unrelated:current", "unrelated");
  expect(sharingRead).toHaveBeenCalledOnce();
  expect(indicator()).toBeNull();
  changed();
  await settle();
  expect(indicator()?.textContent ?? "").toContain("Public");

  const staleRead = createDeferred<Evidence>();
  sharingRead.mockImplementationOnce(() => staleRead.promise);
  changed();
  published = false;
  changed(null);
  staleRead.resolve(evidence("synthetic-retired-locator"));
  await settle();
  expect(indicator()).toBeNull();
});

it.each(["ready", "pending", "joined", "sharing"])(
  "checks staged older senders after a catalog event (%s)",
  async (mode) => {
    const row = { ...baseRow, key: "agent:main:quiet", agentId: "main" };
    const raw = {
      ...nativeHistoryMessage(1),
      __openclaw: {
        id: "telegram",
        seq: 1,
        senderId: "42",
        senderName: "Channel author",
        senderIdentity: {
          type: "observation",
          senderKind: "human",
          pluginId: "telegram",
          accountId: "default",
          id: "42",
        },
      },
    };
    const linked = {
      ...raw,
      __openclaw: {
        ...raw["__openclaw"],
        senderDisplayProfileId: "alex",
        senderDisplayName: "Alex",
        senderProfileAvatarUrl: "/api/users/alex/avatar",
      },
    };
    const page = (message: unknown, olderCursor?: string) => ({
      sessionId: row.sessionId,
      messages: [message],
      displayRevision: "gen.before",
      hasMore: Boolean(olderCursor),
      olderCursor,
    });
    const staged = createDeferred();
    const current = createDeferred();
    const requested = createDeferred();
    const reads: unknown[] = [];
    const history = async (_method: string, params: unknown) => {
      const cursor = asOptionalRecord(params)?.cursor;
      reads.push(cursor);
      if (!cursor) {
        return { ...page(nativeHistoryMessage(3), "middle"), sessionInfo: row };
      }
      if (cursor === "middle") {
        return page(nativeHistoryMessage(2), "first");
      }
      if (reads.filter((key) => key === "first").length === 1) {
        await staged.promise;
        return page(linked);
      }
      requested.resolve();
      await current.promise;
      return { ...page(raw), displayRevision: "gen.after" };
    };
    const mounted = createMountedPanes([row], "main", undefined, {
      "chat.startup": history,
      "chat.history": history,
    });
    const pane = mounted.mount(row.key);
    await refreshPane(pane);
    reads.length = 0;
    if (mode === "ready" || mode === "sharing") {
      staged.resolve();
    }
    await pane.loadOlderMessages();
    await vi.dynamicImportSettled();
    expect(reads).toEqual(["middle", "first"]);
    const held = pane.state.chatMessages;
    const joined = mode === "joined" ? pane.loadOlderMessages() : null;
    mounted.emitGatewayEvent("sessions.changed", {
      reason: mode === "sharing" ? "sharing" : "profile-identity",
    });
    expect(reads).toHaveLength(2);
    const reader = joined ?? pane.loadOlderMessages();
    staged.resolve();
    await Promise.race([requested.promise, reader]);
    if (mode !== "sharing") {
      expect(pane.state.chatMessages).toBe(held);
    }
    current.resolve();
    await expect(reader).resolves.toBe(true);
    expect(pane.state.chatMessages).toEqual([mode === "sharing" ? linked : raw, ...held]);
    expect(reads).toEqual(mode === "sharing" ? ["middle", "first"] : ["middle", "first", "first"]);
  },
);

it("refreshes participation after profile and config changes and rejects an older reply", async () => {
  const row: GatewaySessionRow = {
    ...baseRow,
    key: "agent:main:permissions",
    agentId: "main",
    visibility: "read-only",
  };
  const evidence = (level: "read" | "send", fixed = false): Evidence => ({
    sessionKey: row.key,
    members: [],
    role: "owner",
    owner: { id: "owner", type: "human", label: "Owner" },
    identities: [{ id: "person", type: "human", label: "Pat" }],
    permissions: [{ identityId: "person", level, options: fixed ? [level] : ["read", "send"] }],
    allowedVisibilities: ["read-only"],
  });
  const { mounted, sharingRead, request, container, draw, settle } = await mountSharingHeader(
    row,
    async () => evidence("read"),
  );
  draw();
  await settle();
  container.querySelector<HTMLButtonElement>(".chat-pane__sharing-trigger")!.click();
  await waitForSolid(() => expect(container.textContent).toContain("Can read"));
  sharingRead.mockResolvedValue(evidence("send", true));
  mounted.emitGatewayEvent("sessions.changed", { reason: "profile-identity" });
  draw();
  await settle();
  expect(container.querySelector('[data-value="member:person"]')?.textContent).toContain(
    "Can send",
  );
  expect(container.querySelector('[data-value="permission:person"]')).toBeNull();

  const old = createDeferred<Evidence>();
  sharingRead.mockImplementationOnce(() => old.promise);
  mounted.emitGatewayEvent("sessions.changed", { reason: "profile-identity" });
  draw();
  sharingRead.mockResolvedValue(evidence("read"));
  mounted.emitGatewayEvent("config.changed", { reason: "config-reload" });
  draw();
  old.resolve(evidence("send", true));
  await settle();
  expect(container.querySelector('[data-value="permission:person"]')?.textContent).toContain(
    "Can read",
  );
  expect(
    request.mock.calls.some(
      ([method]) => method === "session.members.add" || method === "session.members.remove",
    ),
  ).toBe(false);
});
