import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import type { NewSessionRouteData } from "./location.ts";
import { createNewChatShownSignal } from "./new-chat-shown.ts";

const NEW_CHAT_SHOWN = "sessions.newChat.shown";
const disposals: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposals.splice(0)) {
    dispose();
  }
  vi.restoreAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

function hello(methods = [NEW_CHAT_SHOWN]): GatewayHelloOk {
  return {
    type: "hello-ok",
    protocol: 1,
    auth: { role: "operator", scopes: ["operator.read"] },
    features: { methods },
  } as GatewayHelloOk;
}

function setup() {
  const request = vi.fn<GatewayBrowserClient["request"]>().mockResolvedValue({});
  const page = {
    snapshot: {
      phase: "connected",
      client: { request } as unknown as GatewayBrowserClient,
      hello: hello(),
    },
    data: undefined as NewSessionRouteData | undefined,
    agentId: "main",
    model: "",
    agentRuntime: undefined as string | undefined,
    remotePlacement: false,
    hostedEnvironment: undefined as unknown,
    ready: true,
  };
  const signal = createNewChatShownSignal(() => ({
    context: { gateway: { snapshot: page.snapshot } } as unknown as ApplicationContext,
    data: page.data,
    place: {
      agentId: page.agentId,
      remotePlacement: page.remotePlacement,
      hostedEnvironment: page.hostedEnvironment,
      modelControl: { modelForSubmission: () => page.model, agentRuntime: page.agentRuntime },
    } as unknown as DraftPlaceState,
    ready: page.ready,
  }));
  disposals.push(() => signal.dispose());
  const sent = () => request.mock.calls.map(([method, params]) => [method, params]);
  return { request, page, signal, sent };
}

type Page = ReturnType<typeof setup>["page"];
type Signal = ReturnType<typeof setup>["signal"];

const SHOWN = [NEW_CHAT_SHOWN, { agentId: "main" }];
const WITHDRAWN = [NEW_CHAT_SHOWN, { agentId: "main", shown: false }];

function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
  document.dispatchEvent(new Event("visibilitychange"));
}

const HIDES: Array<[string, (page: Page, signal: Signal) => void]> = [
  [
    "the page hides",
    (page, signal) => {
      page.ready = false;
      signal.synchronize();
    },
  ],
  ["the page unmounts", (_page, signal) => signal.dispose()],
  ["the tab is hidden", () => setVisibility("hidden")],
];

it("reports the page when it shows and when its model or agent changes", () => {
  const { page, signal, sent } = setup();
  signal.synchronize();
  signal.synchronize();
  page.model = "local/qwen";
  signal.synchronize();
  page.agentId = "work";
  signal.synchronize();
  page.model = "";
  signal.synchronize();

  expect(sent()).toEqual([
    [NEW_CHAT_SHOWN, { agentId: "main" }],
    [NEW_CHAT_SHOWN, { agentId: "main", model: "local/qwen" }],
    [NEW_CHAT_SHOWN, { agentId: "work", model: "local/qwen" }],
    [NEW_CHAT_SHOWN, { agentId: "work" }],
  ]);
});

it("reports the harness picked with the model, as a chat started now would run it", () => {
  const { page, signal, sent } = setup();
  page.model = "local/qwen";
  page.agentRuntime = "codex";
  signal.synchronize();
  signal.synchronize();
  page.agentRuntime = "openclaw";
  signal.synchronize();
  page.agentRuntime = " ";
  signal.synchronize();
  // Without a picked model, the chat runs on the agent's own choice, as sessions.create takes it.
  page.model = "";
  page.agentRuntime = "codex";
  signal.synchronize();

  expect(sent()).toEqual([
    [NEW_CHAT_SHOWN, { agentId: "main", model: "local/qwen", agentRuntime: "codex" }],
    [NEW_CHAT_SHOWN, { agentId: "main", model: "local/qwen", agentRuntime: "openclaw" }],
    [NEW_CHAT_SHOWN, { agentId: "main", model: "local/qwen" }],
    [NEW_CHAT_SHOWN, { agentId: "main" }],
  ]);
});

it("reports the page again when it becomes visible and on each window focus", () => {
  const { page, signal, sent } = setup();
  signal.synchronize();
  setVisibility("hidden");
  window.dispatchEvent(new Event("focus"));
  signal.synchronize();
  expect(sent()).toEqual([SHOWN, WITHDRAWN]);

  setVisibility("visible");
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  expect(sent()).toEqual([SHOWN, WITHDRAWN, SHOWN, SHOWN, SHOWN]);

  signal.dispose();
  window.dispatchEvent(new Event("focus"));
  setVisibility("visible");
  page.model = "local/qwen";
  signal.synchronize();
  expect(sent()).toEqual([SHOWN, WITHDRAWN, SHOWN, SHOWN, SHOWN, WITHDRAWN]);
});

it("reports the page once it is ready after it became visible again", () => {
  const { page, signal, sent } = setup();
  signal.synchronize();
  setVisibility("hidden");
  page.ready = false;
  setVisibility("visible");
  page.ready = true;

  signal.synchronize();

  expect(sent()).toEqual([SHOWN, WITHDRAWN, SHOWN]);
});

it.each(HIDES)(
  "withdraws the page once from the connection it reported to when %s",
  (_name, hide) => {
    const { page, signal, sent } = setup();
    page.model = "local/qwen";
    signal.synchronize();

    hide(page, signal);
    hide(page, signal);

    expect(sent()).toEqual([[NEW_CHAT_SHOWN, { agentId: "main", model: "local/qwen" }], WITHDRAWN]);
  },
);

it.each(HIDES)("withdraws nothing from an earlier connection when %s", (_name, hide) => {
  const { page, signal, sent } = setup();
  signal.synchronize();
  const next = vi.fn<GatewayBrowserClient["request"]>().mockResolvedValue({});
  page.snapshot.client = { request: next } as unknown as GatewayBrowserClient;

  hide(page, signal);

  expect(sent()).toEqual([SHOWN]);
  expect(next).not.toHaveBeenCalled();
});

it("reports the page to a Gateway whose hello does not list the request and logs a failed report", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const { page, signal, request, sent } = setup();
  page.snapshot.hello = hello([]);
  const failure = new Error("unknown method: sessions.newChat.shown");
  request.mockRejectedValueOnce(failure);

  signal.synchronize();
  await settle();

  expect(sent()).toEqual([SHOWN]);
  expect(logged.mock.calls).toEqual([["[sessions] sessions.newChat.shown failed:", failure]]);

  const dropped = createDeferred<never>();
  request.mockReturnValueOnce(dropped.promise);
  window.dispatchEvent(new Event("focus"));
  page.snapshot.phase = "reconnecting";
  dropped.reject(new Error("connection closed"));
  await settle();

  expect(sent()).toEqual([SHOWN, SHOWN]);
  expect(logged).toHaveBeenCalledOnce();
});

it.each(HIDES)(
  "withdraws the page when %s although the hello does not list the request, and logs a failed withdrawal",
  async (_name, hide) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { page, signal, request, sent } = setup();
    page.snapshot.hello = hello([]);
    signal.synchronize();
    const failure = new Error("unknown method: sessions.newChat.shown");
    request.mockRejectedValueOnce(failure);

    hide(page, signal);
    await settle();

    expect(sent()).toEqual([SHOWN, WITHDRAWN]);
    expect(logged.mock.calls).toEqual([["[sessions] sessions.newChat.shown failed:", failure]]);
  },
);

it("reports the page again to a new connection", () => {
  const { page, signal, request } = setup();
  signal.synchronize();
  const next = vi.fn<GatewayBrowserClient["request"]>().mockResolvedValue({});
  page.snapshot.client = { request: next } as unknown as GatewayBrowserClient;

  signal.synchronize();

  expect(request).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledWith(NEW_CHAT_SHOWN, { agentId: "main" }, expect.anything());
});

it.each<[string, (page: Page) => void]>([
  ["the page is not ready", (page) => void (page.ready = false)],
  [
    "it starts a terminal CLI",
    (page) => void (page.data = { catalogId: "codex" } as NewSessionRouteData),
  ],
  ["the chat would run on another computer", (page) => void (page.remotePlacement = true)],
  [
    "the chat would run in a hosted environment",
    (page) => void (page.hostedEnvironment = { id: "env" }),
  ],
  ["no agent is chosen", (page) => void (page.agentId = "")],
  ["the Gateway is not connected", (page) => void (page.snapshot.phase = "reconnecting")],
])("reports nothing while %s", (_name, edit) => {
  const { page, signal, request } = setup();
  edit(page);

  signal.synchronize();
  window.dispatchEvent(new Event("focus"));
  setVisibility("hidden");
  signal.dispose();

  expect(request).not.toHaveBeenCalled();
});
