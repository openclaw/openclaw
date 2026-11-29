/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { client, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { requestedPayload } from "../app/question-prompt.test-support.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { createStore, cronPage } from "./sidebar-attention-store.test-support.ts";
import { SidebarAttentionStoreOwner } from "./sidebar-attention-store.ts";

describe("personal Inbox requests", () => {
  let store: ReturnType<typeof createStore> | undefined;
  afterEach(() => {
    store?.dispose();
    store = undefined;
  });
  const emptyAuth = () => ({ ts: 1, providers: [] });
  function respond(responses: Record<string, () => unknown>) {
    return async (method: string) => responses[method]?.();
  }
  function gateway(request: Parameters<typeof client>[0], authenticated = false) {
    const harness = createGatewayHarness(client(request));
    if (authenticated) {
      harness.update({ selfUser: { id: "alice", name: "Alice" } });
    }
    return harness;
  }
  function activate(harness: ReturnType<typeof createGatewayHarness>) {
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner);
    return store;
  }
  it("restores only personal handoffs and authorized access requests; opening the Inbox stays silent", async () => {
    const owner = (id: string, by: string, type = "human") => ({
      actor: { type: "human", id },
      assignedBy: { type, id: by, label: by },
      assignedAt: 123,
    });
    const row = (key: string, assignment: ReturnType<typeof owner>) => ({
      key: "agent:main:" + key,
      label: key,
      owner: assignment,
    });
    const assigned = row("release", owner("alice", "Bob"));
    let current = assigned;
    const list = vi.fn(() => ({
      sessions: [
        assigned,
        row("mine", owner("alice", "alice")),
        row("other", owner("bob", "Alice")),
        row("spawn", owner("alice", "agent", "agent")),
        {
          ...row("staged changes", owner("alice", "alice")),
          placement: {
            workspaceResultConflict: {
              paths: ["README.md"],
              stagedResultRef: "refs/openclaw/worker-results/test",
            },
          },
        },
      ],
    }));
    const requests = respond({
      "sessions.list": list,
      "sessions.describe": () => ({ session: current }),
      "device.pair.list": () => ({
        pending: [
          { requestId: "device", displayName: "Studio Mac" },
          { requestId: "local", silent: true },
        ],
      }),
      "channels.pairing.list": () => ({
        requests: [
          {
            requestId: "dm",
            senderLabel: "Sam",
            channelLabel: "Signal",
            accountId: "team",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        ],
      }),
      "cron.list": () => cronPage(),
      "models.authStatus": () => emptyAuth(),
    });
    const harness = gateway(requests);
    harness.update({
      selfUser: { id: "alice", name: "Alice", identity: { type: "profile", id: "alice" } },
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: {
          methods: [
            "sessions.list",
            "sessions.describe",
            "device.pair.list",
            "channels.pairing.list",
          ],
        },
      },
    });
    const notify = vi.fn();
    store = createStore(harness.gateway, undefined, undefined, undefined, undefined, notify);
    store.activate(SidebarAttentionStoreOwner);
    store.refreshReviews();
    const reviews = () => store!.entries.flatMap((e) => (e.type === "review" ? [e.review] : []));
    await waitForFast(() =>
      expect(
        reviews()
          .map((r) => r.title)
          .toSorted(),
      ).toEqual(["Sam", "Studio Mac", "release", "staged changes"].toSorted()),
    );
    expect(notify).not.toHaveBeenCalled();
    const handoff = reviews().find((r) => r.title === "release")?.dismissal;
    expect(handoff?.kind).toBe("assignment");
    if (!handoff) {
      throw new Error("Expected a dismissible handoff");
    }
    store.dismiss(handoff);
    expect(reviews().length).toBe(3);
    current = row("incoming", owner("alice", "Kim"));
    harness.emitEvent("sessions.changed", { reason: "owner", sessionKey: current.key });
    await waitForFast(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      kind: "review",
      review: { title: "incoming" },
    });
    const signal: AbortSignal = notify.mock.calls[0]![1];
    current = row("incoming", owner("bob", "Alice"));
    harness.emitEvent("sessions.changed", { reason: "owner", sessionKey: current.key });
    await waitForFast(() => expect(signal.aborted).toBe(true));
    expect(list).toHaveBeenCalledTimes(1);
    harness.setScopes(["operator.read"]);
    expect(reviews().some((r) => r.target.route !== "chat")).toBe(false);
  });

  it("shows a pending question in Inbox and removes it when answered elsewhere", async () => {
    const harness = gateway(
      respond({
        "question.list": () => ({ questions: [requestedPayload()] }),
        "cron.list": () => cronPage(),
        "models.authStatus": () => emptyAuth(),
      }),
      true,
    );
    harness.update({
      hello: {
        type: "hello-ok",
        protocol: 1,
        server: {},
        auth: { role: "operator", scopes: ["operator.read", "operator.questions"] },
        features: { methods: ["question.list"] },
      },
    });
    const attention = activate(harness);
    await waitForFast(() =>
      expect(attention.entries).toMatchObject([
        { type: "question", question: { id: "question-1" } },
      ]),
    );
    harness.emitEvent("question.resolved", {
      id: "question-1",
      status: "answered",
      answers: { answers: { format: ["Compact"] } },
    });
    expect(attention.entries).toEqual([]);
  });
});
