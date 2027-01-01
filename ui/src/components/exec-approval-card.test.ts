/* @vitest-environment jsdom */

import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { resolveApprovalRequest } from "../app/approval-records.ts";
import type { ApplicationContext } from "../app/context-types.ts";
import {
  parseApprovalRequestedEvent,
  type ExecApprovalDecision,
  type ExecApprovalRequest,
} from "../app/exec-approval.ts";
import { approvalRecord } from "../app/overlays-access.test-support.ts";
import { i18n } from "../i18n/index.ts";
import { ApplicationProvider } from "../lib/reactive/context.ts";
import { projectSessionApprovalReplay } from "../pages/chat/session-approval-projection.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import {
  ExecApprovalCard,
  SidebarApprovalRow,
  type ExecApprovalCardProps,
} from "./exec-approval-card-solid.tsx";

let container: HTMLDivElement;
const ready = { busy: false, connected: true, canGrant: true, error: null };
const elements = (selector: string) => Array.from(container.querySelectorAll(selector));
const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
const text = (selector: string) => container.querySelector(selector)?.textContent;

function mountUpdatingCard(
  request: ExecApprovalRequest,
  overrides: Partial<ExecApprovalCardProps>,
) {
  const [props, setProps] = createSignal<ExecApprovalCardProps>({
    ...ready,
    approval: request,
    variant: "inline",
    onDecision: vi.fn(),
    ...overrides,
  });
  const view = mountSolid(
    () =>
      createComponent(ExecApprovalCard, {
        get props() {
          return props();
        },
      }),
    { container },
  );
  return {
    ...view,
    update: (patch: Partial<ExecApprovalCardProps>) => setProps({ ...props(), ...patch }),
  };
}

function approval(overrides: Partial<ExecApprovalRequest> = {}): ExecApprovalRequest {
  return {
    id: "approval-1",
    kind: "plugin",
    request: {
      command: "Codex approval",
      agentId: "main",
      sessionKey: "agent:main:session-1",
    },
    pluginTitle: "Codex approval",
    pluginDescription: "Command: pnpm test",
    pluginId: "codex",
    createdAtMs: 1,
    expiresAtMs: 61_000,
    ...overrides,
  };
}

function plugin(request: Record<string, unknown>, live = false) {
  const now = live ? Date.now() : 1;
  const result = parseApprovalRequestedEvent("plugin.approval.requested", {
    id: "plugin",
    request,
    createdAtMs: now,
    expiresAtMs: now + 60_000,
  });
  expect(result).not.toBeNull();
  if (!result) {
    throw new Error("Plugin approval event was not parsed");
  }
  return result;
}

function renderSurface(
  request: ExecApprovalRequest,
  variant: "inline" | "modal" | "sidebar" = "modal",
  onDecision: ExecApprovalCardProps["onDecision"] = vi.fn(),
  presentation?: "mobile",
  canGrant = true,
  application?: ApplicationContext,
  error: string | null = null,
) {
  const props = { ...ready, approval: request, canGrant, error };
  const surface = () =>
    variant === "sidebar"
      ? createComponent(SidebarApprovalRow, {
          ...props,
          onDecision: (_event, id, decision) => void onDecision(id, decision),
        })
      : createComponent(ExecApprovalCard, {
          props: { ...props, variant, presentation, onDecision },
        });
  const view = mountSolid(
    () =>
      application
        ? createComponent(ApplicationProvider, {
            value: application,
            get children() {
              return surface();
            },
          })
        : surface(),
    { container },
  );
  return { ...view, card: container.querySelector<HTMLElement>(".exec-approval-card") };
}

function renderCard(
  request: ExecApprovalRequest,
  variant: "inline" | "modal" = "modal",
  presentation?: "mobile",
) {
  return renderSurface(request, variant, undefined, presentation).card;
}

describe("exec approval card", () => {
  it.each(["inline", "modal", "mobile"] as const)(
    "keeps override names inside request details on the %s surface",
    (surface) => {
      const parsed = parseApprovalRequestedEvent("exec.approval.requested", {
        id: "env-review",
        createdAtMs: 1000,
        expiresAtMs: Date.now() + 60_000,
        request: { command: "git ls-remote origin", envKeys: ["GIT_SSH_COMMAND", "NODE_OPTIONS"] },
      });
      if (!parsed) {
        throw new Error("Expected exec approval");
      }
      const view = renderSurface(
        parsed,
        surface === "modal" ? "modal" : "inline",
        undefined,
        surface === "mobile" ? "mobile" : undefined,
      );
      const details = container.querySelector(
        surface === "mobile" ? "details .exec-approval-meta" : ".exec-approval-details",
      );
      expect(details?.textContent).toContain("GIT_SSH_COMMAND, NODE_OPTIONS");
      expect(container.textContent?.match(/GIT_SSH_COMMAND/g)).toHaveLength(1);
      view.unmount();
    },
  );

  it("omits the info button when there are no details", () => {
    renderCard(approval({ kind: "exec", request: { command: "pwd", envKeys: [] } }), "inline");
    expect(container.querySelector(".exec-approval-info")).toBeNull();
  });

  beforeEach(async () => {
    await i18n.setLocale("en");
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["inline", "modal", "sidebar"] as const)(
    "routes the %s system-agent grant to complete review and keeps denial local",
    (variant) => {
      const onDecision = vi.fn();
      const request = approval({
        id: "system-agent:complete",
        kind: "system-agent",
        urlPath: "/control/approve/system-agent%3Acomplete",
        proposalHash: "a".repeat(64),
        expiresAtMs: Date.now() + 60_000,
        request: { command: "Change config", allowedDecisions: ["allow-once", "deny"] },
      });
      renderSurface(request, variant, onDecision);
      const review = container.querySelector<HTMLAnchorElement>(
        'a[href="/control/approve/system-agent%3Acomplete"]',
      );
      expect(review?.textContent).toContain("Review change");
      expect(buttons().some((button) => button.textContent?.includes("Allow"))).toBe(false);
      expect(onDecision).not.toHaveBeenCalled();
      buttons()
        .find((button) => button.textContent?.includes("Deny"))!
        .click();
      expect(onDecision).toHaveBeenCalledWith(request.id, "deny");
    },
  );

  it.each(["inline", "modal", "sidebar"] as const)(
    "uses exact eligibility, not turn attribution, for the %s creator controls",
    (variant) => {
      const onDecision = vi.fn();
      const request = approval({
        kind: "exec",
        canDecide: true,
        request: {
          command: "pwd",
          turnActor: { id: "participant", label: "Pat <script>" },
          allowedDecisions: ["allow-once", "deny"],
        },
        expiresAtMs: Date.now() + 60_000,
      });
      const view = renderSurface(request, variant, onDecision, undefined, false);
      expect(container.textContent).toContain("For Pat <script>’s turn");
      expect(container.querySelector("script")).toBeNull();
      expect(buttons()).toHaveLength(2);
      const allow = buttons().find((button) => button.textContent?.includes("Allow"));
      expect(allow?.disabled).toBe(false);
      allow?.click();
      expect(onDecision).toHaveBeenCalledWith(request.id, "allow-once");
      view.unmount();
      onDecision.mockClear();
      renderSurface({ ...request, canDecide: undefined }, variant, onDecision, undefined, false);
      expect(buttons().every((button) => button.disabled)).toBe(true);
      buttons().forEach((button) => button.click());
      expect(onDecision).not.toHaveBeenCalled();
    },
  );

  it.each(["Win32", "Linux x86_64", "MacIntel"])(
    "uses compact non-Mac approval hints on %s",
    (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      renderCard(approval());
      const shortcuts =
        platform === "MacIntel"
          ? ["Ctrl/Cmd+Enter", "Ctrl/Cmd+Shift+Enter", "Ctrl/Cmd+D"]
          : ["CtrlEnter", "Ctrl⇧Enter", "CtrlD"];
      for (const shortcut of shortcuts) {
        expect(container.querySelector(`button[title$="(${shortcut})"]`)).not.toBeNull();
      }
    },
  );

  it("retires a held decision when the displayed approval changes", async () => {
    const pending = createDeferred();
    const request = approval({ expiresAtMs: Date.now() + 60_000 });
    const view = mountUpdatingCard(request, { onDecision: () => pending.promise });
    const allow = () => view.getByRole("button", { name: "Allow once" }) as HTMLButtonElement;
    allow().click();
    await waitForSolid(() => expect(allow().disabled).toBe(true));
    view.update({ approval: { ...request, id: "replacement" } });
    await waitForSolid(() => {
      expect(
        view.container.querySelector(".exec-approval-card")?.getAttribute("data-approval-id"),
      ).toBe("replacement");
      expect(allow().disabled).toBe(false);
    });
    pending.resolve();
    view.unmount();
  });

  it("maps plugin error severity to the danger accent", () => {
    const card = renderCard(approval({ pluginSeverity: "error" }));
    expect(card?.classList.contains("exec-approval-card--severity-danger")).toBe(true);
  });

  it("opens a retained sidebar session link through the current callback", () => {
    const original = vi.fn((event: MouseEvent) => event.preventDefault());
    const open = vi.fn((event: MouseEvent) => event.preventDefault());
    const [updated, setUpdated] = createSignal(false);
    const request = approval({ expiresAtMs: Date.now() + 60_000 });
    const view = mountSolid(
      () =>
        createComponent(SidebarApprovalRow, {
          ...ready,
          approval: request,
          openSessionHref: "/chat/synthetic-session",
          onDecision: vi.fn(),
          get onOpenSession() {
            return updated() ? open : original;
          },
        }),
      { container },
    );
    const link = container.querySelector<HTMLAnchorElement>(".sidebar-approval-row__open-session")!;
    setUpdated(true);
    flush();
    expect(container.querySelector(".sidebar-approval-row__open-session")).toBe(link);
    link.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(MouseEvent));
    expect(original).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each(["add", "update"] as const)(
    "presents a native %s watcher proposal without hiding execution details",
    (operation) => {
      const request = parseApprovalRequestedEvent("exec.approval.requested", {
        id: "stream-approval",
        createdAtMs: 1,
        expiresAtMs: 61_000,
        request: {
          command: "tail -F app.log",
          agentId: "release",
          host: "sandbox",
          ask: "always",
          warningText: "Runs after this turn and restarts automatically until stopped.",
          streamProposal: { jobId: "watcher-1", name: "Watch application errors", operation },
        },
      });
      expect(request).not.toBeNull();
      const card = renderCard(request!);
      expect(text(".exec-approval-title")).toContain("Watch application errors");
      expect(text(".exec-approval-command")).toBe("tail -F app.log");
      expect(card?.textContent).toContain(
        "Runs after this turn and restarts automatically until stopped.",
      );
      expect(card?.textContent).toContain(
        operation === "add" ? "Start watching" : "Save watcher change",
      );
      expect(card?.textContent).toContain("Cancel");
      expect(elements(".exec-approval-actions button")).toHaveLength(2);
      expect(card?.textContent).not.toContain("Approved by you");
    },
  );

  it.each(["live exec event", "session replay"])(
    "shows the full exec warning before decisions from %s",
    (transport) => {
      const warningText =
        'Create persistent stream "Log watcher"? It keeps running after this conversation ends. ' +
        "Approve once authorizes this saved watcher and its automatic restarts until disabled or deleted. " +
        'Each output starts the task "Summarize <script>logs</script>".';
      const command = "/usr/bin/python3 /workspace/watch-logs.py";
      const sessionKey = "agent:main:session-1";
      const allowedDecisions = ["allow-once", "deny"] as const;
      const common = {
        id: "cron-stream:warning",
        createdAtMs: 1,
        expiresAtMs: Date.now() + 60_000,
      };
      const request =
        transport === "live exec event"
          ? parseApprovalRequestedEvent("exec.approval.requested", {
              ...common,
              request: { command, sessionKey, warningText, allowedDecisions },
            })
          : projectSessionApprovalReplay(
              {
                sessionKey,
                updatedAtMs: 2,
                truncated: false,
                approvals: [
                  {
                    ...common,
                    status: "pending",
                    urlPath: "/approve/cron-stream%3Awarning",
                    presentation: {
                      kind: "exec",
                      commandText: command,
                      warningText,
                      allowedDecisions,
                    },
                  },
                ],
              },
              sessionKey,
            )[0];
      if (!request) {
        throw new Error("Exec approval was not parsed");
      }

      for (const surface of ["inline", "sidebar"] as const) {
        const view = renderSurface(request, surface);
        try {
          const note = elements('[role="note"]').find(
            (element) => element.textContent?.trim() === warningText,
          );
          const actions = buttons();
          expect(note, surface).toBeDefined();
          expect(note?.closest("details")).toBeNull();
          expect(container.querySelector("script")).toBeNull();
          expect(actions.map((button) => button.textContent?.trim()).toSorted()).toEqual([
            "Allow once",
            "Deny",
          ]);
          expect(
            Boolean(
              note &&
              actions[0] &&
              note.compareDocumentPosition(actions[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
            ),
            surface,
          ).toBe(true);
        } finally {
          view.unmount();
        }
      }
    },
  );

  it("expires a mounted sidebar approval and disables its decisions", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    const onDecision = vi.fn();
    const view = renderSurface(approval({ expiresAtMs: 2_000 }), "sidebar", onDecision);
    const timer = view.getByRole("timer");
    const actions = buttons();
    expect(actions).toHaveLength(3);
    expect(timer.getAttribute("aria-label")).toBe("expires in 0:02");
    expect(actions.every((button) => !button.disabled)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    flush();
    expect(timer).toMatchObject({ textContent: "0:00", title: "expired" });
    expect(timer.getAttribute("aria-label")).toBe("expired");
    expect(actions.every((button) => button.disabled)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    for (const button of actions) {
      button.click();
    }
    expect(onDecision).not.toHaveBeenCalled();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves command text while highlighting ordered, non-overlapping valid spans", () => {
    const command = "echo hello | cat";
    renderCard(
      approval({
        kind: "exec",
        request: {
          command,
          commandSpans: [
            { startIndex: 13, endIndex: 16 },
            { startIndex: 0, endIndex: 2 },
            { startIndex: 0, endIndex: 4 },
            { startIndex: 3, endIndex: 7 },
            { startIndex: 5, endIndex: 10 },
            { startIndex: -1, endIndex: 1 },
            { startIndex: 11, endIndex: 11 },
            { startIndex: 12, endIndex: 99 },
          ],
        },
      }),
    );
    expect(text(".exec-approval-command")).toBe(command);
    expect(elements("mark").map((mark) => mark.textContent)).toEqual(["echo", "hello", "cat"]);
  });

  it("shows the complete persistent plugin permission before the sidebar actions", async () => {
    const description =
      'Always allow saves ["pnpm","test"] for future sessions.\nExtra arguments and replacement programs may run without another prompt.';
    const request = plugin(
      {
        title: "Run tests?",
        description,
        detail: "Project tests",
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      },
      true,
    );
    const onDecision = vi.fn(async () => undefined);
    renderSurface(request, "sidebar", onDecision);
    const [summary, detail] = elements(".exec-approval-command");
    expect(summary?.textContent).toBe(description);
    expect(detail?.textContent).toBe("Project tests");
    expect(elements("[data-approval-arguments]")).toHaveLength(1);
    expect(text("a")).toBe("Details");
    const actions = buttons();
    expect(actions.map((button) => button.textContent?.trim())).toEqual([
      "Allow once",
      "Always allow",
      "Deny",
    ]);
    expect(actions[1]?.getAttribute("aria-label")).toContain("Always allow");
    expect(actions[1]?.getAttribute("aria-label")).not.toContain("here");
    actions[1]?.click();
    expect(onDecision).toHaveBeenCalledExactlyOnceWith(request.id, "allow-always");
  });

  it.each(["modal", "sidebar"] as const)(
    "uses plugin decision action labels and resolves their original decisions in the %s surface",
    async (variant) => {
      const request = plugin(
        {
          title: "Allow parts.search?",
          allowedDecisions: ["allow-once", "allow-always", "deny"],
          actions: [
            { kind: "decision", decision: "allow-once", label: "Allow once", command: "" },
            {
              kind: "decision",
              decision: "allow-always",
              label: "Allow while this App is open",
              command: "",
            },
            { kind: "command", decision: "deny", label: "Run a command", command: "status" },
            { kind: "decision", decision: "deny", label: "Deny", command: "" },
          ],
        },
        true,
      );
      const client = {
        request: vi.fn(async (_method: string, params?: unknown) => {
          const { id, decision } = params as { id: string; decision: string };
          return {
            applied: true,
            ...approvalRecord(id, decision === "deny" ? "denied" : "allowed", decision),
          };
        }),
      };
      const onDecision = vi.fn(async (id: string, decision: ExecApprovalDecision) => {
        expect(id).toBe(request.id);
        await resolveApprovalRequest(client, request, decision);
      });
      renderSurface(request, variant, onDecision);
      const actions = buttons();
      const expected = [
        ["Allow once", "allow-once"],
        ["Allow while this App is open", "allow-always"],
        ["Deny", "deny"],
      ] as const;
      const order = variant === "modal" ? expected.toReversed() : expected;
      expect(actions.map((button) => button.textContent?.trim())).toEqual(
        order.map(([label]) => label),
      );
      for (const button of actions) {
        button.click();
      }
      await Promise.all(onDecision.mock.results.map((result) => result.value));
      expect(client.request.mock.calls).toEqual(
        order.map(([, decision]) => [
          "approval.resolve",
          { id: request.id, kind: "plugin", decision },
        ]),
      );
    },
  );

  it.each([
    ["inline", "exec"],
    ["modal", "exec"],
    ["modal", "plugin"],
    ["sidebar", "exec"],
  ] as const)("only offers to check an unknown decision (%s, %s)", (variant, kind) => {
    const request = plugin({ title: "Review command", description: "Run the test suite" }, true);
    const unsettled = { ...request, kind } as ExecApprovalRequest;
    const checkDecision = vi.fn(async () => undefined);
    const onDecision = vi.fn();
    renderSurface(
      unsettled,
      variant,
      onDecision,
      undefined,
      true,
      { overlays: { checkDecision } } as unknown as ApplicationContext,
      "Couldn’t check whether your decision was saved.",
    );
    const check = buttons().find((button) => button.textContent?.trim() === "Check again");
    expect(check?.getAttribute("aria-label")).toBe(`Check again: ${unsettled.request.command}`);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn’t check whether your decision was saved.",
    );
    for (const button of buttons()) {
      if (/Allow|Deny/u.test(button.textContent ?? "")) {
        expect(button.disabled).toBe(true);
      }
    }
    check!.click();
    expect(checkDecision).toHaveBeenCalledExactlyOnceWith(unsettled.id);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("shows the full plugin request detail as plain text in the modal card", () => {
    const detail = `  Command: pnpm test\n${"review context\n".repeat(700)}<script>blocked()</script>`;
    const request = plugin({ title: "Review command", description: "Run the test suite", detail });
    const card = renderCard(request);
    const previews = Array.from(card?.querySelectorAll("pre") ?? []);
    expect(previews.map((preview) => preview.textContent)).toEqual(["Run the test suite", detail]);
    expect(previews[1]?.closest("details")).toBeNull();
    expect(card?.querySelector("script")).toBeNull();
  });

  it.each([
    ["a truncated participant request with full arguments", true, true],
    ["a complete participant request", false, true],
    ["a truncated request without full arguments", true, false],
  ] as const)(
    "shows %s verbatim with Allow once on the card and in the inbox",
    (_label, truncated, hasReviewEvidence) => {
      const detail = truncated
        ? `{\n  "content": "a  b${"x".repeat(40)}…[truncated]`
        : '{\n  "content": "a  b"\n}';
      for (const variant of ["inline", "sidebar"] as const) {
        const view = renderSurface(
          approval({
            id: "plugin:long",
            pluginDetail: detail,
            pluginHasReviewEvidence: hasReviewEvidence,
          }),
          variant,
        );
        expect(text("[data-approval-arguments]")).toBe(detail);
        expect(container.querySelector("[data-approval-arguments-show-all]") !== null).toBe(
          truncated && hasReviewEvidence,
        );
        expect(text("a[href*='plugin%3Along']")).toBe("Details");
        expect(buttons().some((button) => button.textContent?.includes("Allow"))).toBe(true);
        expect(buttons().some((button) => button.textContent?.includes("Deny"))).toBe(true);
        view.unmount();
      }
    },
  );

  it.each(["inline", "modal", "sidebar"] as const)(
    "expands a participant call's truncated arguments in place on the %s surface",
    async (variant) => {
      const full = JSON.stringify(
        { path: "notes.txt", content: `a  b${"x".repeat(20_000)}\u2066c\u202Ed` },
        null,
        2,
      );
      const request = {
        ...plugin(
          {
            title: "Allow Carol to use write?",
            detail: `${full.slice(0, 64)}…[truncated]`,
            hasReviewEvidence: true,
            severity: "warning",
            toolName: "write",
          },
          true,
        ),
        id: "plugin:participant-write",
      };
      const client = {
        request: vi.fn(async () => ({
          approval: {
            id: request.id,
            urlPath: `/approve/${encodeURIComponent(request.id)}`,
            status: "pending",
            createdAtMs: request.createdAtMs,
            expiresAtMs: request.expiresAtMs,
            presentation: {
              kind: "plugin",
              title: "Allow Carol to use write?",
              description: "Carol is a participant in this session.",
              severity: "warning",
              allowedDecisions: ["allow-once", "deny"],
            },
          },
          reviewEvidence: full,
        })),
      };
      const source = createApplicationGateway(
        createApplicationGatewaySnapshot({ client: client as never, phase: "connected" }),
      );
      const onDecision = vi.fn();
      renderSurface(request, variant, onDecision, undefined, true, {
        gateway: source.gateway,
      } as unknown as ApplicationContext);
      container.querySelector<HTMLButtonElement>("[data-approval-arguments-show-all]")?.click();
      await waitForSolid(() =>
        expect(text("[data-approval-arguments]")).toBe(
          full.replace("\u2066c\u202Ed", "\\u{2066}c\\u{202E}d"),
        ),
      );
      expect(client.request).toHaveBeenCalledExactlyOnceWith("approval.get", {
        id: request.id,
        includeReviewEvidence: true,
      });
      expect(container.querySelector("[data-approval-arguments-show-all]")).toBeNull();
      buttons()
        .find((button) => button.textContent?.includes("Allow"))!
        .click();
      expect(onDecision).toHaveBeenCalledExactlyOnceWith(request.id, "allow-once");
    },
  );

  it("labels an approval projected from a child session", () => {
    const card = renderCard(approval({ sourceSessionKey: "agent:main:cloud-child" }), "inline");
    expect(card?.textContent).toContain("Approval requested by session cloud-child");
  });

  it("retains command context without exposing the internal session key", () => {
    const card = renderCard(
      approval({
        kind: "exec",
        request: {
          command: "pnpm test",
          host: "gateway",
          cwd: "/workspace",
          resolvedPath: "/usr/bin/pnpm",
          security: "allowlist",
          ask: "on-request",
          agentId: "main",
          sessionKey: "agent:main:session-1",
        },
      }),
      "inline",
    );
    expect(card?.textContent).toContain("This computer");
    expect(card?.textContent).toContain("/workspace");
    expect(card?.textContent).toContain("/usr/bin/pnpm");
    expect(card?.textContent).toContain("allowlist");
    expect(card?.textContent).toContain("on-request");
    expect(card?.textContent).not.toContain("agent:main:session-1");
  });

  it("discloses mobile requests without deciding, retains updates and resets for the next request", () => {
    const onDecision = vi.fn();
    const command = "printf '%s\\n' 'a long command that must remain completely readable'";
    const request = approval({
      kind: "exec",
      request: {
        command,
        host: "gateway",
        cwd: "/workspace/project",
        scope: {
          kind: "standing-grant",
          automation: "Repository status",
          command,
          expiresInDays: 7,
        },
      },
      expiresAtMs: Date.now() + 60_000,
    });
    const view = mountUpdatingCard(request, { presentation: "mobile", onDecision });
    const disclosure = container.querySelector<HTMLDetailsElement>("details")!;
    expect(disclosure.open).toBe(false);
    expect(view.getByRole("timer").getAttribute("aria-label")).toContain("expires in");
    disclosure.querySelector("summary")!.click();
    expect(disclosure.open).toBe(true);
    expect(view.getByText(command)).toBeTruthy();
    expect(view.getByText("Directory")).toBeTruthy();
    expect(view.getByText("/workspace/project")).toBeTruthy();
    expect(onDecision).not.toHaveBeenCalled();

    view.update({ approval: { ...request }, busy: true });
    flush();
    expect(container.querySelector("details")).toBe(disclosure);
    expect(disclosure.open).toBe(true);
    const allow = view.getByRole<HTMLButtonElement>("button", { name: "Allow once" });
    expect(allow.disabled).toBe(true);
    allow.click();
    expect(onDecision).not.toHaveBeenCalled();

    view.update({ busy: false, error: "Approval failed: connection lost" });
    flush();
    expect(view.getByRole("alert").textContent?.trim()).toBe("Approval failed: connection lost");
    expect(container.querySelector(".exec-approval-mobile-metadata")?.textContent).toContain(
      "Approval failed: connection lost",
    );
    view.getByRole("button", { name: "Always allow (7 days)" }).click();
    expect(onDecision).toHaveBeenCalledExactlyOnceWith("approval-1", "allow-always");

    view.update({ approval: { ...request, id: "approval-2" }, canGrant: false });
    flush();
    expect(container.querySelector<HTMLDetailsElement>("details")!.open).toBe(false);
    expect(view.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(view.getByRole("status").textContent).toContain("View only");
  });

  it("cancels an active pointer-triggered mobile disclosure animation on unmount", () => {
    const view = renderSurface(
      approval({
        kind: "exec",
        request: { command: "echo review", host: "gateway", cwd: "/workspace" },
        expiresAtMs: Date.now() + 60_000,
      }),
      "inline",
      undefined,
      "mobile",
    );
    const disclosure = container.querySelector<HTMLDetailsElement>("details")!;
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel, onfinish: null }));
    Object.defineProperty(disclosure, "animate", { configurable: true, value: animate });
    disclosure
      .querySelector("summary")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(disclosure.open).toBe(true);
    expect(animate).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    view.unmount();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("labels a participant session grant as Allow for this session on live and replayed cards", () => {
    const sessionKey = "agent:main:session-1";
    const scope = {
      kind: "participant-session-grant",
      participant: "Carol",
      tool: "write",
    } as const;
    const allowedDecisions = ["allow-once", "allow-always", "deny"] as const;
    const live = plugin({
      title: "Carol wants to use write",
      description: "Carol is a participant in this session.",
      sessionKey,
      scope,
      allowedDecisions,
    });
    const replayed = projectSessionApprovalReplay(
      {
        sessionKey,
        updatedAtMs: 2,
        truncated: false,
        approvals: [
          {
            id: "plugin:replayed",
            status: "pending",
            urlPath: "/approve/plugin%3Areplayed",
            createdAtMs: 1,
            expiresAtMs: 61_000,
            presentation: {
              kind: "plugin",
              title: "Carol wants to use write",
              description: "Carol is a participant in this session.",
              severity: "warning",
              scope,
              allowedDecisions: [...allowedDecisions],
            },
          },
        ],
      },
      sessionKey,
    )[0]!;
    for (const request of [live, replayed]) {
      for (const surface of ["inline", "modal", "sidebar"] as const) {
        const view = renderSurface(request, surface);
        try {
          const labels = buttons().map((button) => button.textContent?.trim());
          expect(labels).toContain("Allow for this session");
          expect(labels).not.toContain("Always allow");
          expect(labels).not.toContain("Always allow here");
        } finally {
          view.unmount();
        }
      }
    }
  });
});
