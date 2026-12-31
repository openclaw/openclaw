/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../api/gateway.ts";
import { AssistantDock } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import { ApplicationProvider } from "../lib/reactive/context.ts";
import type { ChatWorkContext } from "../pages/chat/chat-work-context.ts";
import { createContext, createGateway, createSessions } from "../test-helpers/app-sidebar.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { HomeSession } from "./home-session-solid.tsx";

const focusComposerInput = vi.fn(() => true);
const stageSelectionComment = vi.fn(() => true);
let mockComposerDisabled = false;

// mock-isolation: Home owns attachment controls; its child chat renderer is opaque.
vi.mock("../pages/chat/chat-pane.tsx", () => {
  customElements.define(
    "openclaw-chat-pane",
    class extends HTMLElement {
      get composerElement() {
        return { disabled: mockComposerDisabled } as HTMLTextAreaElement;
      }
      stageSelectionComment = stageSelectionComment;
      focusComposerInput() {
        return focusComposerInput();
      }
    },
  );
  return {};
});

afterEach(() => {
  focusComposerInput.mockClear();
  stageSelectionComment.mockClear();
  mockComposerDisabled = false;
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

it("captures external text, clears it on context changes, and retains the conversation", async () => {
  const context = createContext(
    createGateway(createTestGatewayClient(async () => ({}))),
    createSessions("main", []),
  );
  const provider = createApplicationContextProvider(context);
  document.body.append(provider);
  const [work, setWork] = createSignal<ChatWorkContext>({ page: "chat", file: "first.ts" });
  const source = document.createElement("p");
  source.textContent = "Selected source text";
  document.body.append(source);
  const view = mountSolid(
    () => (
      <ApplicationProvider value={context}>
        <HomeSession sessionKey="agent:main:main" agentId="main" workContext={work()} />
      </ApplicationProvider>
    ),
    { baseElement: provider },
  );
  await waitForSolid(() =>
    expect(view.container.querySelector("openclaw-chat-pane")).not.toBeNull(),
  );
  const pane = view.container.querySelector("openclaw-chat-pane");
  const range = document.createRange();
  range.selectNodeContents(source);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  expect(selection.toString()).toBe("Selected source text");
  document.dispatchEvent(new Event("selectionchange"));
  const attach = view.getByRole("button", { name: "Attach selected text" });
  await waitForSolid(() => expect(attach.hasAttribute("disabled")).toBe(false));
  attach.click();
  await waitForSolid(() =>
    expect(view.container.querySelector("pre")?.textContent).toContain("Selected source text"),
  );

  setWork({ page: "chat", file: "first.ts", title: "Updated title" });
  await waitForSolid(() => {
    expect(view.container.querySelector("pre")?.textContent).toContain("Updated title");
    expect(view.container.querySelector("pre")?.textContent).toContain("Selected source text");
  });
  setWork({ page: "chat", file: "second.ts" });
  await waitForSolid(() =>
    expect(view.container.querySelector("pre")?.textContent).not.toContain("Selected source text"),
  );
  setWork({ page: "chat", file: "first.ts" });
  await waitForSolid(() => {
    expect(view.container.querySelector("pre")?.textContent).toContain("first.ts");
    expect(view.container.querySelector("pre")?.textContent).not.toContain("Selected source text");
  });
  expect(view.container.querySelector("openclaw-chat-pane")).toBe(pane);
});

it("registers as the Home dock selection target only while active as Home and writable", async () => {
  const dock = new AssistantDock();
  let homeOpen = true;
  dock.attach({
    openSession: () => {},
    closeSession: () => {},
    openHomePage: () => {},
    get openSessionKey() {
      return null;
    },
    get homeOpen() {
      return homeOpen;
    },
  });
  const context = {
    ...createContext(
      createGateway(createTestGatewayClient(async () => ({}))),
      createSessions("main", []),
    ),
    assistantDock: dock,
  };
  const [homeDock, setHomeDock] = createSignal(true);
  const [active, setActive] = createSignal(true);
  const [sessionKey, setSessionKey] = createSignal("agent:main:main");
  const view = mountSolid(() => (
    <ApplicationProvider value={context}>
      <HomeSession
        active={active()}
        sessionKey={sessionKey()}
        agentId="main"
        homeDock={homeDock()}
        workContext={{ page: "chat", title: "Active task" }}
      />
    </ApplicationProvider>
  ));
  await waitForSolid(() => expect(dock.resolveHomeSelection()).toBeTypeOf("function"));
  const homeHost = view.container.querySelector("openclaw-home-session")!;
  const outsideNode = document.createElement("p");
  expect(dock.resolveHomeSelection(outsideNode)).toBeTypeOf("function");
  expect(dock.resolveHomeSelection(homeHost)).toBeUndefined();

  expect(homeHost.querySelector(".assistant-panel-context")).toBeNull();
  expect(homeHost.querySelector("openclaw-chat-pane")?.workContext).toEqual({
    page: "chat",
    title: "Active task",
  });
  chatInputOwnerForContext(context).claim("page");
  const annotation = {
    text: "Quoted from work chat",
    comment: "Check this.",
    sessionKey: "agent:main:work",
    start: 0,
    end: 21,
  };
  expect(dock.resolveHomeSelection()?.(annotation)).toBe(true);
  expect(stageSelectionComment).toHaveBeenCalledWith(annotation);
  expect(view.container.querySelector("pre")).toBeNull();
  expect(chatInputOwnerForContext(context).current).toBe("dock");
  expect(focusComposerInput).toHaveBeenCalledOnce();

  mockComposerDisabled = true;
  expect(dock.resolveHomeSelection()).toBeUndefined();
  expect(dock.resolveHomeSelection()?.(annotation)).toBeUndefined();
  expect(stageSelectionComment).toHaveBeenCalledOnce();
  mockComposerDisabled = false;
  expect(dock.resolveHomeSelection()).toBeTypeOf("function");

  const selectHome = dock.resolveHomeSelection()!;
  const retainedPane = homeHost.querySelector("openclaw-chat-pane");
  chatInputOwnerForContext(context).claim("page");
  setActive(false);
  await waitForSolid(() => {
    expect(dock.resolveHomeSelection()).toBeUndefined();
    expect(homeHost.querySelector("openclaw-chat-pane")).toBe(retainedPane);
    expect(retainedPane).toMatchObject({
      active: false,
      presented: false,
      visuallyPresented: false,
    });
  });
  expect(selectHome(annotation)).toBe(false);
  expect(stageSelectionComment).toHaveBeenCalledOnce();
  expect(chatInputOwnerForContext(context).current).toBe("page");
  setActive(true);
  await waitForSolid(() => expect(dock.resolveHomeSelection()).toBeTypeOf("function"));

  setHomeDock(false);
  await waitForSolid(() => {
    expect(dock.resolveHomeSelection()).toBeUndefined();
    expect(view.container.querySelector("openclaw-chat-pane")?.workContext).toEqual({
      page: "chat",
      title: "Active task",
    });
  });
  view.getByRole("button", { name: "Remove work context" }).click();
  setSessionKey("agent:main:card");
  await waitForSolid(() => {
    const pane = view.container.querySelector("openclaw-chat-pane");
    expect(pane?.sessionKey).toBe("agent:main:card");
    expect(pane?.workContext).toBeUndefined();
  });
  setHomeDock(true);
  await waitForSolid(() => {
    expect(dock.resolveHomeSelection()).toBeTypeOf("function");
    expect(view.container.querySelector("openclaw-chat-pane")?.workContext).toEqual({
      page: "chat",
      title: "Active task",
    });
  });
  expect(homeHost.querySelector(".assistant-panel-context")).toBeNull();

  homeOpen = false;
  expect(dock.resolveHomeSelection()).toBeUndefined();
  view.unmount();
});

it.each([
  ["none", false],
  ["none", true],
  ["view", false],
  ["view", true],
] as const)(
  "confirms %s dock Home before loading chat (visible: %s)",
  async (sessionCap, visible) => {
    const request = vi.fn(async () => {
      if (!visible) {
        throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "No session found" });
      }
      return { ok: true, key: "agent:main:main", agentId: "main" };
    });
    const context = createContext(
      createGateway(createTestGatewayClient(request)),
      createSessions("main", []),
    );
    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main" }],
    };
    const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
    hello.auth!.sessionCap = sessionCap;
    context.gateway.snapshot.hello = hello;
    const navigate = vi.spyOn(context, "navigate");
    const view = mountSolid(() => (
      <ApplicationProvider value={context}>
        <HomeSession sessionKey="agent:main:main" agentId="main" />
      </ApplicationProvider>
    ));
    if (visible) {
      await waitForSolid(() =>
        expect(view.container.querySelector("openclaw-chat-pane")).not.toBeNull(),
      );
    } else {
      await waitForSolid(() =>
        expect(view.container.textContent).toContain(
          "OpenClaw couldn’t open Home. Choose New session or open another session from Sessions.",
        ),
      );
      expect(view.container.querySelector("openclaw-chat-pane")).toBeNull();
      view.getByRole("button", { name: "New session" }).click();
      expect(navigate).toHaveBeenCalledWith("new-session", { search: "?agent=main" });
    }
    expect(request).toHaveBeenCalledExactlyOnceWith("sessions.resolve", {
      key: "agent:main:main",
      agentId: "main",
      allowMissing: true,
    });
  },
);
