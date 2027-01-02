/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { createApplicationConfigCapability } from "../../app/config.ts";
import type { NativeTerminalHost } from "../../app/native-terminal-toolbar.ts";
import { createInitializationContext } from "../../pages/chat/chat-application-context.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import {
  createModalDialogTestFixture,
  getRenderedModalDialog,
} from "../../test-helpers/modal-dialog.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import * as confirmation from "../confirm-dialog.ts";
import { PANEL_HOSTED_TABS_CHANGE_EVENT } from "../panel-hosted-tabs.ts";
import { TERMINAL_PANEL_DOCK_BOTTOM_EVENT } from "../panel-toggle-contract.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import {
  eventGateway,
  mountPanel,
  panelButton,
  panelTestStorage,
  togglePanel,
} from "./terminal-panel-lifecycle.test-support.ts";
import {
  createTerminalController,
  createTerminalGatewayClient,
  createTestTerminalPanel,
  defineTestTerminalPanelElement,
  terminalOpenResult,
  type CreateGhosttyTerminalMock,
} from "./terminal-panel.test-support.ts";
import type { OpenClawTerminalPanel } from "./terminal-panel.ts";
import { observeTerminalRestoreInput } from "./terminal-restore-input.ts";

const createGhosttyTerminalMock: CreateGhosttyTerminalMock = vi.fn();
const tagName = defineTestTerminalPanelElement(createGhosttyTerminalMock);
const TERMINAL_UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;
type SessionReply = ReturnType<typeof terminalOpenResult>;
panelTestStorage(
  createGhosttyTerminalMock,
  false,
  () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  },
  () => {
    for (const panel of document.querySelectorAll<OpenClawTerminalPanel>(tagName)) {
      panel.closeTerminalPanel();
    }
  },
);

async function mount(props: Partial<OpenClawTerminalPanel> = {}) {
  let sequence = 0;
  let nextOpen: ReturnType<typeof createDeferred<SessionReply>> | undefined;
  const client: TerminalGatewayClient = createTerminalGatewayClient(async <T>(method: string) => {
    if (method === "terminal.open") {
      const reply = nextOpen;
      nextOpen = undefined;
      const immediate = terminalOpenResult(`session-${++sequence}`);
      return (reply ? await reply.promise : immediate) as T;
    }
    return (method === "terminal.list" ? { sessions: [] } : { ok: true }) as T;
  });
  const panel = createPanel(client, { embedded: true, tabsInHeader: true, ...props });
  await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
  await panel.updateComplete;
  return {
    panel,
    client,
    deferNextOpen: () => {
      nextOpen = createDeferred<SessionReply>();
      return nextOpen;
    },
  };
}

function mountActions(panel: OpenClawTerminalPanel) {
  const container = document.body.appendChild(document.createElement("div"));
  const update = () => {
    const actions = panel.hostedActions;
    if (container.firstChild !== actions) {
      container.replaceChildren(...(actions ? [actions] : []));
    }
  };
  panel.addEventListener(PANEL_HOSTED_TABS_CHANGE_EVENT, update);
  update();
  return container;
}

const button = (container: HTMLElement, label: string) =>
  panelButton(container, `[aria-label="${label}"]`)!;

describe("Terminal panel hosted tabs", () => {
  beforeEach(() => {
    createGhosttyTerminalMock.mockImplementation(async () => createTerminalController());
  });

  it.each(["reconnect", "context replacement"] as const)(
    "settles queued header changes and restores a live terminal after %s",
    async (transition) => {
      const oldController = createTerminalController();
      createGhosttyTerminalMock.mockResolvedValueOnce(oldController);
      const session = terminalOpenResult("retained-session");
      const client = createPickerClient(true, session, false);
      const first = createInitializationContext();
      const provider = createApplicationContextProvider(first);
      const panel = createTestTerminalPanel(tagName);
      panel.client = client;
      panel.available = panel.embedded = panel.tabsInHeader = true;
      provider.append(panel);
      document.body.append(provider);
      panel.toggle();
      await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
      await panel.updateComplete;
      const oldViewport = panel.querySelector(".tp-viewport");

      panel.tabsInHeader = false;
      const pending = panel.updateComplete;
      if (transition === "reconnect") {
        panel.remove();
        await pending;
        provider.append(panel);
      } else {
        provider.setContext({ ...first, basePath: "/replacement" });
        await pending;
      }
      await waitForFast(() => expect(createGhosttyTerminalMock).toHaveBeenCalledTimes(2));
      await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
      await panel.updateComplete;
      expect(oldController.dispose).toHaveBeenCalledOnce();
      expect(panel.querySelector(".tp-viewport")).not.toBe(oldViewport);
      expect(panel.querySelector(".tp-header")).not.toBeNull();
      const terminalHost = createGhosttyTerminalMock.mock.calls[1]![0].parent;
      expect(panel.contains(terminalHost)).toBe(true);
      expect(terminalHost.style.display).toBe("block");

      panel.tabsInHeader = true;
      await panel.updateComplete;
      expect(panel.querySelector(".tp-header")).toBeNull();
      expect(panel.hostedTabs).toHaveLength(1);
      expect(panel.contains(terminalHost)).toBe(true);
    },
  );

  it("notifies on tab, selection, booting and header handoff changes, without repeating unrelated renders", async () => {
    const { panel, deferNextOpen } = await mount();
    const firstId = panel.activeHostedTabId!;
    const closedHost = createGhosttyTerminalMock.mock.calls[0]![0].parent;
    const reply = deferNextOpen();
    const changed = vi.fn();
    document.body.addEventListener(PANEL_HOSTED_TABS_CHANGE_EVENT, changed);
    try {
      togglePanel(panel, { open: true, newSession: true });
      await waitForFast(() => expect(panel.hostedTabs).toHaveLength(2));
      await panel.updateComplete;
      expect(panel.hostedTabs[1]?.className).toBe("is-connecting");
      expect(changed).toHaveBeenCalled();
      expect(changed.mock.calls[0]?.[0]).toMatchObject({
        target: panel,
        bubbles: true,
        composed: true,
      });
      const openingCount = changed.mock.calls.length;
      reply.resolve({ ...terminalOpenResult("session-2"), shell: "/bin/bash" });
      await waitForFast(() =>
        expect(panel.hostedTabs[1]).toMatchObject({ label: "bash", className: "is-live" }),
      );
      await panel.updateComplete;
      expect(changed.mock.calls.length).toBeGreaterThan(openingCount);
      const readyCount = changed.mock.calls.length;
      const firstController = await createGhosttyTerminalMock.mock.results[0]!.value;
      firstController.terminal.focus.mockClear();
      firstController.terminal.renderer.render.mockClear();
      panel.selectHostedTab(firstId, new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      expect(panel.activeHostedTabId).toBe(firstId);
      await panel.updateComplete;
      expect(firstController.terminal.focus).not.toHaveBeenCalled();
      expect(firstController.terminal.renderer.render).toHaveBeenCalled();
      panel.hostedTabs.find((tab) => tab.id === firstId)!.onActivate!();
      await waitForFast(() => expect(firstController.terminal.focus).toHaveBeenCalledOnce());
      expect(changed.mock.calls.length).toBeGreaterThan(readyCount);
      const stableCount = changed.mock.calls.length;
      panel.themeMode = "light";
      await panel.updateComplete;
      panel.themeMode = "dark";
      await panel.updateComplete;
      expect(changed).toHaveBeenCalledTimes(stableCount);
      panel.tabsInHeader = false;
      await panel.updateComplete;
      expect(changed).toHaveBeenCalledTimes(stableCount + 1);
      panel.tabsInHeader = true;
      await panel.updateComplete;
      expect(changed).toHaveBeenCalledTimes(stableCount + 2);
      await panel.closeHostedTab(firstId);
      expect(panel.hostedTabs.some((tab) => tab.id === firstId)).toBe(false);
      expect(panel.contains(closedHost)).toBe(false);
      expect(panel.contains(createGhosttyTerminalMock.mock.calls[1]![0].parent)).toBe(true);
    } finally {
      reply.resolve(terminalOpenResult("session-2"));
      document.body.removeEventListener(PANEL_HOSTED_TABS_CHANGE_EVENT, changed);
    }
  });

  it("keeps mobile docking hosted and routes upload through the embedded composer", async () => {
    const { panel } = await mount({ mobile: true, agentId: "main" });
    const actions = mountActions(panel);
    panel.selectHostedTab(panel.activeHostedTabId!);
    await panel.updateComplete;
    const inputClick = vi.spyOn(panel.querySelector<HTMLInputElement>(".tp-file-input")!, "click");
    button(panel, "Add files to terminal").click();
    expect(inputClick).toHaveBeenCalledOnce();
    expect(button(panel, "Add files to terminal").disabled).toBe(false);
    const read = createDeferred<ArrayBuffer>();
    const file = new File(["synthetic"], "pending.txt");
    Object.defineProperty(file, "arrayBuffer", { value: () => read.promise });
    const input = panel.querySelector<HTMLInputElement>(".tp-file-input")!;
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change"));
    await panel.updateComplete;
    expect(button(panel, "Add files to terminal").disabled).toBe(true);
    panel.querySelector<HTMLButtonElement>(".tp-upload-cancel")!.click();
    read.resolve(new ArrayBuffer(0));
    await read.promise;
    await panel.updateComplete;
    expect(button(panel, "Add files to terminal").disabled).toBe(false);
    const dock = vi.fn();
    window.addEventListener(TERMINAL_PANEL_DOCK_BOTTOM_EVENT, dock);
    try {
      const dockButton = button(actions, "Dock to bottom");
      dockButton.click();
      expect(dock.mock.calls[0]?.[0].detail).toEqual({
        agentId: "main",
        dock: "bottom",
        open: true,
      });
      await panel.updateComplete;
      expect(panel.hostedTabs).toHaveLength(0);
      expect(panel.querySelector(".tp-composer")).toBeNull();
      panel.closeTerminalPanel();
      panel.remove();
      await Promise.resolve();
      dockButton.click();
      expect(dock).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(TERMINAL_PANEL_DOCK_BOTTOM_EVENT, dock);
    }
  });

  it("keeps mobile Sessions internal and returns focus on Escape", async () => {
    const { panel } = await mount({ mobile: true });
    button(panel, "Terminal sessions").click();
    await waitForFast(() =>
      expect(document.activeElement).toBe(panel.querySelector(".tp-session-refresh")),
    );
    const menu = panel.querySelector(".tp-session-menu--inline")!;
    expect(menu.getAttribute("role")).toBe("region");
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, composed: true }));
    await panel.updateComplete;
    expect(panel.querySelector(".tp-session-menu--inline")).toBe(menu);
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await panel.updateComplete;
    await waitForFast(() =>
      expect(document.activeElement).toBe(button(panel, "Terminal sessions")),
    );
    expect(panel.querySelector(".tp-session-menu")).toBeNull();
    expect(panel.hostedTabs).toHaveLength(1);
  });

  it.each(["cancel", "reject"] as const)(
    "keeps a live terminal after %s confirmation",
    async (outcome) => {
      const { panel, client } = await mount({ mobile: true });
      const request = vi.spyOn(client, "request");
      const failure = new Error("Close confirmation unavailable. Try again.");
      if (outcome === "reject") {
        vi.spyOn(confirmation, "showConfirmDialog").mockRejectedValueOnce(failure);
      }
      const id = panel.activeHostedTabId!;
      const modal = createModalDialogTestFixture();
      try {
        const closing = modal.track(panel.closeHostedTab(id));
        if (outcome === "cancel") {
          const { dialog } = await getRenderedModalDialog(document.body);
          const cancel = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
            (control) => control.textContent?.trim() === "Cancel",
          );
          expect(cancel).toBeDefined();
          cancel!.click();
        }
        await closing;
        if (outcome === "reject") {
          await waitForFast(() => expect(panel.textContent).toContain(failure.message));
        }
        expect(panel.activeHostedTabId).toBe(id);
        expect(panel.hostedTabs).toHaveLength(1);
        expect(request.mock.calls.some(([method]) => method === "terminal.close")).toBe(false);
      } finally {
        panel.closeTerminalPanel();
        await modal.cleanup();
      }
    },
  );
});

function createPanel(client: TerminalGatewayClient, props: Partial<OpenClawTerminalPanel> = {}) {
  return mountPanel(tagName, { client, available: true, ...props }, !props.embedded);
}

function createPickerClient(
  listCurrent: boolean | (() => boolean) = false,
  session = terminalOpenResult("current-1"),
  attached = true,
  openSessionId = session.sessionId,
) {
  return createTerminalGatewayClient(
    async <T>(method: string) =>
      (method === "terminal.open"
        ? terminalOpenResult(openSessionId)
        : method === "terminal.attach"
          ? { ...session, buffer: "", seq: 0 }
          : method === "terminal.list"
            ? (typeof listCurrent === "function" ? listCurrent() : listCurrent)
              ? { sessions: [{ ...session, attached, createdAtMs: 1 }] }
              : {}
            : { ok: true }) as T,
  ) satisfies TerminalGatewayClient;
}

describe("Native terminal toolbar", () => {
  it("keeps one bar for back, tabs and a confirmed close of the active shell", async () => {
    localStorage.clear();
    createGhosttyTerminalMock.mockImplementation(async () => createTerminalController());
    let sequence = 0;
    let running: string[] = [];
    const request = vi.fn(async (method: string): Promise<unknown> =>
      method === "terminal.open"
        ? { ...terminalOpenResult(`session-${++sequence}`), title: `Shell ${sequence}` }
        : method === "terminal.attach"
          ? { ...terminalOpenResult("session-3"), title: "Shell 3", buffer: "", seq: 0 }
          : method === "terminal.list"
            ? {
                sessions: running.map((id) =>
                  Object.assign(terminalOpenResult(id), { attached: false, createdAtMs: 1 }),
                ),
              }
            : { ok: true },
    );
    let describeHost = (_host: NativeTerminalHost) => {};
    const toolbar = {
      back: vi.fn(),
      setVisible: vi.fn(),
      onHost: (listener: (host: NativeTerminalHost) => void) => {
        describeHost = listener;
        listener({ gatewayName: "Studio" });
        return () => {};
      },
    };
    const client = createTerminalGatewayClient(request as TerminalGatewayClient["request"]);
    const panel = mountPanel(
      tagName,
      { client, available: true, fullscreen: true, toolbar },
      false,
    );
    const bar = () => panel.querySelector<HTMLElement>(".tp-toolbar")!;
    const tabs = () => [...panel.querySelectorAll<HTMLElement>('.tp-toolbar [role="tab"]')];
    const closed = () => request.mock.calls.filter(([method]) => method === "terminal.close");
    const nativeBack = () => {
      const event = new Event("openclaw:native-file-back", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await waitForFast(() => expect(bar().textContent).toContain("Shell 1"));
    expect(toolbar.setVisible).toHaveBeenLastCalledWith(true);
    expect(panel.querySelector(".tp-header")).toBeNull();
    expect(tabs()).toHaveLength(0);
    const labelledBy = panel.querySelector(".tp-viewport")!.getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelledBy)?.textContent).toContain("Shell 1");
    button(bar(), "Back").click();
    expect(toolbar.back).toHaveBeenCalledOnce();
    describeHost({ gatewayName: "Studio", keyboardVisible: true });
    await Promise.resolve();
    button(bar(), "Back").click();
    expect(toolbar.back).toHaveBeenCalledOnce();
    describeHost({ gatewayName: "Studio" });

    button(bar(), "New terminal session").click();
    await waitForFast(() => expect(tabs()).toHaveLength(2));
    button(bar(), "New terminal session").click();
    await waitForFast(() => expect(tabs()).toHaveLength(3));
    tabs()[0]!.click();
    await waitForFast(() =>
      expect(
        [...bar().querySelectorAll(".tabstrip-tab__close")].map((close) =>
          close.getAttribute("aria-label"),
        ),
      ).toEqual(["Close terminal session: Shell 1"]),
    );

    button(bar(), "Close terminal session: Shell 1").click();
    await waitForFast(() =>
      expect(document.body.textContent).toContain("This ends the running shell on Studio."),
    );
    expect(nativeBack()).toBe(true);
    await waitForFast(() => expect(document.querySelector(".confirm-dialog")).toBeNull());
    expect(closed()).toHaveLength(0);
    expect(nativeBack()).toBe(false);

    button(bar(), "Close terminal session: Shell 1").click();
    await waitForFast(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
    document.querySelector<HTMLButtonElement>(".confirm-dialog .danger")!.click();
    await waitForFast(() => expect(tabs()).toHaveLength(2));
    expect(closed()).toEqual([["terminal.close", { sessionId: "session-1" }]]);
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    panel.remove();
    await waitForFast(() => expect(toolbar.setVisible).toHaveBeenLastCalledWith(false));

    sessionStorage.clear();
    running = ["session-3"];
    const reopened = mountPanel(
      tagName,
      { client, available: true, fullscreen: true, toolbar },
      false,
    );
    await waitForFast(() =>
      expect(reopened.querySelector(".tp-toolbar__title")?.textContent).toContain("Shell 3"),
    );
    expect(request.mock.calls.filter(([method]) => method === "terminal.open")).toHaveLength(3);
    expect(request.mock.calls.filter(([method]) => method === "terminal.attach")).toHaveLength(1);
    reopened.remove();
  });
});

it("keeps folder names stable and marks output until the session is visited", async () => {
  localStorage.clear();
  createGhosttyTerminalMock.mockImplementation(async () => createTerminalController());
  let sequence = 0;
  let attached = 0;
  let running: string[] = [];
  const gateway = eventGateway((method) =>
    method === "terminal.open"
      ? { ...terminalOpenResult(`session-${++sequence}`), cwd: "/work/Launch notes" }
      : method === "terminal.list"
        ? {
            sessions: running.map((id) => ({
              ...terminalOpenResult(id),
              attached: false,
              createdAtMs: 1,
            })),
          }
        : method === "terminal.attach"
          ? {
              ...terminalOpenResult(running[attached++]!),
              cwd: "/work/Launch notes",
              buffer: "",
              seq: 0,
            }
          : { ok: true },
  );
  const toolbar = { back: vi.fn(), setVisible: vi.fn(), onHost: () => () => {} };
  let panel = mountPanel(
    tagName,
    { client: gateway.client, available: true, fullscreen: true, toolbar },
    false,
  );
  const bar = () => panel.querySelector<HTMLElement>(".tp-toolbar")!;
  const tabs = () =>
    [...bar().querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => [
      tab.querySelector(".tabstrip-tab__label")!.textContent,
      tab.querySelector(".tabstrip-tab__status")!.textContent,
    ]);
  await waitForFast(() => expect(bar().textContent).toContain("Launch notes"));
  for (const count of [2, 3]) {
    button(bar(), "New terminal session").click();
    await waitForFast(() => expect(tabs()).toHaveLength(count));
  }
  await waitForFast(() => expect(tabs()[2]).toEqual(["Launch notes · 3", "Running"]));
  gateway.emit("terminal.data", { sessionId: "session-2", seq: 4, data: "done" });
  await waitForFast(() => expect(tabs()[1]).toEqual(["Launch notes · 2", "New output"]));
  gateway.emit("terminal.exit", { sessionId: "session-1", exitCode: 0, reason: "process_exit" });
  await waitForFast(() =>
    expect(tabs()).toEqual([
      ["Launch notes · 2", "New output"],
      ["Launch notes · 3", "Running"],
    ]),
  );
  bar().querySelector<HTMLElement>('[role="tab"]')!.click();
  await waitForFast(() => expect(tabs()[0]).toEqual(["Launch notes · 2", "Running"]));
  panel.remove();

  sessionStorage.clear();
  running = ["session-2", "session-3"];
  panel = mountPanel(
    tagName,
    { client: gateway.client, available: true, fullscreen: true, toolbar },
    false,
  );
  await waitForFast(() =>
    expect(tabs().map(([name]) => name)).toEqual(["Launch notes · 2", "Launch notes · 3"]),
  );
  button(bar(), "New terminal session").click();
  await waitForFast(() => expect(tabs()[2]?.[0]).toBe("Launch notes"));
  panel.remove();
});

it("reconnects a paused shell and warns once about input that may have arrived", async () => {
  localStorage.clear();
  createGhosttyTerminalMock.mockImplementation(async () => {
    const controller = createTerminalController();
    controller.setReadOnly.mockImplementation((readOnly: boolean) => {
      controller.readOnly = readOnly;
    });
    return controller;
  });
  const attaching = createDeferred();
  let rejectInput = true;
  const gateway = eventGateway(async (method) => {
    if (method === "terminal.input" && rejectInput) {
      throw new Error("connection lost");
    }
    if (method === "terminal.attach") {
      await attaching.promise;
    }
    return method === "terminal.open"
      ? terminalOpenResult("session-1")
      : method === "terminal.attach"
        ? { ...terminalOpenResult("session-1"), buffer: "", seq: 0 }
        : method === "terminal.list"
          ? { sessions: [{ ...terminalOpenResult("session-1"), attached: true, createdAtMs: 1 }] }
          : { ok: true };
  });
  const onReconnect = vi.fn();
  const toolbar = { back: vi.fn(), setVisible: vi.fn(), onHost: () => () => {} };
  const panel = mountPanel(
    tagName,
    { client: gateway.client, available: true, fullscreen: true, toolbar, onReconnect },
    false,
  );
  const type = (text: string) =>
    createGhosttyTerminalMock.mock.calls[0]![0].onData?.(new TextEncoder().encode(text));
  await waitForFast(() => expect(panel.querySelector(".tp-toolbar__light")).not.toBeNull());
  type("deploy");
  await waitForFast(() =>
    expect(panel.textContent).toContain("Input may have reached the Gateway."),
  );
  panel.gatewayConnected = false;
  await waitForFast(() => expect(panel.textContent).toContain("Terminal input paused"));
  panel.querySelector<HTMLButtonElement>(".tp-strip__action")!.click();
  expect(onReconnect).toHaveBeenCalledOnce();
  type("dropped while paused");

  rejectInput = false;
  panel.gatewayConnected = true;
  await waitForFast(() => expect(gateway.calls("terminal.attach")).toHaveLength(1));
  type("dropped while reattaching");
  expect(panel.querySelector(".tp-strip")?.textContent).toBe("Terminal input paused");
  attaching.resolve();
  await waitForFast(() => expect(panel.querySelector(".tp-strip")).toBeNull());
  expect(panel.textContent).toContain("Input may have reached the Gateway.");
  expect(gateway.calls("terminal.input")).toEqual([{ sessionId: "session-1", data: "deploy" }]);
  document.documentElement.style.setProperty("--bg", "#0e1015");
  const query = "\u001b]11;?\u0007";
  gateway.emit("terminal.data", { sessionId: "session-1", seq: query.length, data: query });
  await waitForFast(() => expect(gateway.calls("terminal.input")).toHaveLength(2));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(panel.querySelector(".tp-toolbar__uncertain")).not.toBeNull();
  type("status");
  await waitForFast(() => expect(panel.querySelector(".tp-toolbar__uncertain")).toBeNull());

  gateway.emit("terminal.data", { sessionId: "session-1", seq: 1000, data: "gap" });
  type("refused while recovering");
  await waitForFast(() => expect(panel.textContent).toContain("Terminal input is paused."));
  await waitForFast(() => {
    type("ready");
    expect(panel.textContent).not.toContain("Terminal input is paused.");
  });

  const large = new File(["x"], "recording.mov");
  Object.defineProperty(large, "size", { value: 64 * 1024 * 1024 });
  const input = panel.querySelector<HTMLInputElement>(".tp-file-input")!;
  Object.defineProperty(input, "files", { value: [large] });
  input.dispatchEvent(new Event("change"));
  await waitForFast(() =>
    expect(panel.querySelector(".tp-strip__text")?.textContent).toBe(
      "Couldn’t upload recording.mov. Choose a file no larger than 16 MiB.",
    ),
  );
  const actions = panel.querySelectorAll<HTMLButtonElement>(".tp-strip__action");
  expect([...actions].map((action) => action.textContent)).toEqual(["Dismiss"]);
  actions[0]!.click();
  await waitForFast(() => expect(panel.querySelector(".tp-strip")).toBeNull());

  rejectInput = true;
  type("deploy again");
  await waitForFast(() => expect(panel.querySelector(".tp-toolbar__uncertain")).not.toBeNull());
  panel.remove();
  sessionStorage.clear();
  const reopened = mountPanel(
    tagName,
    { client: gateway.client, available: true, fullscreen: true, toolbar, onReconnect },
    false,
  );
  await waitForFast(() =>
    expect(reopened.textContent).toContain("Input may have reached the Gateway."),
  );
  expect(gateway.calls("terminal.open")).toHaveLength(1);
  reopened.remove();
});

describe("OpenClawTerminalPanel accessibility", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createGhosttyTerminalMock.mockResolvedValue(createTerminalController());
  });

  it("opens the base-mounted focused terminal in an isolated tab", async () => {
    localStorage.setItem(
      "openclaw.terminal.panel.v1",
      JSON.stringify({ open: true, dock: "right", height: 320, width: 520 }),
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const panel = createTestTerminalPanel(tagName);
    panel.client = createPickerClient();
    panel.available = true;
    document.body.append(panel);
    panel.basePath = "/openclaw";
    expect(panel.hostedActions).toBeUndefined();
    await waitForFast(() =>
      expect(panel.querySelector('[aria-label="Open terminal in new window"]')).not.toBeNull(),
    );
    expect(panel.querySelector(".tp-header")).not.toBeNull();

    button(panel, "Open terminal in new window").click();

    expect(open).toHaveBeenCalledWith(
      "http://localhost:3000/openclaw/focus/terminal",
      "_blank",
      "noopener,noreferrer",
    );

    panel.fullscreen = true;
    await panel.updateComplete;
    expect(panel.querySelector('[aria-label="Open terminal in new window"]')).toBeNull();
    open.mockRestore();
  });

  it("keeps tab and session-picker references inside each split terminal", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const panel = createPanel(createPickerClient(true), { embedded: true });
      await waitForFast(() =>
        expect(panel.querySelector('.tabstrip-tab[aria-selected="true"]')).not.toBeNull(),
      );
      const viewport = panel.querySelector(".tp-viewport")!;
      const selectedTab = panel.querySelector('.tabstrip-tab[aria-selected="true"]')!;
      expect(document.getElementById(selectedTab.getAttribute("aria-controls")!)).toBe(viewport);
      expect(document.getElementById(viewport.getAttribute("aria-labelledby")!)).toBe(selectedTab);

      expect(panel.querySelector(".tp-session-menu")?.getAttribute("role")).toBe("region");
      expect(button(panel, "Dock to bottom").disabled).toBe(false);
      await waitForFast(() => expect(panel.querySelector(".tp-session.is-current")).not.toBeNull());
      panelButton(panel, ".tp-session.is-current")!.click();
      await panel.updateComplete;
      expect(panel.querySelector(".tp-session-menu")).toBeNull();
      const trigger = button(panel, "Terminal sessions");
      trigger.click();
      await waitForFast(() => expect(panel.querySelector(".tp-session-menu")).not.toBeNull());
      const menu = panel.querySelector(".tp-session-menu")!;
      expect(document.getElementById(menu.id)).toBe(menu);
      expect(viewport.getAttribute("aria-hidden")).toBe("true");
      ids.push(viewport.id, selectedTab.id, menu.id);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(["none", "before mount", "keydown", "pointerdown"] as const)(
    "focuses the sole chat shell only after reveal and without newer input (%s)",
    async (interaction) => {
      const current = { ...terminalOpenResult("current-1"), attached: true, createdAtMs: 1 };
      const listing = createDeferred();
      const { client, calls } = eventGateway(async (method) => {
        if (method === "terminal.list") {
          await listing.promise;
          return { sessions: [current] };
        }
        return method === "terminal.open" ? current : { ok: true };
      });
      const controller = createTerminalController();
      createGhosttyTerminalMock.mockResolvedValue(controller);
      const openingInput =
        interaction === "before mount" ? observeTerminalRestoreInput(document) : undefined;
      if (openingInput) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "x" }));
      }
      const panel = createPanel(client, {
        embedded: true,
        sessionKey: "agent:main:review",
        openingInput,
      });
      const viewport = () => panel.findTerminalPanelViewport()!;
      const focusWhileHidden: (string | null)[] = [];
      controller.terminal.focus.mockImplementation(() => {
        focusWhileHidden.push(viewport().getAttribute("aria-hidden"));
      });
      await waitForFast(() => expect(calls("terminal.list")).toHaveLength(1));
      expect(viewport().getAttribute("aria-hidden")).toBe("true");
      if (interaction !== "none" && !openingInput) {
        document.dispatchEvent(new Event(interaction));
      }
      listing.resolve();
      await waitForFast(() => expect(viewport().getAttribute("aria-hidden")).toBe("false"));
      expect(focusWhileHidden).toEqual(interaction === "none" ? ["false"] : []);
    },
  );

  it.each(["current", "empty", "multiple", "different", "detached", "exited"] as const)(
    "uses the initial chat shell only when confirmed by the list (%s)",
    async (inventory) => {
      const current = { ...terminalOpenResult("current-1"), attached: true, createdAtMs: 1 };
      const other = { ...current, sessionId: "other-2" };
      const rows = {
        current: [current],
        empty: [],
        multiple: [current, other],
        different: [other],
        detached: [{ ...current, attached: false }],
        exited: [current],
      };
      const listing = createDeferred();
      const { client, calls, emit } = eventGateway(async (method) => {
        if (method === "terminal.list") {
          await listing.promise;
          return { sessions: rows[inventory] };
        }
        return method === "terminal.open" ? current : { ok: true };
      });
      const panel = createPanel(client, { embedded: true, sessionKey: "agent:main:review" });
      const viewport = () => panel.querySelector(".tp-viewport");
      await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
      expect(viewport()?.getAttribute("aria-hidden")).toBe("true");
      if (inventory === "exited") {
        emit("terminal.exit", {
          sessionId: current.sessionId,
          reason: "process_exit",
          exitCode: 17,
        });
      }
      listing.resolve();
      if (inventory === "current") {
        await waitForFast(() => expect(viewport()?.getAttribute("aria-hidden")).toBe("false"));
        button(panel, "Terminal sessions").click();
        await waitForFast(() =>
          expect(panel.querySelector(".tp-session.is-current")).not.toBeNull(),
        );
        panelButton(panel, ".tp-session-refresh")!.click();
      }
      await waitForFast(() => {
        expect(panel.querySelectorAll(".tp-session")).toHaveLength(rows[inventory].length);
        expect(Boolean(panel.querySelector(".tp-session-empty"))).toBe(inventory === "empty");
      });
      expect(viewport()?.getAttribute("aria-hidden")).toBe("true");
      expect(calls("terminal.open")).toHaveLength(1);
      expect(calls("terminal.attach")).toEqual([]);
      expect(calls("terminal.input")).toEqual([]);
    },
  );

  it("keeps picker pointer and focus actions inside until focus leaves", async () => {
    const detached = { ...terminalOpenResult("detached-1"), agentId: "detached-agent" };
    let listed = false;
    const client = createPickerClient(() => listed, detached, false, "current-1");
    const request = vi.spyOn(client, "request");
    const panel = createPanel(client);
    await waitForFast(() => expect(panel.querySelector(".tp-actions")).not.toBeNull());

    const trigger = button(panel, "Terminal sessions");
    trigger.click();
    await waitForFast(() => expect(panel.querySelector(".tp-session-menu")).not.toBeNull());
    await waitForFast(() => expect(panel.querySelector(".tp-session-empty")).not.toBeNull());
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, composed: true }));
    trigger.focus();
    await Promise.resolve();
    await panel.updateComplete;
    expect(panel.querySelector(".tp-session-menu")).not.toBeNull();
    listed = true;
    trigger.click();
    await panel.updateComplete;
    expect(panel.querySelector(".tp-session-menu")).toBeNull();

    trigger.click();
    await waitForFast(() =>
      expect(document.activeElement).toBe(panel.querySelector(".tp-session-refresh")),
    );
    trigger.focus();
    await Promise.resolve();
    expect(panel.querySelector(".tp-session-menu")).not.toBeNull();

    const refresh = panelButton(panel, ".tp-session-refresh")!;
    refresh.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, composed: true }));
    expect(panel.querySelector(".tp-session-menu")).not.toBeNull();
    request.mockClear();
    refresh.click();
    await waitForFast(() => expect(request).toHaveBeenCalledWith("terminal.list"));
    await waitForFast(() =>
      expect(panel.querySelector(".tp-session")?.textContent).toContain("detached-agent"),
    );
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await Promise.resolve();
    await panel.updateComplete;
    expect(panel.querySelector(".tp-session-menu")).toBeNull();
    trigger.click();
    await waitForFast(() => expect(panel.querySelector(".tp-session")).not.toBeNull());
    const attach = panelButton(panel, ".tp-session")!;
    attach.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, composed: true }));
    expect(panel.querySelector(".tp-session-menu")).not.toBeNull();
    attach.click();
    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith("terminal.attach", { sessionId: "detached-1" }),
    );
  });

  it("discovers dock sessions and retires an open picker when only its current session remains", async () => {
    let onlyCurrent = true;
    const client = createPickerClient(() => onlyCurrent);
    const request = vi.spyOn(client, "request");
    const panel = createPanel(client);
    const trigger = () => panelButton(panel, '[aria-label="Terminal sessions"]');
    await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
    await waitForFast(() => expect(trigger()).toBeNull());
    expect(request.mock.calls.some(([method]) => method === "terminal.list")).toBe(true);

    onlyCurrent = false;
    window.dispatchEvent(new Event("focus"));
    await waitForFast(() => expect(trigger()).not.toBeNull());
    const removedTrigger = trigger()!;
    const restoreFocus = vi.spyOn(removedTrigger, "focus");
    removedTrigger.click();
    await waitForFast(() => expect(panel.querySelector(".tp-session-menu")).not.toBeNull());
    onlyCurrent = true;
    panelButton(panel, ".tp-session-refresh")!.click();
    await waitForFast(() => expect(trigger()).toBeNull());
    expect(panel.querySelector(".tp-session-menu")).toBeNull();
    expect(restoreFocus).not.toHaveBeenCalled();

    onlyCurrent = false;
    window.dispatchEvent(new Event("focus"));
    await waitForFast(() => expect(trigger()).not.toBeNull());
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
    const listReads = request.mock.calls.filter(([method]) => method === "terminal.list").length;
    panel.themeMode = "light";
    await panel.updateComplete;
    expect(request.mock.calls.filter(([method]) => method === "terminal.list")).toHaveLength(
      listReads,
    );
  });
});

function terminalUploadFile(name: string, content: string): File {
  const file = new File([content], name);
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => new TextEncoder().encode(content).buffer,
  });
  return file;
}

async function mountReadyPanel(client: TerminalGatewayClient) {
  const panel = createPanel(client);
  await waitForFast(() => expect(panelButton(panel, ".tp-upload")?.disabled).toBe(false));
  return panel;
}

function uploadClient(upload: (params: unknown, signal?: AbortSignal) => unknown) {
  return createTerminalGatewayClient(
    async <T>(method: string, params?: unknown, options?: { signal?: AbortSignal }) =>
      (method === "terminal.open"
        ? terminalOpenResult("session-1")
        : method === "terminal.upload"
          ? await upload(params, options?.signal)
          : { ok: true }) as T,
  );
}

function dropFiles(panel: OpenClawTerminalPanel, files: File[]) {
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", {
    value: { types: ["Files"], files, dropEffect: "none" },
  });
  panel.querySelector(".tp-viewport")?.dispatchEvent(drop);
}

it("enforces mobile upload policy during pending reads and leaves text drops alone", async () => {
  let enabled = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ uploadsEnabled: enabled }))),
  );
  const config = createApplicationConfigCapability({ resourceBasePath: "" });
  await config.refresh();
  const uploadRequest = vi.fn();
  const terminal = createTerminalController();
  createGhosttyTerminalMock.mockResolvedValue(terminal);
  const host = createApplicationContextProvider({ ...createInitializationContext(), config });
  const panel = Object.assign(createTestTerminalPanel(tagName), {
    embedded: true,
    mobile: true,
    available: true,
    client: uploadClient(uploadRequest),
  });
  host.append(panel);
  document.body.append(host);
  await waitForFast(() => expect(panel.hostedTabs[0]?.className).toBe("is-live"));
  const staleInput = panel.querySelector<HTMLInputElement>(".tp-file-input")!;
  const pending = createDeferred<ArrayBuffer>();
  const pendingFile = new File(["pending"], "pending.txt");
  Object.defineProperty(pendingFile, "arrayBuffer", { value: () => pending.promise });
  dropFiles(panel, [pendingFile]);
  await waitForFast(() => expect(panel.querySelector(".tp-upload-card")).not.toBeNull());
  config.current.uploadsEnabled = false;
  pending.resolve(new ArrayBuffer(1));
  await waitForFast(() => expect(panel.querySelector(".tp-upload-card")).toBeNull());
  expect(uploadRequest).not.toHaveBeenCalled();
  expect(terminal.terminal.paste).not.toHaveBeenCalled();
  enabled = false;
  await config.refresh();
  await panel.updateComplete;
  expect(panel.querySelector(".tp-file-input")).toBeNull();
  expect(panel.querySelector(".tp-upload")).toBeNull();
  const read = vi.fn();
  const file = new File(["test"], "test.txt");
  Object.defineProperty(file, "arrayBuffer", { value: read });
  Object.defineProperty(staleInput, "files", { value: [file] });
  staleInput.dispatchEvent(new Event("change"));
  const viewport = panel.querySelector(".tp-viewport")!;
  for (const type of ["dragenter", "dragover", "drop"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const transfer = { types: ["Files"], files: [file], dropEffect: "copy" };
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    viewport.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    if (type !== "drop") {
      expect(transfer.dropEffect).toBe("none");
    }
  }
  expect(read).not.toHaveBeenCalled();
  expect(panel.querySelector(".tp-upload-progress")).toBeNull();
  const textDrop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(textDrop, "dataTransfer", {
    value: { types: ["text/plain"], files: [] },
  });
  viewport.dispatchEvent(textDrop);
  expect(textDrop.defaultPrevented).toBe(false);
  enabled = true;
  await config.refresh();
  await panel.updateComplete;
  expect(panel.querySelector(".tp-file-input")).not.toBeNull();
  expect(panel.querySelector(".tp-upload")).not.toBeNull();
});
it.each(["retry", "expired-retry", "expired-insert", "expired-completion"] as const)(
  "preserves completed upload paths during %s recovery",
  async (recovery) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const controller = createTerminalController();
    createGhosttyTerminalMock.mockResolvedValue(controller);
    const uploads: string[] = [];
    const failedUpload = createDeferred<{ path: string; size: number }>();
    let notesAttempts = 0;
    const client = uploadClient((params) => {
      const name = (params as { name: string }).name;
      uploads.push(name);
      if (name === "scan final.pdf") {
        return { path: "/tmp/openclaw upload/scan final.pdf", size: 3 };
      }
      return ++notesAttempts === 1
        ? failedUpload.promise
        : { path: "/tmp/openclaw upload/notes.txt", size: 4 };
    });
    const panel = await mountReadyPanel(client);
    dropFiles(panel, [
      terminalUploadFile("scan final.pdf", "pdf"),
      terminalUploadFile("notes.txt", "note"),
    ]);

    await waitForFast(() => {
      const progress = panel.querySelector(".tp-upload-progress");
      expect(progress?.getAttribute("aria-valuenow")).toBe("1");
      expect(progress?.getAttribute("aria-valuemax")).toBe("2");
      expect(panel.querySelector(".tp-upload-card")?.textContent).toContain("notes.txt");
    });
    expect(controller.terminal.paste).not.toHaveBeenCalled();

    const expectExpiredBatch = async () => {
      await waitForFast(() => {
        expect(panel.querySelector(".tp-upload-card--failed")?.textContent).toMatch(/expired/);
        expect(panel.querySelector(".tp-upload-retry")).toBeNull();
        expect(panel.querySelector(".tp-upload-insert")).toBeNull();
      });
      expect(controller.terminal.paste).not.toHaveBeenCalled();
      expect(uploads).toHaveLength(2);
    };
    if (recovery === "expired-completion") {
      now += TERMINAL_UPLOAD_RETENTION_MS;
      failedUpload.resolve({ path: "/tmp/openclaw upload/notes.txt", size: 4 });
      await expectExpiredBatch();
      return;
    }

    failedUpload.reject(
      Object.assign(new Error("terminal upload staging is full"), {
        gatewayCode: "UNAVAILABLE",
        retryable: false,
      }),
    );
    await waitForFast(() => {
      const failed = panel.querySelector(".tp-upload-card--failed");
      expect(failed?.textContent).toContain("terminal upload staging is full");
      expect(panelButton(panel, ".tp-upload-retry")).not.toBeNull();
      if (recovery === "expired-insert") {
        expect(panelButton(panel, ".tp-upload-insert")).not.toBeNull();
      }
    });

    if (recovery === "expired-retry" || recovery === "expired-insert") {
      now += TERMINAL_UPLOAD_RETENTION_MS;
      panelButton(
        panel,
        recovery === "expired-retry" ? ".tp-upload-retry" : ".tp-upload-insert",
      )?.click();
      await expectExpiredBatch();
      return;
    }
    panelButton(panel, ".tp-upload-retry")?.click();

    await waitForFast(() => {
      expect(controller.terminal.paste).toHaveBeenCalledWith(
        "'/tmp/openclaw upload/scan final.pdf' '/tmp/openclaw upload/notes.txt'",
      );
      expect(panel.querySelector(".tp-upload-card")).toBeNull();
    });
    expect(uploads).toEqual(["scan final.pdf", "notes.txt", "notes.txt"]);
  },
);

it.each(["cancel button", "tab close"] as const)(
  "cancels an active upload through %s without pasting late results",
  async (trigger) => {
    const controller = createTerminalController();
    createGhosttyTerminalMock.mockResolvedValue(controller);
    const pendingUpload = createDeferred<{ path: string; size: number }>();
    let uploadSignal: AbortSignal | undefined;
    const client = uploadClient((_params, signal) => {
      uploadSignal = signal;
      return pendingUpload.promise;
    });
    const panel = await mountReadyPanel(client);
    dropFiles(panel, [terminalUploadFile("archive.zip", "zip")]);
    await waitForFast(() => {
      expect(panel.querySelector(".tp-upload-card")?.textContent).toContain("Uploading 1 of 1");
    });

    panelButton(
      panel,
      trigger === "cancel button" ? ".tp-upload-cancel" : ".tabstrip-tab__close",
    )?.click();
    await waitForFast(() => {
      expect(uploadSignal?.aborted).toBe(true);
      expect(panel.querySelector(".tp-upload-card")).toBeNull();
    });
    if (trigger === "cancel button") {
      expect(panelButton(panel, ".tp-upload")?.disabled).toBe(false);
      pendingUpload.resolve({ path: "/tmp/openclaw upload/archive.zip", size: 3 });
    } else {
      pendingUpload.reject(new Error("terminal closed"));
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.terminal.paste).not.toHaveBeenCalled();
    expect(panel.querySelector(".tp-upload-card")).toBeNull();
  },
);
