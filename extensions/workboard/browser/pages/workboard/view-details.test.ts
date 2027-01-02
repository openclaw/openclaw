import "../../test/dom.setup.ts";
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createGatewaySession,
  createWorkboardCard,
  createWorkboardExecution,
  createWorkboardTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { workboardTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import {
  createLoadedWorkboardState,
  createWorkboardView,
  buttonByLabel,
  buttonByText,
  requireButton,
  openCardMenu,
  textButton,
  sessionPicker,
} from "./view.test-support.ts";

describe("WorkboardView", () => {
  it("discards a late result review when the card switches runs at the same revision", async () => {
    const card = createWorkboardCard({
      status: "review",
      sessionKey: "agent:main:fictional-review",
      runId: "first-run",
    });
    const listing = (runId: string) => ({
      requests: [
        {
          id: runId,
          cardId: card.id,
          tenant: "",
          boardId: "default",
          sessionKey: card.sessionKey,
          runId,
          status: "pending",
          revision: 1,
          result: { summary: `Report for ${runId}`, proof: [], artifacts: [] },
        },
      ],
    });
    const first = createDeferred<ReturnType<typeof listing>>();
    let reads = 0;
    const client = createWorkboardTestClient((method) => {
      if (method === "workboard.resultReviews.list") {
        reads += 1;
        return reads === 1 ? first.promise : listing("second-run");
      }
      return undefined;
    });
    const { state, container, renderView } = createWorkboardView({ client, connected: true });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView({ revision: 1 });
    await waitForFast(() => expect(reads).toBe(1));
    state.cards = [{ ...card, runId: "second-run" }];
    renderView({ revision: 2 });
    await waitForFast(() => expect(container.textContent).toContain("Report for second-run"));
    first.resolve(listing("first-run"));
    await first.promise;
    await Promise.resolve();
    flush();
    expect(container.textContent).not.toContain("Report for first-run");
    expect(container.textContent).toContain("Report for second-run");
  });

  it.each([
    ["run", "success"],
    ["run", "conflict"],
    ["client", "success"],
    ["run", "error"],
    ["revision", "error"],
    ["client", "error"],
    ["selection", "error"],
    ["unchanged", "error"],
  ] as const)(
    "scopes late result review replies to the original view: %s / %s",
    async (change, outcome) => {
      const card = createWorkboardCard({
        status: "review",
        sessionKey: "agent:main:fictional-review",
        runId: "previous-run",
        updatedAt: 12,
      });
      const reply = createDeferred<unknown>();
      const client = createWorkboardTestClient((method) => {
        if (method === "workboard.resultReviews.resolve") {
          return reply.promise;
        }
        return {
          requests: [
            {
              id: "old-review",
              cardId: card.id,
              tenant: "",
              boardId: "default",
              sessionKey: card.sessionKey,
              runId: card.runId,
              status: "pending",
              revision: 1,
              result: { summary: "Previous report", proof: [], artifacts: [] },
            },
          ],
        };
      });
      const { state, container, renderView } = createWorkboardView({ client, connected: true });
      state.cards = [card];
      state.detailCardId = card.id;
      renderView({ canWrite: true });
      (await waitForFast(() => requireButton(container, "Mark result reviewed"))).click();
      await waitForFast(() => expect(state.busyCardIds.has(card.id)).toBe(true));
      const next = { ...card };
      if (change === "run") {
        next.runId = "next-run";
      } else if (change === "revision") {
        next.updatedAt += 1;
      }
      const expected = [next];
      if (change === "selection") {
        const other = createWorkboardCard({ id: "other-card" });
        state.detailCardId = other.id;
        expected.push(other);
      }
      state.cards = [...expected];
      renderView({
        canWrite: true,
        revision: 2,
        client:
          change === "client"
            ? createWorkboardTestClient({ "workboard.resultReviews.list": { requests: [] } })
            : client,
      });
      const receipt = { ...card, status: "done", updatedAt: 13 };
      const newerError = "Error from the new view";
      const failure = "Could not resolve this review.";
      if (change !== "unchanged") {
        state.error = newerError;
      }
      if (outcome === "error") {
        reply.reject(
          new GatewayProtocolRequestError({ code: "workboard_error", message: failure }),
        );
      } else if (outcome === "conflict") {
        reply.reject(
          new GatewayProtocolRequestError({
            code: "workboard_conflict",
            message: "Card changed. Review and retry.",
            details: { type: "workboard_card_conflict", card: receipt },
          }),
        );
      } else {
        reply.resolve({ card: receipt });
      }
      await waitForFast(() => expect(state.busyCardIds.size).toBe(0));
      expect(state.cards).toEqual(expected);
      expect(state.error).toBe(change === "unchanged" ? failure : newerError);
    },
  );

  it("resolves only the card's exact result review through the native owner", async () => {
    const card = createWorkboardCard({
      status: "review",
      sessionKey: "agent:main:fictional-review",
      runId: "fictional-run",
      updatedAt: 12,
    });
    const scope = { tenant: "", boardId: "default", cardId: card.id };
    const request = {
      ...scope,
      id: "fictional-review",
      sessionKey: card.sessionKey,
      runId: card.runId,
      status: "pending",
      revision: 1,
      result: { summary: "Fictional report ready.", proof: [], artifacts: [] },
    };
    let reviewed = false;
    const client = createWorkboardTestClient((method) => {
      if (method === "workboard.resultReviews.resolve") {
        reviewed = true;
        return { card: { ...card, status: "done", updatedAt: 13 } };
      }
      return {
        requests: [
          { ...request, id: "stale-request", runId: "another-run" },
          reviewed ? { ...request, status: "reviewed", revision: 2 } : request,
        ],
      };
    });
    const { state, container, renderView } = createWorkboardView({ client, connected: true });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView({ canWrite: false });
    await waitForFast(() => expect(container.textContent).toContain(request.result.summary));
    expect(buttonByLabel(container, "Mark result reviewed")).toBeNull();
    renderView({ canWrite: true });
    await waitForFast(() => requireButton(container, "Mark result reviewed")).then((button) =>
      button.click(),
    );
    await waitForFast(() => expect(state.cards[0]?.status).toBe("done"));
    expect(client.request).toHaveBeenCalledWith("workboard.resultReviews.resolve", {
      ...scope,
      requestId: request.id,
      expectedRevision: 1,
      expectedUpdatedAt: 12,
      decision: "reviewed",
    });
    renderView({ canWrite: true, revision: 2 });
    await waitForFast(() => expect(container.textContent).toContain("Result reviewed"));
    expect(buttonByLabel(container, "Mark result reviewed")).toBeNull();
  });

  it.each([
    {
      name: "direct",
      expected: "agent:work:dashboard-panel-close",
      sessionAgentId: "work",
    },
    {
      name: "resolved",
      expected: "agent:main:subagent:workboard-default-card-1",
      sessionAgentId: undefined,
    },
    { name: "missing", expected: undefined, sessionAgentId: undefined },
  ])("binds the session summary to its $name owner", ({ name, expected, sessionAgentId }) => {
    const sessionKey = name === "direct" ? expected : "subagent:workboard-default-card-1";
    const onOpenSession = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      onOpenSession,
      sessions: expected
        ? [
            createGatewaySession({
              key: expected,
              ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
            }),
          ]
        : [],
      sessionResolution:
        name === "direct"
          ? undefined
          : expected
            ? {
                key: "subagent:workboard-default-card-1",
                status: "resolved",
                session: createGatewaySession({ key: expected }),
              }
            : {
                key: "subagent:workboard-default-card-1",
                status: "unavailable",
              },
    });
    state.cards = [
      createWorkboardCard({ agentId: name === "direct" ? "reassigned" : "worker", sessionKey }),
    ];
    state.detailCardId = "card-1";
    state.detailTab = "session";
    const mount = vi.mocked(workboardTestHost().host.components.mountSessionSummary);
    renderView();
    const open = container.querySelector<HTMLButtonElement>(
      ".workboard-detail .workboard-detail__session-link",
    );
    if (expected) {
      const session = {
        sessionKey: expected,
        ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
      };
      expect(mount).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ session }),
      );
      if (name === "direct") {
        const handle = mount.mock.results[0]!.value;
        state.detailCardId = null;
        renderView();
        expect(handle.dispose).toHaveBeenCalledOnce();
        expect(container.querySelector("[data-test-session-summary]")).toBeNull();
      } else {
        expectDefined(open, "resolved session action").click();
        expect(onOpenSession).toHaveBeenCalledWith(session);
      }
    } else {
      expect(mount).not.toHaveBeenCalled();
      expect(open).toBeNull();
    }
  });

  it.each([
    { label: "id", failedId: "a", completedId: "z", completedSequence: 1 },
    {
      label: "legacy entry",
      failedId: "z",
      completedId: "a",
      completedSequence: undefined,
    },
  ])(
    "does not show an obsolete same-time failure after completion ordered by $label",
    ({ failedId, completedId, completedSequence }) => {
      const { state, container, renderView } = createWorkboardView();
      state.cards = [
        createWorkboardCard({
          status: "blocked",
          runId: "current-run",
          metadata: {
            notifications: [
              {
                id: failedId,
                kind: "failed",
                createdAt: 2,
                sequence: 1,
                runId: "current-run",
                message: "Obsolete run failure.",
              },
              {
                id: completedId,
                kind: "completed",
                createdAt: 2,
                sequence: completedSequence,
                runId: "current-run",
                message: "Run completed.",
              },
            ],
          },
        }),
      ];
      renderView();
      expect(container.querySelector(".workboard-card__alert")).toBeNull();
      expect(container.textContent).not.toContain("Obsolete run failure.");
    },
  );

  it("preserves full diagnostic text in the list card's accessible description", () => {
    const sentinel = "SYNTHETIC_PRIVATE_OUTPUT";
    vi.mocked(workboardTestHost().host.redact).mockImplementation((text) =>
      text.replaceAll(sentinel, "[redacted]"),
    );
    const { state, container, renderView } = createWorkboardView();
    state.viewMode = "list";
    state.cards = [
      createWorkboardCard({
        id: "card-boundary",
        title: "Boundary badge",
        metadata: {
          diagnostics: [
            {
              kind: "orphaned_session",
              severity: "error",
              title: `${"x".repeat(158)}🚀tail ${sentinel}`,
              detail: `Boundary detail. ${sentinel}`,
              firstSeenAt: 1,
              lastSeenAt: 1,
              count: 1,
              actions: [],
            },
            {
              kind: "missing_proof",
              severity: "warning",
              title: "Release verification",
              detail: "The supporting evidence is still missing.",
              firstSeenAt: 1,
              lastSeenAt: 1,
              count: 1,
              actions: [],
            },
          ],
        },
      }),
    ];
    renderView();
    expect(container.querySelector(".workboard-card__alert--error")?.textContent?.trim()).toBe(
      `${"x".repeat(158)}🚀tail [redacted]`,
    );
    const card = expectDefined(
      container.querySelector<HTMLElement>(".workboard-card"),
      ".workboard-card",
    );
    const descriptionId = expectDefined(
      card.getAttribute("aria-describedby"),
      "alert description ID",
    );
    const description = expectDefined(document.getElementById(descriptionId), "alert description");
    expect(description.textContent).toContain(`${"x".repeat(158)}🚀tail`);
    expect(description.textContent).toContain("Boundary detail.");
    expect(description.textContent).toContain("Release verification");
    expect(description.textContent).toContain("The supporting evidence is still missing.");
    expect(description.textContent).toContain("Boundary detail. [redacted]");
    expect(description.textContent).not.toContain(sentinel);
    expect(card.querySelector("[title]")).toBeNull();
  });

  it("does not render Invalid Date for Date-invalid card timestamps", () => {
    const { state, container, renderView } = createWorkboardView();
    state.cards = [
      createWorkboardCard({
        title: "Bad timestamp card",
        updatedAt: 8_640_000_000_000_001,
        events: [{ id: "event-1", kind: "edited", at: 8_640_000_000_000_001 }],
        metadata: {
          attempts: [
            {
              id: "attempt-1",
              status: "failed",
              startedAt: 8_640_000_000_000_001,
              endedAt: 8_640_000_000_000_001,
              error: "Attempt evidence survives invalid dates",
            },
          ],
          proof: [
            {
              id: "proof-1",
              status: "passed",
              createdAt: 8_640_000_000_000_001,
              label: "Proof evidence survives invalid dates",
            },
          ],
        },
      }),
    ];
    renderView();
    expect(container.textContent).toContain("Bad timestamp card");
    expect(container.querySelector(".workboard-card__updated")).toBeNull();
    expect(container.textContent).not.toContain("Invalid Date");
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    buttonByText(container.querySelector('[role="tablist"]')!, "Details")!.click();
    renderView();
    const details = expectDefined(
      container.querySelector<HTMLElement>("#workboard-detail-panel-details"),
      "#workboard-detail-panel-details",
    );
    expect(details.textContent).toContain("Attempt evidence survives invalid dates");
    expect(details.textContent).toContain("Proof evidence survives invalid dates");
    expect(details.textContent).not.toContain("Invalid Date");
  });

  it("opens board card details without hijacking action buttons", async () => {
    const onOpenSession = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      sessions: [
        {
          key: "agent:main:dashboard:1",
          kind: "direct",
          displayName: "Dashboard session",
          updatedAt: 2,
          hasActiveRun: true,
          status: "running",
        },
      ],
      onOpenSession,
    });
    state.viewMode = "board";
    state.cards = [
      createWorkboardCard({
        title: "Inspect a running task",
        status: "running",
        sessionKey: "agent:main:dashboard:1",
      }),
    ];
    renderView();
    const card = expectDefined(
      container.querySelector<HTMLElement>(".workboard-card"),
      ".workboard-card",
    );
    expect(card.hasAttribute("title")).toBe(false);
    expect(card.querySelector("[title]")).toBeNull();
    expect(card.getAttribute("aria-pressed")).toBeNull();
    expect(card.getAttribute("aria-haspopup")).toBe("dialog");
    requireButton(openCardMenu(card), "Open session").click();
    expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: "agent:main:dashboard:1" });
    expect(state.detailCardId).toBeNull();
    expect(container.querySelector(".workboard-detail")).toBeNull();
    onOpenSession.mockClear();
    card.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    renderView();
    await waitForFast(() =>
      expect(container.querySelector(".workboard-detail")?.textContent).toContain(
        "Inspect a running task",
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("shows completed session identity without repeating a synthetic completion summary", () => {
    const onOpenSession = vi.fn();
    const sessionKey = "agent:main:completed-review";
    const { state, container, renderView } = createWorkboardView({
      sessions: [
        {
          key: sessionKey,
          kind: "direct",
          displayName: "Release review",
          updatedAt: 2,
          status: "done",
          hasActiveRun: false,
        },
      ],
      onOpenSession,
    });
    state.cards = [createWorkboardCard({ status: "done", sessionKey })];
    state.detailCardId = "card-1";
    renderView();
    for (const tab of ["Overview", "Session"]) {
      textButton(container.querySelector('[role="tablist"]')!, tab).click();
      renderView();
      const panel = expectDefined(
        container.querySelector<HTMLElement>(".workboard-detail__tabpanel:not([hidden])"),
        ".workboard-detail__tabpanel:not([hidden])",
      );
      expect(panel.querySelector(".workboard-detail__session-name")?.textContent).toContain(
        "Release review",
      );
      expect(panel.querySelector(".workboard-session-badge")?.textContent).toBe("Done");
      expect(panel.textContent).not.toContain("Run completed");
      requireButton(panel, "Open session").click();
      expect(onOpenSession).toHaveBeenLastCalledWith({ sessionKey });
    }
  });

  it("keeps queued session context readable until an outside pointer dismisses it", async () => {
    const { state, container, renderView } = createWorkboardView({
      sessions: [
        {
          key: "agent:main:queued",
          kind: "direct",
          updatedAt: 2,
          hasActiveRun: true,
          status: "queued",
        },
      ],
    });
    state.cards = [createWorkboardCard({ status: "todo", sessionKey: "agent:main:queued" })];
    const addListener = vi.spyOn(document, "addEventListener");
    renderView();
    const status = expectDefined(
      container.querySelector<HTMLElement>("openclaw-workboard-session-status"),
      "openclaw-workboard-session-status",
    );
    expect(status.textContent).toContain("Queued");
    expect(container.querySelector(".workboard-card__session-marker")).toBeNull();
    expect(
      container.querySelector(".workboard-card__session-marker .session-run-spinner"),
    ).toBeNull();
    expect(container.querySelector(".workboard-card__session-name")?.textContent?.trim()).toBe(
      "Untitled session",
    );
    flush();
    const trigger = expectDefined(
      status.querySelector<HTMLButtonElement>(".workboard-session-status__trigger"),
      ".workboard-session-status__trigger",
    );
    const panel = expectDefined(
      status.querySelector<HTMLElement>(".workboard-session-status__popover"),
      ".workboard-session-status__popover",
    );
    if (typeof panel.showPopover !== "function") {
      Object.defineProperty(panel, "showPopover", { configurable: true, value: vi.fn() });
    }
    const removeListener = vi.spyOn(document, "removeEventListener");
    try {
      expect(addListener).not.toHaveBeenCalledWith("scroll", expect.any(Function), true);
      trigger.focus();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      trigger.click();
      expect(addListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(state.detailCardId).toBeNull();
      panel.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      // A nonfocusable outside target must dismiss even if the trigger retains focus.
      container.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(removeListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
      trigger.click();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      renderView();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      trigger.click();
      state.cards = [];
      renderView();
      expect(status.isConnected).toBe(false);
      expect(removeListener).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    } finally {
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  it("renders card event history", () => {
    const { state, container, renderView } = createWorkboardView({
      onRequestUpdate: () => undefined,
    });
    state.cards = [
      createWorkboardCard({
        title: "Tracked task",
        status: "review",
        updatedAt: 2,
        events: [
          { id: "event-1", kind: "moved", at: 1, fromStatus: "triage", toStatus: "backlog" },
          { id: "event-2", kind: "moved", at: 2, fromStatus: "backlog", toStatus: "todo" },
          { id: "event-3", kind: "moved", at: 3, fromStatus: "todo", toStatus: "scheduled" },
          { id: "event-4", kind: "moved", at: 4, fromStatus: "scheduled", toStatus: "ready" },
          { id: "event-5", kind: "moved", at: 5, fromStatus: "ready", toStatus: "running" },
          { id: "event-6", kind: "moved", at: 6, fromStatus: "running", toStatus: "review" },
          { id: "event-7", kind: "moved", at: 7, fromStatus: "review", toStatus: "done" },
        ],
      }),
    ];
    renderView();
    expect(container.querySelector(".workboard-events")).toBeNull();
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("Moved to Done");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("Moved to Backlog");
  });

  it("renders card metadata badges and hides archived cards", () => {
    const { state, container, renderView } = createWorkboardView();
    state.cards = [
      createWorkboardCard({
        title: "Metadata rich",
        metadata: {
          templateId: "plugin",
          attempts: [{ id: "run-1", status: "blocked", startedAt: 1, endedAt: 2 }],
          failureCount: 1,
          comments: [{ id: "comment-1", body: "Needs owner check", createdAt: 3 }],
          links: [{ id: "link-1", type: "relates_to", url: "https://example.com", createdAt: 4 }],
          workerProtocol: {
            state: "blocked",
            detail: "Worker asked for owner input.",
            updatedAt: 12,
          },
          automation: {
            tenant: "ops",
            boardId: "quality",
            skills: ["review", "test"],
            workspace: { kind: "worktree", path: "/tmp/workboard", branch: "proof" },
            dispatchCount: 3,
            summary: "Ready for review.",
          },
          proof: Array.from({ length: 7 }, (_, index) => ({
            id: `proof-${index + 1}`,
            status: "passed",
            command: `pnpm test ${index + 1}`,
            url: `https://example.com/proof-${index + 1}`,
            createdAt: 5 + index,
          })),
          stale: { detectedAt: 6, reason: "No recent activity." },
        },
      }),
      createWorkboardCard({
        id: "card-2",
        title: "Archived task",
        position: 2000,
        metadata: { archivedAt: 7 },
      }),
    ];
    renderView();
    expect(container.querySelector(".workboard-card")?.textContent).not.toContain("Plugin");
    expect(
      container.querySelector('.workboard-card__counts [aria-label="1 failed"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.workboard-card__counts [aria-label="1 comments"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.workboard-card__counts [aria-label="7 proof"]'),
    ).not.toBeNull();
    expect(container.querySelector(".workboard-card__alert")?.textContent).toContain("Stale");
    const alertId = container.querySelector(".workboard-card")?.getAttribute("aria-describedby");
    expect(document.getElementById(alertId!)?.textContent).toContain("No recent activity.");
    expect(container.textContent).not.toContain("Archived task");
    const archivedToggle = expectDefined(
      container.querySelector<HTMLInputElement>('.workboard-filter-archived input[role="switch"]'),
      '.workboard-filter-archived input[role="switch"]',
    );
    archivedToggle.checked = true;
    archivedToggle.dispatchEvent(new Event("change", { bubbles: true }));
    renderView();
    expect(container.textContent).toContain("Archived task");
    expect(archivedToggle.checked).toBe(true);
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("1 attempts");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("1 links");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("pnpm test 1");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("pnpm test 7");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain(
      "https://example.com/proof-7",
    );
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("Worker protocol");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain(
      "Worker asked for owner input.",
    );
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("Card automation");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("ops");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain("review, test");
    expect(container.querySelector(".workboard-detail")?.textContent).toContain(
      "worktree · /tmp/workboard · proof",
    );
  });

  it("keeps visible archived cards inspectable and restorable without move or drag controls", async () => {
    const archivedCard = createWorkboardCard({
      title: "Archived historical task",
      metadata: { archivedAt: 10 },
    });
    const request = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      client: { request } as unknown as GatewayBrowserClient,
    });
    state.cards = [archivedCard];
    state.showArchived = true;
    renderView();
    const article = container.querySelector<HTMLElement>(".workboard-card--archived");
    expect(article).not.toBeNull();
    expect(article?.getAttribute("draggable")).toBe("false");
    const menu = openCardMenu(expectDefined(article, "archived card"));
    expect(menu.querySelector(".workboard-card__move-select")).toBeNull();
    expect(buttonByLabel(menu, "Restore from archive")).not.toBeNull();
    expect(
      article!.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(state.draggedCardId).toBeNull();
    state.draggedCardId = archivedCard.id;
    container
      .querySelector(".workboard-column--running")
      ?.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    expect(request).not.toHaveBeenCalled();
    state.draggedCardId = null;
    state.detailCardId = archivedCard.id;
    renderView();
    const drawer = container.querySelector<HTMLElement>(".workboard-detail");
    expectDefined(
      drawer?.querySelector<HTMLElement>("workboard-inline-text"),
      "workboard-inline-text",
    );
    flush();
    expect(drawer?.textContent).toContain(archivedCard.title);
    expect(drawer?.querySelector(".workboard-card__move-select")).toBeNull();
    expect(buttonByLabel(drawer!, "Restore from archive")).not.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("shows stale lifecycle on executed linked cards", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(60 * 60 * 1000);
    try {
      const { host, state } = createLoadedWorkboardState();
      state.cards = [
        createWorkboardCard({
          title: "Watch stale run",
          status: "running",
          execution: createWorkboardExecution(),
        }),
      ];
      const { container, renderView } = createWorkboardView(
        {
          sessions: [
            {
              key: "agent:main:dashboard:1",
              kind: "direct",
              displayName: "Dashboard session",
              updatedAt: 1,
              hasActiveRun: false,
              status: "running",
            },
          ],
        },
        host,
      );
      renderView();
      await vi.waitFor(() =>
        expect(
          container.querySelector(".workboard-session-status__trigger")?.textContent,
        ).toContain("Stale"),
      );
      expect(container.querySelector(".workboard-session-status__detail")?.textContent).toContain(
        "No recent session activity",
      );
      expect(container.querySelector(".workboard-card__session-marker")).toBeNull();
      expect(container.textContent).not.toContain("codex autonomous");
      expect(container.querySelector(".workboard-live")).toBeNull();
      expect(container.querySelector('button[aria-label="Stop session"]')).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves the authoritative top-level session when editing a Workboard card", async () => {
    const sessionKey = "agent:main:top-level-linked-session";
    const card = createWorkboardCard({
      title: "Keep my linked session",
      sessionKey,
      execution: createWorkboardExecution({ sessionKey: "agent:main:execution-linked-session" }),
    });
    const request = vi.fn(async () => ({
      card: { ...card, title: "Renamed without unlinking", updatedAt: 2 },
    }));
    const { state, container, renderView } = createWorkboardView({
      client: { request } as unknown as GatewayBrowserClient,
      onRequestUpdate: () => undefined,
      sessions: [
        {
          key: sessionKey,
          kind: "direct",
          displayName: "Active linked session",
          updatedAt: 1,
          status: "running",
        },
      ],
    });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView();
    const editButton = buttonByLabel(container, "Edit card");
    expect(editButton).not.toBeNull();
    editButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    renderView();
    expect(state.draftSessionKey).toBe(sessionKey);
    expect(sessionPicker(container).value).toBe(sessionKey);
    const title = container.querySelector<HTMLInputElement>(".workboard-draft__title");
    expect(title).not.toBeNull();
    title!.value = "Renamed without unlinking";
    title!.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container
      .querySelector<HTMLFormElement>(".workboard-draft")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith("workboard.cards.update", {
      id: card.id,
      expectedUpdatedAt: card.updatedAt,
      patch: { title: "Renamed without unlinking" },
    });
    expect(state.cards[0]?.execution?.sessionKey).toBe("agent:main:execution-linked-session");
    renderView();
    state.detailTab = "session";
    renderView();
    expect(container.querySelector("[data-test-session-summary]")).not.toBeNull();
  });

  it("preserves explicit archive visibility (success=true, showArchived=false)", async () => {
    const card = createWorkboardCard({ title: "Archive from drawer", notes: "", labels: [] });
    const client = createWorkboardTestClient(() => {
      return { card: { ...card, metadata: { ...card.metadata, archivedAt: 2 } } };
    });
    const { state, container, renderView } = createWorkboardView({
      client,
      onRequestUpdate: () => renderView(),
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.showArchived = false;
    renderView();
    requireButton(container.querySelector(".workboard-detail__menu")!, "Archive card").click();
    await waitForFast(() => expect(state.busyCardIds.size).toBe(0));
    expect(client.request).toHaveBeenCalledWith("workboard.cards.archive", {
      id: card.id,
      archived: true,
    });
    expect(container.querySelector(".workboard-detail")).toBeNull();
  });
});
