// @vitest-environment jsdom

import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import type { SessionSystemPromptReport } from "../../../../../src/config/sessions/session-system-prompt-report.js";
import {
  buildContextBudgetCategories,
  buildDeferredContextGroups,
} from "../../../../../src/shared/context-budget-categories.js";
import { createDeferredCore } from "../../../../../src/shared/deferred.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { sessionContextReportsForGateway } from "../../../lib/session-context-report.ts";
import * as toast from "../../../lib/toast.ts";
import { createApplicationGateway } from "../../../test-helpers/application-context-fixtures.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ChatContextBreakdown } from "./chat-context-breakdown.tsx";
import { ChatContextPanel } from "./chat-context-panel.tsx";

const workspaceFile = (path: string, chars = 16000) => ({
  name: "AGENTS.md",
  path,
  missing: false,
  rawChars: chars,
  injectedChars: chars,
  truncated: false,
});
const report: SessionSystemPromptReport = {
  source: "run",
  generatedAt: 1,
  systemPrompt: { chars: 40000, projectContextChars: 16000, nonProjectContextChars: 24000 },
  injectedWorkspaceFiles: [workspaceFile("/private/workspace/AGENTS.md")],
  skills: { promptChars: 8000, entries: [{ name: "review", blockChars: 8000 }] },
  tools: {
    listChars: 0,
    schemaChars: 12000,
    entries: [{ name: "exec", summaryChars: 400, schemaChars: 12000 }],
  },
};
const usage = (key: string, sessionId = key, contextWeight = report) => ({
  sessions: [{ key: `agent:main:${key}`, sessionId, contextWeight }],
});
type ContextGateway = ReturnType<typeof createApplicationGateway>["gateway"];
function usageGateway(request: ReturnType<typeof createGatewayRequestMock>) {
  const { gateway, publish } = createApplicationGateway();
  const client = createTestGatewayClient(request);
  publish({
    ...gateway.snapshot,
    phase: "connected",
    client,
    hello: gatewayHelloForMethods(["sessions.usage"]),
  });
  return { gateway, publish, client };
}

function mountPage(
  gateway: ContextGateway,
  key = "first",
  options: {
    empty?: boolean;
    compact?: boolean;
    messages?: readonly unknown[];
    identity?: Pick<
      GatewaySessionRow,
      "model" | "modelProvider" | "activeModel" | "activeModelProvider"
    >;
  } = {},
) {
  return mountSolid(() => (
    <ChatContextPanel
      presented
      details={{
        currentAgentId: "main",
        get messages() {
          return options.messages;
        },
        pullRequestsGateway: gateway,
        selectedSession: {
          key: `agent:main:${key}`,
          kind: "direct",
          sessionId: key,
          ...options.identity,
          ...(options.empty
            ? {}
            : { totalTokens: 50000, totalTokensFresh: true, contextTokens: 100000 }),
        },
        runActive: false,
        ...(options.compact ? { onCompact: vi.fn() } : {}),
      }}
    />
  ));
}
const refresh = (gateway: ContextGateway) =>
  sessionContextReportsForGateway(gateway).refresh({
    sessionKey: "agent:main:first",
    agentId: "main",
    sessionId: "first",
    used: 50000,
  });
const categoryButton = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-context-category="${id}"]`)!;
function expectTokens(value: SessionSystemPromptReport, expected: Array<number | null>) {
  const categories = buildContextBudgetCategories(value, 50000);
  expect(categories.map(({ id, tokens }) => [id, tokens])).toEqual(
    ["messages", "files", "tools", "skills", "system"].map((id, i) => [id, expected[i]]),
  );
  expect(categories[1]?.groups?.[0]?.kind).toBe("other");
}

it("subtracts embedded prompt sections once, and leaves unmeasured and inconsistent sizes unknown", () => {
  expectTokens(report, [36900, 4000, 3100, 2000, 4000]);
  expect(buildContextBudgetCategories(report, 1000)[0]?.tokens).toBeNull();
  const native = structuredClone(report);
  Object.assign(native.injectedWorkspaceFiles[0]!, {
    path: "/private/AGENTS.md",
    injectionStatus: "native_unverified",
    injectedChars: null,
    truncated: null,
  });
  expectTokens(native, [null, null, 3100, 2000, null]);
});

it("keeps total usage when session replacement rejects a report from another incarnation", async () => {
  const first = createDeferredCore<ReturnType<typeof usage>>();
  const revalidate = createDeferredCore<ReturnType<typeof usage>>();
  const request = createGatewayRequestMock()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(usage("second", "retired"))
    .mockReturnValueOnce(revalidate.promise);
  const { gateway } = usageGateway(request);
  const [session, setSession] = createSignal<GatewaySessionRow>({
    key: "agent:main:first",
    kind: "direct",
    sessionId: "first",
  });
  const view = mountSolid(() => (
    <ChatContextBreakdown
      gateway={gateway}
      session={session()}
      used={session().totalTokens ?? 72400}
      limit={1000000}
      approximate={session().totalTokensFresh === false}
      popover
      loadingFallback={<div data-loading-skeleton="true" />}
    />
  ));
  await expect.poll(() => request.mock.calls.length).toBe(1);
  setSession({ key: "agent:main:second", kind: "direct", sessionId: "current" });
  flush();
  await expect.poll(() => view.container.querySelector('[role="meter"]')).not.toBeNull();
  first.resolve(usage("first"));
  await first.promise;
  flush();
  expect(view.container.textContent).not.toContain("AGENTS.md");
  const total = view.getByRole("meter", { name: "Context" });
  expect(total.getAttribute("aria-valuenow")).toBe("72400");
  expect(total.getAttribute("aria-valuemax")).toBe("1000000");
  expect(total.getAttribute("aria-valuetext")).toBe("72.4k of 1M tokens");
  expect(view.container.querySelectorAll("[data-context-category]")).toHaveLength(0);
  setSession((current) => ({ ...current, totalTokens: 80000, totalTokensFresh: false }));
  flush();
  await expect.poll(() => request.mock.calls.length).toBe(3);
  expect(total.isConnected).toBe(true);
  expect(view.container.querySelector("[data-loading-skeleton]")).toBeNull();
  expect(total.getAttribute("aria-valuetext")).toBe("~80k of 1M tokens");
  revalidate.resolve(usage("second", "retired"));
  await revalidate.promise;
});

it("shows context from the provider that answered after a model fallback", async () => {
  const request = createGatewayRequestMock().mockResolvedValue(
    usage("first", "first", { ...report, provider: "backup", model: "small" }),
  );
  const { gateway } = usageGateway(request);
  const view = mountSolid(() => (
    <ChatContextBreakdown
      gateway={gateway}
      session={{
        key: "agent:main:first",
        kind: "direct",
        sessionId: "first",
        modelProvider: "primary",
        model: "large",
        activeModelProvider: "backup",
        activeModel: "small",
      }}
      used={50000}
      limit={100000}
      popover
    />
  ));
  await expect
    .poll(() => view.container.querySelectorAll("[data-context-category]").length)
    .toBeGreaterThan(0);
});

it.each([
  {
    model: "accounts/fireworks/routers/example-router",
    modelProvider: "fireworks",
    activeModel: "example-router",
    activeModelProvider: "fireworks",
  },
  {
    model: "example-model",
    modelProvider: "anthropic",
    activeModel: "example-model",
    activeModelProvider: "claude-cli",
  },
  {
    model: "configured-model",
    modelProvider: "example-provider",
    activeModel: "active-model",
    reportModel: "active-model",
  },
])("loads a $modelProvider report while the run uses a runtime identity", async (fixture) => {
  const { reportModel, ...identity } = fixture;
  const request = createGatewayRequestMock().mockResolvedValue(
    usage("first", "first", {
      ...report,
      provider: identity.modelProvider,
      model: reportModel ?? identity.model,
    }),
  );
  const { gateway } = usageGateway(request);
  const view = mountPage(gateway, "first", { identity });
  try {
    await expect.poll(() => categoryButton(view.container, "files")?.disabled).toBe(false);
    categoryButton(view.container, "files").click();
    flush();
    expect(view.container.textContent).toContain("AGENTS.md");
  } finally {
    view.unmount();
  }
});

it("keeps one pending read while the token count moves and shows its breakdown", async () => {
  const pending = createDeferredCore<ReturnType<typeof usage>>();
  const request = createGatewayRequestMock()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(usage("first"));
  const { gateway } = usageGateway(request);
  const [used, setUsed] = createSignal(50000);
  const view = mountSolid(() => (
    <ChatContextBreakdown
      gateway={gateway}
      session={{ key: "agent:main:first", kind: "direct", sessionId: "first" }}
      used={used()}
      limit={1000000}
      popover
    />
  ));
  await expect.poll(() => request.mock.calls.length).toBe(1);
  const signal = (request.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined)?.signal;
  for (const next of [60000, 70000]) {
    setUsed(next);
    flush();
  }
  expect(signal?.aborted).not.toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  pending.resolve(usage("first"));
  await expect
    .poll(() => {
      flush();
      return view.container.querySelectorAll("[data-context-category]").length;
    })
    .toBeGreaterThan(0);
});

it("rereads on reopen when the token count moved and returned while the ring was closed", async () => {
  const request = createGatewayRequestMock().mockResolvedValue(usage("first"));
  const { gateway } = usageGateway(request);
  const [used, setUsed] = createSignal(50000);
  const [presented, setPresented] = createSignal(true);
  mountSolid(() => (
    <ChatContextBreakdown
      gateway={gateway}
      session={{ key: "agent:main:first", kind: "direct", sessionId: "first" }}
      used={used()}
      limit={1000000}
      presented={presented()}
      popover
    />
  ));
  await expect.poll(() => request.mock.calls.length).toBe(1);
  setPresented(false);
  flush();
  for (const next of [58000, 50000]) {
    setUsed(next);
    flush();
  }
  expect(request).toHaveBeenCalledTimes(1);
  setPresented(true);
  flush();
  await expect.poll(() => request.mock.calls.length).toBe(2);
});

it("offers retry after a rejected read and keeps loading until recovery settles", async () => {
  const first = createDeferredCore<ReturnType<typeof usage>>();
  const retry = createDeferredCore<ReturnType<typeof usage>>();
  const request = createGatewayRequestMock(() =>
    request.mock.calls.length === 1 ? first.promise : retry.promise,
  );
  const { gateway } = usageGateway(request);
  const view = mountPage(gateway, "current");
  await expect.poll(() => request.mock.calls.length).toBe(1);
  first.reject(new Error("Context read failed"));
  await expect
    .poll(() => view.container.textContent)
    .toContain("Couldn’t load the context breakdown. Try again.");
  view.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => request.mock.calls.length).toBe(2);
  expect(view.container.querySelector(".chat-context-page--loading")).not.toBeNull();
  expect(view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(true);
  retry.resolve(usage("current"));
  await expect.poll(() => view.container.querySelector(".chat-context-page--loading")).toBeNull();
  expect(view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(false);
  categoryButton(view.container, "files").click();
  flush();
  expect(view.container.textContent).toContain("AGENTS.md");
});

it("groups duplicate filenames by producer origin and keeps deferred schemas outside usage", () => {
  const grouped = structuredClone(report);
  grouped.injectedWorkspaceFiles[0]!.origin = {
    kind: "agent-workspace",
    rootPath: "/private/workspace",
  };
  grouped.injectedWorkspaceFiles.push({
    ...workspaceFile("/project/AGENTS.md", 4000),
    origin: { kind: "execution-project", rootPath: "/project" },
  });
  grouped.tools.entries = [
    { name: "exec", summaryChars: 400, schemaChars: 8000, source: "openclaw" },
    { name: "read", summaryChars: 400, schemaChars: 4000, source: "mcp", serverName: "Docs" },
  ];
  grouped.tools.deferred = {
    schemaChars: 40000,
    entries: [
      { name: "search", source: "mcp", serverName: "Docs", schemaChars: 40000 },
      { name: "remote", source: "client", schemaChars: null },
    ],
  };
  const categories = buildContextBudgetCategories(grouped, 50000);
  const groups = (id: string) => categories.find((category) => category.id === id)?.groups;
  expect(
    groups("files")?.map((group) => [group.kind, group.tokens, group.entries[0]?.key]),
  ).toEqual([
    ["agent-workspace", 4000, "/private/workspace/AGENTS.md"],
    ["execution-project", 1000, "/project/AGENTS.md"],
  ]);
  expect(groups("tools")?.map((group) => [group.kind, group.name, group.tokens])).toEqual([
    ["openclaw", undefined, 2100],
    ["mcp", "Docs", 1100],
  ]);
  expect(categories.reduce((sum, category) => sum + (category.tokens ?? 0), 0)).toBe(50000);
  expect(buildDeferredContextGroups(grouped).map((group) => [group.kind, group.tokens])).toEqual([
    ["mcp", 10000],
    ["client", null],
  ]);
});

it("reports only the current manual refresh failure after reconnect", async () => {
  const stale = createDeferredCore<ReturnType<typeof usage>>();
  const denied = new GatewayProtocolRequestError({ code: "FORBIDDEN", message: "Access changed" });
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(usage("first"))
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValue(denied);
  const { gateway, publish, client } = usageGateway(request);
  const notify = vi.spyOn(toast, "showToast").mockReturnValue(true);
  const view = mountPage(gateway);
  try {
    await expect.poll(() => view.container.querySelector(".chat-context__bar")).not.toBeNull();
    view.container.querySelector<HTMLButtonElement>(".chat-context__refresh")!.click();
    const pendingRefresh = refresh(gateway);
    publish({ ...gateway.snapshot, phase: "reconnecting" });
    publish({ ...gateway.snapshot, phase: "connected", client });
    await expect.poll(() => view.container.textContent).toContain("Couldn");
    stale.resolve(usage("first"));
    await pendingRefresh;
    flush();
    expect(notify).not.toHaveBeenCalled();
    const retry = view.container.querySelector<HTMLButtonElement>(
      "openclaw-panel-empty-state button",
    )!;
    expect(retry.textContent).toBe("Retry");
    retry.click();
    await expect.poll(() => notify.mock.calls.length).toBe(1);
  } finally {
    view.unmount();
    notify.mockRestore();
  }
});

function mountContextPage(
  value: SessionSystemPromptReport = report,
  options: {
    empty?: boolean;
    offline?: boolean;
    missing?: boolean;
    failure?: boolean;
    restricted?: boolean;
  } = {},
) {
  const request = createGatewayRequestMock().mockResolvedValue({
    sessions: options.missing ? [] : usage("first", "first", value).sessions,
  });
  if (options.failure) {
    request.mockRejectedValue(new GatewayProtocolRequestError({ code: "FORBIDDEN" }));
  }
  const { gateway, publish } = createApplicationGateway();
  if (!options.offline) {
    publish({
      ...gateway.snapshot,
      phase: "connected",
      client: createTestGatewayClient(request),
      hello: gatewayHelloForMethods(
        ["sessions.usage"],
        options.restricted ? ["operator.sessions.read"] : undefined,
      ),
    });
  }
  const view = mountPage(gateway, "first", { empty: options.empty, compact: true });
  flush();
  const requested = !options.empty && !options.offline && !options.restricted;
  expect(request).toHaveBeenCalledTimes(requested ? 1 : 0);
  const ready = requested ? refresh(gateway) : Promise.resolve();
  return { ...view, request, gateway, ready };
}

it("opens one category, returns focus on Escape, and clears linked highlight when focus moves to Refresh", async () => {
  const view = mountContextPage();
  try {
    await view.ready;
    flush();
    expect(view.container.querySelector(".chat-context__bar")).not.toBeNull();
    const files = categoryButton(view.container, "files");
    const tools = categoryButton(view.container, "tools");
    vi.useFakeTimers();
    files.focus();
    await vi.advanceTimersByTimeAsync(59);
    flush();
    expect(files.classList.contains("chat-context__highlighted")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    flush();
    expect(files.classList.contains("chat-context__highlighted")).toBe(true);
    files.click();
    flush();
    expect(files.getAttribute("aria-expanded")).toBe("true");
    tools.focus();
    tools.click();
    flush();
    expect(tools.classList.contains("chat-context__highlighted")).toBe(true);
    expect(files.getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelectorAll("[data-context-section]")).toHaveLength(1);
    tools.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(tools.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(tools);
    view.container.querySelector<HTMLButtonElement>(".chat-context__refresh")!.focus();
    await vi.advanceTimersByTimeAsync(139);
    flush();
    expect(tools.classList.contains("chat-context__highlighted")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    flush();
    expect(tools.classList.contains("chat-context__highlighted")).toBe(false);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it.each([20, 21])(
  "shows an unsearched short list or eight of a long list (%i entries) and preserves search through refresh",
  async (count) => {
    const value = {
      ...report,
      skills: {
        promptChars: 8000,
        entries: Array.from({ length: count }, (_, index) => ({
          name: index === 20 ? "skill-21-Jose\u0301" : `skill-${index + 1}`,
          blockChars: 100,
        })),
      },
    };
    const view = mountContextPage(value);
    try {
      await view.ready;
      flush();
      expect(view.container.querySelector(".chat-context__bar")).not.toBeNull();
      const skills = categoryButton(view.container, "skills");
      skills.click();
      flush();
      const section = () => view.container.querySelector('[data-context-section="skills"]')!;
      expect(section().querySelectorAll(".chat-context__entry")).toHaveLength(
        count > 20 ? 8 : count,
      );
      expect(section().querySelector("input")).toBeNull();
      if (count === 20) {
        expect(section().querySelector(".chat-context__show-all")).toBeNull();
        return;
      }
      section().querySelector<HTMLButtonElement>(".chat-context__show-all")!.click();
      flush();
      const input = section().querySelector<HTMLInputElement>("input")!;
      expect(document.activeElement).toBe(input);
      expect(section().querySelectorAll(".chat-context__entry")).toHaveLength(count);
      input.value = "Skill-21-Jos\u00e9";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      expect(section().querySelectorAll(".chat-context__entry")).toHaveLength(1);
      expect(view.request).toHaveBeenCalledTimes(1);
      const update = createDeferredCore<ReturnType<typeof usage>>();
      view.request.mockReturnValueOnce(update.promise);
      view.container.querySelector<HTMLButtonElement>(".chat-context__refresh")!.click();
      flush();
      expect(view.request).toHaveBeenCalledTimes(2);
      const refreshed = refresh(view.gateway);
      expect(skills.getAttribute("aria-expanded")).toBe("true");
      expect(section().querySelector("input")).toBe(input);
      expect(section().textContent).toContain("skill-21-Jose\u0301");
      expect(view.container.querySelector(".chat-context-page--loading")).toBeNull();
      update.resolve(
        usage("first", "first", {
          ...value,
          generatedAt: 2,
          skills: {
            ...value.skills,
            entries: [...value.skills.entries, { name: "skill-21-Jos\u00e9-new", blockChars: 200 }],
          },
        }),
      );
      await refreshed;
      flush();
      expect(section().querySelectorAll(".chat-context__entry")).toHaveLength(2);
      expect(section().querySelector("input")).toBe(input);
      expect(input.value).toBe("Skill-21-Jos\u00e9");
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      flush();
      expect(view.container.querySelector("[data-context-section]")).toBeNull();
      expect(document.activeElement).toBe(skills);
    } finally {
      view.unmount();
    }
  },
);

it.each([
  { options: { empty: true }, message: "Send a message to capture context usage.", retry: false },
  { options: { offline: true }, message: "Reconnect to load the context breakdown.", retry: false },
  { options: { missing: true }, message: "No matching context report", retry: false },
  {
    options: { failure: true },
    message: "Couldn’t load the context breakdown. Try again.",
    retry: true,
  },
  {
    options: { restricted: true },
    message:
      "This connection doesn’t have read access to the context breakdown. Ask the person who manages your access to grant it.",
    retry: false,
  },
])("shows only the standard empty state for $message", async ({ options, message, retry }) => {
  const view = mountContextPage(report, options);
  try {
    await view.ready;
    flush();
    expect(view.container.textContent).toContain(message);
    expect(view.container.querySelector("openclaw-panel-empty-state")).not.toBeNull();
    const button = view.container.querySelector<HTMLButtonElement>(
      "openclaw-panel-empty-state button",
    );
    expect(button?.textContent === "Retry").toBe(retry);
  } finally {
    view.unmount();
  }
});

it("keeps the meter without showing estimates from an older route", async () => {
  const request = createGatewayRequestMock().mockResolvedValue(
    usage("first", "first", { ...report, provider: "older-provider", model: "older-model" }),
  );
  const { gateway } = usageGateway(request);
  const view = mountPage(gateway, "first", {
    identity: { model: "current-model", modelProvider: "current-provider" },
  });
  try {
    await expect.poll(() => view.container.textContent).toContain("No matching context report");
    const meter = view.getByRole("meter", { name: "Context" });
    expect(meter.getAttribute("aria-valuenow")).toBe("50000");
    expect(meter.getAttribute("aria-valuemax")).toBe("100000");
    expect(view.container.querySelector("[data-context-category]")).toBeNull();
    expect(view.container.textContent).not.toContain("Send a message to capture one");
    request.mockReturnValueOnce(new Promise(() => {}));
    view.container.querySelector<HTMLButtonElement>(".chat-context__refresh")!.click();
    await expect.poll(() => request.mock.calls.length).toBe(2);
    expect(view.container.querySelector(".chat-context-page--loading")).toBeNull();
    expect(view.container.querySelector("[data-context-category]")).toBeNull();
  } finally {
    view.unmount();
  }
});

it("shows report estimates without inventing a meter when context-window usage is unavailable", async () => {
  const request = createGatewayRequestMock().mockResolvedValue(usage("first"));
  const { gateway } = usageGateway(request);
  const view = mountPage(gateway, "first", {
    empty: true,
    messages: [{ role: "user", content: "Already ran" }],
  });
  try {
    await expect.poll(() => categoryButton(view.container, "files")?.disabled).toBe(false);
    expect(view.queryByRole("meter")).toBeNull();
    expect(view.container.textContent).toContain("Context-window usage is unavailable");
    categoryButton(view.container, "files").click();
    flush();
    expect(view.container.textContent).toContain("AGENTS.md");
  } finally {
    view.unmount();
  }
});

const promptUsage = (promptTokens: number) => ({
  contextUsage: { state: "available", promptTokens, totalTokens: promptTokens + 10 },
});

it.each([20, 100, 400])(
  "keeps %i measured tool steps grouped when the next prompt arrives",
  async (size) => {
    const call = (id: number, tokens: number, tool = false) => ({
      role: "assistant",
      content: tool
        ? [
            {
              type: "toolCall",
              id: `step-${id}`,
              name: "read",
              arguments: { path: `step-${id}.txt` },
            },
          ]
        : [],
      usage: promptUsage(tokens),
    });
    const prompt = { role: "user", content: "Check the file." };
    const [messages, setMessages] = createSignal<unknown[]>(
      Array.from({ length: size }, (_, i) => [
        { ...prompt },
        call(i, 10000 + (i * (i + 1)) / 2, true),
        call(i, 10000 + (i * (i + 1)) / 2 + i + 1),
      ]).flat(),
    );
    const request = createGatewayRequestMock().mockResolvedValue(usage("first"));
    const { gateway } = usageGateway(request);
    const view = mountPage(gateway, "first", {
      get messages() {
        return messages();
      },
    });
    try {
      await refresh(gateway);
      flush();
      const button = categoryButton(view.container, "messages");
      button.click();
      flush();
      const section = () => view.container.querySelector('[data-context-section="messages"]')!;
      const rows = () => Array.from(section().querySelectorAll(".chat-context__entry"));
      expect(section().textContent).toContain("Since your last message");
      expect(section().textContent).toContain("Earlier in this chat");
      expect(rows()).toHaveLength(size > 20 ? 8 : size);
      expect(rows()[0]?.textContent).toContain(`step-${size - 1}.txt`);
      expect(rows()[1]?.textContent).toContain(`step-${size - 2}.txt`);
      const earlierRow = rows()[1];
      const lookup = vi.spyOn(Array.prototype, "indexOf");
      try {
        setMessages((held) => [...held, prompt]);
        flush();
        const stepLookups = lookup.mock.calls.filter(([step]) => Array.isArray(step?.cards));
        expect(stepLookups).toHaveLength(0);
      } finally {
        lookup.mockRestore();
      }
      expect(rows()[1]).toBe(earlierRow);
      expect(section().textContent).not.toContain("Since your last message");
      expect(section().textContent).toContain("Earlier in this chat");
      expect(rows()).toHaveLength(size > 20 ? 8 : size);
      expect(rows()[0]?.textContent).toContain(`step-${size - 1}.txt`);
      expect(rows()[0]?.textContent).toContain(String(size));
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  },
);

it("retains measured rows when older steps with reused call IDs are prepended", async () => {
  const user = { role: "user", content: "Check again." };
  const system = { role: "system", content: "Continue." };
  const result = { role: "toolResult", toolCallId: "reused", content: "ok" };
  const step = (path: string, delta: number, identity?: { id: string } | { seq: number }) => [
    {
      role: "assistant",
      __openclaw: identity,
      content: [{ type: "toolCall", id: "reused", name: "read", arguments: { path } }],
      usage: promptUsage(100),
    },
    result,
    system,
    { role: "assistant", content: [], usage: promptUsage(100 + delta) },
  ];
  const a = step("A.txt", 7);
  const b = step("B.txt", 7, { id: "message-b" });
  const c = step("C.txt", 9, { seq: 37 });
  const [messages, setMessages] = createSignal([user, ...a, ...b, user, ...c]);
  const request = createGatewayRequestMock().mockResolvedValue(usage("first"));
  const { gateway } = usageGateway(request);
  const view = mountPage(gateway, "first", {
    get messages() {
      return messages();
    },
  });
  const groups = () =>
    Array.from(
      view.container.querySelectorAll('[data-context-section="messages"] .chat-context__source'),
    );
  const rows = (group: Element) => Array.from(group.querySelectorAll(".chat-context__entry"));
  const contents = () =>
    groups().map((group) =>
      Array.from(
        group.querySelectorAll(".chat-context__source-heading, .chat-context__entry"),
        (row) => row.textContent,
      ),
    );
  try {
    await refresh(gateway);
    flush();
    const button = categoryButton(view.container, "messages");
    button.click();
    flush();
    expect(contents()).toEqual([
      ["Since your last message", "Read C.txt9"],
      ["Earlier in this chat", "Read A.txt7", "Read B.txt7"],
    ]);
    const [aRow, bRow] = rows(groups()[1]!);
    setMessages((held) => [...held, result, system, user]);
    flush();
    expect(contents()).toEqual([
      ["Earlier in this chat", "Read C.txt9", "Read A.txt7", "Read B.txt7"],
    ]);
    const [cRow, heldA, heldB] = rows(groups()[0]!);
    expect(heldA).toBe(aRow);
    expect(heldB).toBe(bRow);

    setMessages([
      user,
      ...step("Older.txt", 2),
      user,
      ...a,
      ...structuredClone(b),
      user,
      ...structuredClone(c),
      result,
      system,
      user,
    ]);
    flush();
    const earlier = [
      "Earlier in this chat",
      "Read C.txt9",
      "Read A.txt7",
      "Read B.txt7",
      "Read Older.txt2",
    ];
    expect(contents()).toEqual([earlier]);
    const after = rows(groups()[0]!);
    expect([cRow, aRow, bRow].map((row, i) => row === after[i])).toEqual([true, true, true]);
    setMessages((held) => [...held, ...step("New.txt", 5)]);
    flush();
    expect(contents()).toEqual([["Since your last message", "Read New.txt5"], earlier]);
    const previousRows = rows(groups()[1]!);
    expect(after.every((row, i) => row === previousRows[i])).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it.each([
  { source: "archived", action: "append" },
  { source: "archived", action: "prepend" },
  { source: "unpositioned sequenced", action: "append" },
  { source: "held ID-only", action: "prepend" },
])(
  "retains $source Context rows with repeated message and tool IDs on $action",
  async ({ source, action }) => {
    const meta = (rawSeq: number) => ({
      ...(source !== "held ID-only" && { seq: rawSeq }),
      ...(source === "archived" && { transcriptPosition: { source: "archive-snapshot", rawSeq } }),
    });
    const user = { role: "user", content: "Check.", __openclaw: meta(1) };
    const step = (path: string, seq: number, growth: number) => [
      {
        role: "assistant",
        id: "shared-surface-id",
        __openclaw: meta(seq),
        content: [{ type: "toolCall", id: "reused", name: "read", arguments: { path } }],
        usage: promptUsage(100),
      },
      {
        role: "assistant",
        __openclaw: meta(seq + 1),
        content: [{ type: "text", text: "done" }],
        usage: promptUsage(100 + growth),
      },
    ];
    const pair = [...step("A.txt", 4, 7), ...step("B.txt", 6, 7)];
    const [messages, setMessages] = createSignal([user, ...pair]);
    const request = createGatewayRequestMock().mockResolvedValue(usage("first"));
    const { gateway } = usageGateway(request);
    const view = mountPage(gateway, "first", {
      get messages() {
        return messages();
      },
    });
    const rows = () =>
      Array.from(
        view.container.querySelectorAll('[data-context-section="messages"] .chat-context__entry'),
      );
    try {
      await refresh(gateway);
      flush();
      const button = categoryButton(view.container, "messages");
      button.focus();
      button.click();
      flush();
      const original = rows();
      expect(original.map((row) => row.textContent)).toEqual(["Read A.txt7", "Read B.txt7"]);

      const repeated = source === "held ID-only" ? pair : structuredClone(pair);
      const expanded =
        action === "append"
          ? [...repeated, ...step("New.txt", 8, 9)]
          : [...step("Older.txt", 2, 7), ...repeated];
      setMessages([user, ...expanded]);
      flush();
      const first = action === "append" ? "Read New.txt9" : "Read Older.txt7";
      const after = rows();
      expect(after.map((row) => row.textContent)).toEqual([first, "Read A.txt7", "Read B.txt7"]);
      expect(original.map((row, i) => row === after[i + 1])).toEqual([true, true]);

      if (source === "archived") {
        const hydrated = structuredClone(expanded);
        for (const message of hydrated) {
          Object.assign(message["__openclaw"], { id: "shared-entry-id" });
        }
        setMessages([user, ...hydrated]);
        flush();
        expect(rows()).toHaveLength(after.length);
        expect(rows().every((row, i) => row === after[i])).toBe(true);
      }
      setMessages((held) => [...held, { ...user, __openclaw: meta(10) }]);
      flush();
      expect(
        view.container.querySelector(
          '[data-context-section="messages"] .chat-context__source-heading',
        )?.textContent,
      ).toBe("Earlier in this chat");
      expect(rows().map((row) => row.textContent)).toEqual([first, "Read A.txt7", "Read B.txt7"]);
      expect(document.activeElement).toBe(button);
      expect(request.mock.calls.map(([method]) => method)).toEqual(["sessions.usage"]);
    } finally {
      view.unmount();
    }
  },
);
