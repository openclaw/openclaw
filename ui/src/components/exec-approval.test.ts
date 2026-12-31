/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { LOGIN_APPROVAL_WARNING } from "../../../src/infra/exec-approvals-core.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { ExecApprovalRequest } from "../app/exec-approval.ts";
import { i18n } from "../i18n/index.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { mountSolid } from "../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import {
  ExecApproval,
  type ExecApprovalElement,
  type ExecApprovalProps,
} from "./exec-approval-solid.tsx";

let container: HTMLDivElement;
let restoreDialogPolyfill: () => void;
let update: ((props: { props: ExecApprovalProps }) => void) | undefined;
const query = (selector: string) => container.querySelector<HTMLElement>(selector);
const activeId = () => query(".exec-approval-card")?.getAttribute("data-approval-id");

function createExecRequest(overrides: Partial<ExecApprovalRequest> = {}): ExecApprovalRequest {
  return {
    id: "approval-1",
    kind: "exec",
    request: {
      command: "echo hello",
      ask: "on-request",
    },
    createdAtMs: Date.now() - 1_000,
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  };
}

async function renderApproval(
  requestOrQueue: ExecApprovalRequest | ExecApprovalRequest[] = createExecRequest(),
  overrides: Partial<Omit<ExecApprovalProps, "queue" | "onDecision">> & {
    onDecision?: Mock<ExecApprovalProps["onDecision"]>;
  } = {},
) {
  const queue = Array.isArray(requestOrQueue) ? requestOrQueue : [requestOrQueue];
  const onDecision = overrides.onDecision ?? vi.fn<ExecApprovalProps["onDecision"]>();
  const props: ExecApprovalProps = {
    queue,
    busy: overrides.busy ?? false,
    connected: overrides.connected ?? true,
    canGrant: overrides.canGrant ?? true,
    errors: overrides.errors ?? new Map(),
    onDecision,
  };
  if (update) {
    update({ props });
  } else {
    const view = mountSolid(ExecApproval, { props }, container);
    update = (next) => view.update(next);
  }
  const approval = container.querySelector<ExecApprovalElement>("openclaw-exec-approval");
  if (!approval) {
    throw new Error("Expected exec approval");
  }
  await approval.updateComplete;
  return { approval, onDecision };
}

async function renderOpenedApproval(
  requestOrQueue: ExecApprovalRequest | ExecApprovalRequest[] = createExecRequest(),
  overrides: Parameters<typeof renderApproval>[1] = {},
) {
  const rendered = await renderApproval(requestOrQueue, overrides);
  rendered.approval.show();
  await rendered.approval.updateComplete;
  return { ...rendered, ...(await getRenderedModalDialog(container)) };
}

function chord(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, ...init });
}

describe("openclaw-exec-approval", () => {
  beforeEach(async () => {
    restoreDialogPolyfill = installDialogPolyfill();
    await i18n.setLocale("en");
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(async () => {
    update = undefined;
    vi.useRealTimers();
    container.remove();
    await i18n.setLocale("en");
    restoreDialogPolyfill();
    vi.restoreAllMocks();
  });

  it.each(["button", "keyboard"])(
    "passes the displayed login offer through the %s decision",
    async (action) => {
      const shown = createExecRequest({
        request: {
          command: "echo shown",
          cwd: "/home/dev/report  dev ",
          host: "node",
          nodeId: "node-lab-east",
          warningText: LOGIN_APPROVAL_WARNING,
        },
      });
      const { modal, onDecision } = await renderOpenedApproval(shown);
      const decide = () =>
        action === "keyboard"
          ? modal.dispatchEvent(chord("Enter"))
          : query('.exec-approval-actions button[aria-label="Allow once"]')!.click();
      expect(modal.textContent).toContain(LOGIN_APPROVAL_WARNING);
      expect(modal.querySelector(".exec-approval-warning strong")?.textContent).toBe(
        "Always allow",
      );
      expect(modal.textContent).toContain("node-lab-east");
      expect(modal.textContent).toContain(`"/home/dev/report  dev "`);
      decide();
      expect(onDecision).toHaveBeenLastCalledWith(shown, "allow-once");
      const changed = { ...shown, request: { ...shown.request, command: "echo changed" } };
      await renderApproval(changed, { onDecision });
      await flush();
      decide();
      expect(onDecision).toHaveBeenLastCalledWith(changed, "allow-once");
    },
  );

  it("updates login disclosure with the choices in the open dialog", async () => {
    const request = {
      command: "echo shown",
      cwd: "/work",
      host: "gateway" as const,
      warningText: LOGIN_APPROVAL_WARNING + "\nExtra warning",
      scope: {
        kind: "standing-grant" as const,
        automation: "Nightly",
        command: "echo shown",
        expiresInDays: 7,
      },
    };
    const { modal } = await renderOpenedApproval(createExecRequest({ request }));
    const [startup, repeat] = LOGIN_APPROVAL_WARNING.split("\n\n");
    for (const allowedDecisions of [
      ["allow-once", "deny"],
      ["deny"],
      ["allow-always", "deny"],
    ] as const) {
      await renderApproval(
        createExecRequest({ request: { ...request, allowedDecisions: [...allowedDecisions] } }),
      );
      await flush();
      const always = allowedDecisions.some((decision) => decision === "allow-always");
      expect(modal.querySelector(".exec-approval-warning")?.textContent).toBe(
        (always ? LOGIN_APPROVAL_WARNING : startup) + "\nExtra warning",
      );
      expect(modal.textContent?.includes(repeat!)).toBe(always);
      expect(modal.textContent).toContain("Nightly");
      expect(modal.textContent).toContain("7");
      expect(modal.textContent?.includes("Always allow runs")).toBe(always);
    }
  });

  it("uses one pending presentation for keyboard and button decisions", async () => {
    const pending = createDeferred();
    const onDecision = vi.fn<ExecApprovalProps["onDecision"]>(() => pending.promise);
    const { dialog } = await renderOpenedApproval(createExecRequest(), { onDecision });
    dialog.dispatchEvent(chord("Enter"));
    await waitForSolid(() => {
      expect(onDecision).toHaveBeenCalledOnce();
      expect(query(".exec-approval-actions button")?.hasAttribute("disabled")).toBe(true);
    });
    dialog.dispatchEvent(chord("Enter"));
    expect(onDecision).toHaveBeenCalledOnce();
    pending.resolve();
    await waitForSolid(() =>
      expect(query(".exec-approval-actions button")?.hasAttribute("disabled")).toBe(false),
    );
  });

  it("does not show exec unavailable copy for restricted plugin approvals", async () => {
    await renderOpenedApproval(
      createExecRequest({
        id: "plugin-approval-1",
        kind: "plugin",
        request: {
          command: "Plugin approval",
          allowedDecisions: ["allow-once", "deny"],
        },
        pluginTitle: "Plugin approval",
      }),
    );
    expect(
      Array.from(container.querySelectorAll(".exec-approval-actions button > span")).map((label) =>
        label.textContent?.trim(),
      ),
    ).toEqual(["Deny", "Allow once"]);
    expect(container.querySelector(".exec-approval-warning")).toBeNull();
  });

  it("keeps the visible and accessible expiry countdowns synchronized", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    let nowMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const { dialog } = await renderOpenedApproval(createExecRequest({ expiresAtMs: 90_500 }));
    const countdown = query(".exec-approval-countdown");
    if (!countdown) {
      throw new Error("Expected approval countdown");
    }
    flush();

    expect(countdown.textContent?.trim()).toBe("1:31");
    expect(dialog.getAttribute("aria-description")).toBe("expires in 1:31");

    const card = container.querySelector(".exec-approval-card");
    nowMs = 1_000;
    const tick = intervals.mock.calls.find(([, delay]) => delay === 1_000)?.[0];
    if (typeof tick !== "function") {
      throw new Error("Expected countdown interval");
    }
    tick();
    flush();
    expect(countdown.textContent?.trim()).toBe("1:30");
    await getRenderedModalDialog(container);

    expect(dialog.getAttribute("aria-description")).toBe("expires in 1:30");
    expect(container.querySelector(".exec-approval-card")).toBe(card);
  });

  it("releases the clock while a retained modal shows an expired approval", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const cleared = vi.spyOn(globalThis, "clearInterval");
    let nowMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const request = createExecRequest({ expiresAtMs: -1 });
    const { dialog } = await renderOpenedApproval(request);
    const card = query(".exec-approval-card");
    expect(dialog.getAttribute("aria-description")).toBe("expired");
    expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(0);

    await renderApproval({ ...request, expiresAtMs: 2_000 });
    expect(query(".exec-approval-card")).toBe(card);
    expect(dialog.getAttribute("aria-description")).toBe("expires in 0:02");
    const clockIntervals = intervals.mock.calls.flatMap(([tick, delay], index) =>
      delay === 1_000 ? [{ tick, handle: intervals.mock.results[index]?.value }] : [],
    );
    expect(clockIntervals).toHaveLength(1);
    const clock = clockIntervals[0];
    if (typeof clock?.tick !== "function") {
      throw new Error("Expected countdown interval");
    }
    nowMs = 2_000;
    clock.tick();
    flush();
    await getRenderedModalDialog(container);
    expect(query(".exec-approval-card")).toBe(card);
    expect(dialog.getAttribute("aria-description")).toBe("expired");
    expect(cleared).toHaveBeenCalledWith(clock.handle);
  });

  it("selects another queued request without changing queue order", async () => {
    const queue = [
      createExecRequest({ id: "approval-oldest", createdAtMs: 1 }),
      createExecRequest({
        id: "approval-newer",
        createdAtMs: 2,
        request: { command: "pnpm test", agentId: "worker" },
      }),
    ];
    const { approval, onDecision } = await renderOpenedApproval(queue);
    expect(activeId()).toBe("approval-oldest");
    container.querySelector<HTMLButtonElement>(".exec-approval-list__item")?.click();
    await approval.updateComplete;

    expect(activeId()).toBe("approval-newer");
    expect(queue.map((entry) => entry.id)).toEqual(["approval-oldest", "approval-newer"]);
    container
      .querySelector<HTMLButtonElement>('.exec-approval-actions button[aria-label="Allow once"]')!
      .click();
    expect(onDecision).toHaveBeenCalledWith(queue[1], "allow-once");
  });

  it("keeps focus on a queued request while the dialog receives updates", async () => {
    const active = createExecRequest({ id: "approval-active" });
    const queued = createExecRequest({
      id: "approval-queued",
      request: { command: "pnpm test", agentId: "worker" },
    });
    const { approval } = await renderOpenedApproval([active, queued]);
    const row = query(".exec-approval-list__item")!;
    row.focus();
    expect(document.activeElement).toBe(row);

    const refreshed = { ...queued, request: { ...queued.request, command: "pnpm test ui" } };
    const added = createExecRequest({ id: "approval-added" });
    await renderApproval([added, active, refreshed]);
    await approval.updateComplete;

    expect(container.querySelectorAll(".exec-approval-list__item")).toHaveLength(2);
    expect(row.textContent).toContain("pnpm test ui");
    expect(document.activeElement).toBe(row);
  });

  it("keeps complete queued commands and agent names available when the row is compact", async () => {
    const command = `${"a".repeat(60)}🙂 --with-extra-arguments\n  --output /workspace/report.txt`;
    const agent = "release-review-worker";
    await renderOpenedApproval([
      createExecRequest({ id: "approval-active", createdAtMs: 1 }),
      createExecRequest({
        id: "approval-queued",
        createdAtMs: 2,
        request: { command, agentId: agent },
      }),
    ]);
    expect(container.querySelector(".exec-approval-list__command")?.textContent).toBe(command);
    const row = container.querySelector<HTMLButtonElement>(".exec-approval-list__item")!;
    expect(row.getAttribute("aria-label")).toContain(command);
    expect(row.getAttribute("aria-label")).toContain(agent);
    row.click();
    await waitForSolid(() =>
      expect(container.querySelector(".exec-approval-command")?.textContent).toBe(command),
    );
  });

  it.each([
    [
      "approval chords",
      [
        ["Enter", {}],
        ["Enter", { shiftKey: true }],
        ["в", { code: "KeyD", metaKey: false, ctrlKey: true }],
      ],
      ["allow-once", "allow-always", "deny"],
    ],
    [
      "bare keys and alt chords",
      [
        ["a", { metaKey: false }],
        ["Enter", { metaKey: false }],
        ["d", { metaKey: false }],
        ["Enter", { altKey: true }],
      ],
      [],
    ],
    [
      "auto-repeat",
      [
        ["Enter", { repeat: true }],
        ["Enter", { shiftKey: true, repeat: true }],
      ],
      [],
    ],
  ] as const)("handles %s without unintended decisions", async (_name, events, decisions) => {
    const presented = createExecRequest();
    const { onDecision, modal } = await renderOpenedApproval(presented);
    events.forEach(([key, init]) => modal.dispatchEvent(chord(key, init)));
    expect(onDecision.mock.calls).toEqual(decisions.map((decision) => [presented, decision]));
  });

  it.each([true, false])(
    "disables decisions with approval access unavailable, connected=%s",
    async (connected) => {
      const { onDecision, modal } = await renderOpenedApproval(createExecRequest(), {
        canGrant: false,
        connected,
      });
      const buttons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(".exec-approval-actions button"),
      );

      expect(buttons.every((button) => button.disabled)).toBe(true);
      buttons[0]?.click();
      modal.dispatchEvent(chord("Enter"));
      modal.dispatchEvent(chord("d"));

      expect(onDecision).not.toHaveBeenCalled();
    },
  );

  it("allows the creator's exact request by keyboard without broad approvals", async () => {
    const { onDecision, modal } = await renderOpenedApproval(
      createExecRequest({ canDecide: true }),
      { canGrant: false },
    );
    modal.dispatchEvent(chord("Enter"));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ id: "approval-1", canDecide: true }),
      "allow-once",
    );
  });

  it("keeps the displayed approval pinned when an older request arrives", async () => {
    const newer = createExecRequest({ id: "approval-newer", createdAtMs: 2_000 });
    const older = createExecRequest({ id: "approval-older", createdAtMs: 1_000 });
    const { approval } = await renderOpenedApproval([newer]);
    expect(activeId()).toBe("approval-newer");

    await renderApproval([older, newer]);
    await approval.updateComplete;
    expect(activeId()).toBe("approval-newer");

    await renderApproval([older]);
    await approval.updateComplete;
    expect(activeId()).toBe("approval-older");
  });

  it("guards shortcuts while busy, disallowed, or focused in text input", async () => {
    const restricted = createExecRequest({
      request: { command: "echo hello", allowedDecisions: ["allow-once", "deny"] },
    });
    const onDecision = vi.fn();
    const rendered = await renderOpenedApproval(restricted, { busy: true, onDecision });
    rendered.modal.dispatchEvent(chord("Enter"));

    await renderApproval(restricted, { onDecision });
    const refreshed = await getRenderedModalDialog(container);
    refreshed.modal.dispatchEvent(chord("Enter", { shiftKey: true }));
    const input = document.createElement("input");
    refreshed.modal.append(input);
    input.dispatchEvent(chord("d", { composed: true }));
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const editorChild = document.createElement("span");
    editor.append(editorChild);
    refreshed.modal.append(editor);
    editorChild.dispatchEvent(chord("Enter", { composed: true }));

    expect(onDecision).not.toHaveBeenCalled();
  });

  it("blocks dismissal while a decision is in flight", async () => {
    const { onDecision, modal } = await renderOpenedApproval(
      createExecRequest({ request: { command: "echo hello" } }),
      { busy: true },
    );
    const cancel = new CustomEvent("modal-cancel", {
      bubbles: true,
      composed: true,
      cancelable: true,
    });

    expect(modal.dispatchEvent(cancel)).toBe(false);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("records dialogOpen only while the dialog is explicitly open", async () => {
    const { approval, onDecision } = await renderApproval();
    const opener = document.createElement("button");
    container.append(opener);
    opener.focus();
    expect(approval.dialogOpen).toBe(false);
    expect(container.querySelector("openclaw-modal-dialog")).toBeNull();

    approval.show();
    await approval.updateComplete;
    expect(approval.dialogOpen).toBe(true);

    const { dialog } = await getRenderedModalDialog(container);
    expect(dialog.open).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    await approval.updateComplete;
    expect(approval.dialogOpen).toBe(false);
    expect(container.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(onDecision).not.toHaveBeenCalled();

    approval.show();
    await approval.updateComplete;
    const reopened = await getRenderedModalDialog(container);
    expect(reopened.dialog.open).toBe(true);
    expect(approval.dialogOpen).toBe(true);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("closes and resets after the approval queue drains", async () => {
    await renderOpenedApproval();
    expect(container.querySelector("openclaw-modal-dialog")).not.toBeNull();

    let rendered = await renderApproval([]);
    await rendered.approval.updateComplete;
    expect(container.querySelector("openclaw-modal-dialog")).toBeNull();

    rendered = await renderApproval();
    await rendered.approval.updateComplete;

    expect(container.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it("returns focus to the supplied opener when focus moved before the dialog mounted", async () => {
    const { approval } = await renderApproval();
    const opener = container.appendChild(document.createElement("button"));
    const laterFocus = container.appendChild(document.createElement("input"));
    laterFocus.focus();

    approval.show({ opener, pane: null });
    const { dialog } = await getRenderedModalDialog(container);
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));

    expect(document.activeElement).toBe(opener);
  });
});
