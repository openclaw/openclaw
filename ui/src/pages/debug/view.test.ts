import { getQueriesForElement } from "@solidjs/testing-library";
import { createComponent, flush } from "solid-js";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { EventLogEntry } from "../../api/event-log.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import type { CommandLaneDiagnostics } from "../../lib/gateway-diagnostics.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { DebugPage } from "./debug-page.tsx";
import {
  createDebugApplicationContext,
  diagnosticResponse,
  normalizedText,
  useDebugTestEnvironment,
} from "./debug.test-support.ts";

useDebugTestEnvironment();
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function gatewaySource(context: ApplicationContext) {
  const source = createApplicationGateway(context.gateway.snapshot);
  Object.assign(source.gateway, { eventLog: [], subscribeEventLog: () => () => undefined });
  return source;
}
function hold<T>(fallback: T) {
  const pending = deferred<T>();
  onTestFinished(() => pending.resolve(fallback));
  return pending;
}
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

function mountPage(
  responses: Record<string, () => unknown> = {},
  phase: ApplicationGatewaySnapshot["phase"] = "connected",
  events: readonly EventLogEntry[] = [],
  scopes?: readonly string[],
) {
  let marker = "initial";
  const request = vi.fn(
    async (method: string, _params?: unknown, _options?: { signal?: AbortSignal }) =>
      responses[method] ? responses[method]() : diagnosticResponse(method, marker),
  );
  const initial = createDebugApplicationContext(request, phase, scopes);
  const source = gatewaySource(initial);
  Object.assign(source.gateway, { eventLog: events });
  const selection = createAgentSelectionCapability(
    source.gateway,
    { state: { agentsList: null }, subscribe: () => () => undefined },
    { load: () => "main", save: () => undefined },
  );
  const context = { ...initial, gateway: source.gateway, settingsAgentSelection: selection };
  const provider = createSolidApplicationContextProvider(context);
  const mounted = mountSolid(() => createComponent(DebugPage, {}), { wrapper: provider.wrapper });
  onTestFinished(() => selection.dispose());
  const page = mounted.container;
  const query = (selector: string) => page.querySelector<HTMLElement>(selector);
  const refreshButton = () => page.querySelector<HTMLButtonElement>(".settings-section button")!;
  const snapshot = (title: string) => {
    const block = query(`pre[aria-label="${title}"]`);
    assert(block);
    return JSON.parse(block.textContent ?? "null");
  };
  const ready = () => waitForSolid(() => expect(refreshButton().disabled).toBe(false));
  flush();
  return {
    ...mounted,
    page,
    query,
    source,
    context,
    request,
    responses,
    selection,
    snapshot,
    ready,
    setContext: provider.setContext,
    refreshButton,
    alert: () => query('.settings-section:first-child [role="alert"]'),
    mark: (value: string) => {
      marker = value;
    },
    snapshots(expected: string, live = expected) {
      expect(["Status", "Health", "Models", "Last heartbeat"].map(snapshot)).toEqual([
        { version: expected },
        { marker: expected, ok: true },
        [{ id: expected }],
        { source: live },
      ]);
      expect(normalizedText(query(".command-lane-row"))).toContain(live);
    },
    params(value: string) {
      const input = page.querySelector("textarea")!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      return input;
    },
    call(method = "manual.latest") {
      const select = page.querySelector<HTMLSelectElement>('select[aria-label="Method"]')!;
      select.value = method;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      flush();
      page.querySelector<HTMLButtonElement>("button.primary")!.click();
      flush();
    },
    async refresh() {
      refreshButton().click();
      await ready();
    },
  };
}

it("names the page with a level-one heading", async () => {
  const h = mountPage();
  await h.ready();
  expect(getQueriesForElement(h.page).getByRole("heading", { level: 1 }).textContent).toBe("Debug");
});

it("shows the read-access denial without diagnostics calls", async () => {
  vi.useFakeTimers();
  const h = mountPage({}, "connected", [], ["operator.sessions.read"]);
  await tick(3_000);
  await tick();
  expect(h.alert()?.textContent).toContain(
    "This connection doesn’t have read access to Gateway diagnostics. Ask the person who manages your access to grant it.",
  );
  expect(h.request).not.toHaveBeenCalled();
});

it("tolerates out-of-range event timestamps", async () => {
  const h = mountPage({}, "connected", [
    { ts: 8_640_000_000_000_001, event: "gateway", payload: { message: "newest" } },
  ]);
  await h.ready();
  await waitForSolid(() => expect(h.query(".settings-section:last-child pre span")).not.toBeNull());
  expect(h.page.textContent).toContain("gateway");
  expect(h.page.textContent).not.toContain("Invalid Date");
});

it("keeps Manual RPC available while snapshots load", async () => {
  const status = hold<unknown>({});
  const h = mountPage({ status: () => status.promise });
  expect(h.page.querySelector('select[aria-label="Method"]')).not.toBeNull();
  status.resolve({});
  await h.ready();
  expect(h.page.querySelector('select[aria-label="Method"]')).not.toBeNull();
});

it.each(["global", "per-session"] as const)(
  "renders %s lane capacity and saturation",
  async (scope) => {
    const perSession = scope === "per-session";
    let lane: CommandLaneDiagnostics["lanes"][number] = {
      lane: perSession ? "subagent" : "main",
      activeCount: perSession ? 16 : 2,
      queuedCount: perSession ? 0 : 3,
      maxConcurrent: perSession ? 8 : 2,
      draining: false,
      generation: 0,
      ...(perSession
        ? { concurrencyScope: "session", saturatedLaneCount: 0 }
        : {
            group: "interactive",
            groupActive: 2,
            groupBudget: 4,
            blockedBy: "lane",
          }),
    };
    const dynamic = perSession
      ? null
      : { laneCount: 23, activeCount: 9, queuedCount: 4, queuedLaneCount: 3 };
    const h = mountPage({ "diagnostics.lanes": () => ({ lanes: [lane], dynamic }) });
    await h.ready();
    const row = h.query(".command-lane-row");
    expect([
      row?.classList.contains("command-lane-row--saturated"),
      row?.classList.contains("command-lane-row--queued"),
    ]).toEqual([!perSession, !perSession]);
    expect(normalizedText(row)).toContain(
      perSession ? "subagent 16 · 8/session 0" : "main 2/2 3 interactive · 2/4 lane",
    );
    if (dynamic) {
      expect(normalizedText(h.query(".command-lane-row--dynamic"))).toContain(
        "Session lanes · 23 9 4 —",
      );
    } else {
      lane = { ...lane, saturatedLaneCount: 1 };
      await h.refresh();
      expect(h.query(".command-lane-row")?.classList).toContain("command-lane-row--saturated");
    }
  },
);

it.each(["reconnect", "source", "agent", "agent with failed models"] as const)(
  "retires a pending live poll and refreshes snapshots after a %s change",
  async (change) => {
    vi.useFakeTimers();
    const pending = hold<void>(undefined);
    const pendingModels = hold<unknown>({ models: [] });
    const h = mountPage();
    await tick();
    h.snapshots("initial");
    for (const method of ["last-heartbeat", "diagnostics.lanes"]) {
      h.responses[method] = async () => {
        await pending.promise;
        return diagnosticResponse(method, "stale");
      };
    }
    await tick(3_000);
    const heldCalls = h.request.mock.calls.slice(-2);
    const heldCount = h.request.mock.calls.length;
    await tick(6_000);
    expect(h.request).toHaveBeenCalledTimes(heldCount);
    delete h.responses["last-heartbeat"];
    delete h.responses["diagnostics.lanes"];
    h.mark("current");
    const failed = change === "agent with failed models";
    if (failed) {
      h.responses["models.list"] = () => pendingModels.promise;
    }
    if (change === "reconnect") {
      h.source.publish({ ...h.source.gateway.snapshot, phase: "reconnecting" });
      h.source.publish({ ...h.source.gateway.snapshot, phase: "connected" });
    } else if (change === "source") {
      h.setContext({ ...h.context, gateway: gatewaySource(h.context).gateway });
    } else {
      h.selection.set("worker");
    }
    flush();
    if (failed) {
      expect(h.snapshot("Models")).toEqual([]);
      pendingModels.reject(new Error("worker models unavailable"));
    }
    const expectCurrent = () => {
      if (!failed) {
        h.snapshots("current");
        return;
      }
      expect(h.snapshot("Models")).toEqual([]);
      expect(h.page.textContent).toContain("worker models unavailable");
      expect(h.page.textContent).not.toContain("stale");
    };
    await tick();
    expectCurrent();
    for (const call of heldCalls) {
      expect(call[2]?.signal?.aborted).toBe(true);
    }
    pending.resolve();
    await tick();
    expectCurrent();
    const count = h.request.mock.calls.length;
    h.unmount();
    await tick(6_000);
    expect(h.request).toHaveBeenCalledTimes(count);
  },
);

it("discards pending diagnostics when a replacement provider reuses its client", async () => {
  const pending = hold<unknown>({});
  const h = mountPage(
    Object.fromEntries(
      ["status", "health", "models.list", "last-heartbeat", "diagnostics.lanes"].map(
        (method): [string, () => unknown] => [method, () => pending.promise],
      ),
    ),
  );
  expect(h.request).toHaveBeenCalledTimes(5);
  h.setContext({
    ...h.context,
    gateway: { ...h.source.gateway, snapshot: { ...h.source.gateway.snapshot, phase: "stopped" } },
  });
  flush();
  pending.resolve({ models: [{ id: "stale" }], stale: true });
  await pending.promise;
  flush();
  expect(h.request).toHaveBeenCalledTimes(5);
  expect(["Status", "Health", "Models", "Last heartbeat"].map(h.snapshot)).toEqual([
    {},
    {},
    [],
    {},
  ]);
  expect(h.query(".command-lane-row")).toBeNull();
  expect(h.page.textContent).not.toContain("stale");
});

it("keeps a held live poll quiet and recovers without replacing snapshots or drafts", async () => {
  vi.useFakeTimers();
  const pending = hold<void>(undefined);
  const h = mountPage();
  await tick();
  const params = h.params('{"draft":true}');
  params.focus();
  const status = h.query('pre[aria-label="Status"]');
  for (const method of ["last-heartbeat", "diagnostics.lanes"]) {
    h.responses[method] = async () => {
      await pending.promise;
      throw new Error("live diagnostics unavailable");
    };
  }
  await tick(3_000);
  expect(h.refreshButton().disabled).toBe(false);
  expect(normalizedText(h.refreshButton())).toBe("Refresh");
  h.snapshots("initial");
  pending.resolve();
  await tick();
  expect(h.alert()?.textContent).toContain("live diagnostics unavailable");
  h.snapshots("initial");
  delete h.responses["last-heartbeat"];
  delete h.responses["diagnostics.lanes"];
  h.mark("recovered");
  await tick(3_000);
  expect(h.alert()).toBeNull();
  h.snapshots("initial", "recovered");
  expect(h.query('pre[aria-label="Status"]')).toBe(status);
  expect(h.query("textarea")).toBe(params);
  expect(params.value).toBe('{"draft":true}');
  expect(document.activeElement).toBe(params);
});

it.each(["reconnecting", "offline"] as const)("disables refresh while %s", async (phase) => {
  const h = mountPage({}, phase);
  expect(h.refreshButton().disabled).toBe(true);
  const text = normalizedText(h.query(".settings-section"));
  if (phase === "offline") {
    expect(text).toContain("Disconnected");
    expect(text).toContain("Reconnect to refresh diagnostics.");
  } else {
    expect(text).not.toContain("Disconnected");
  }
});

it("admits only one manual RPC before the disabled button renders", async () => {
  const pending = hold({ result: "manual response" });
  const h = mountPage({ "manual.latest": () => pending.promise });
  await h.ready();
  const select = h.page.querySelector<HTMLSelectElement>('select[aria-label="Method"]')!;
  select.value = "manual.latest";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  const button = h.page.querySelector<HTMLButtonElement>("button.primary")!;
  button.click();
  button.click();
  expect(h.request.mock.calls.filter(([method]) => method === "manual.latest")).toHaveLength(1);
  flush();
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(normalizedText(button)).toBe("Call");
  pending.resolve({ result: "manual response" });
  await waitForSolid(() =>
    expect(h.snapshot("manual.latest: OK")).toEqual({ result: "manual response" }),
  );
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-busy")).toBe("false");
});

it.each(["response", "error"])("ignores a pre-reconnect manual RPC %s", async (outcome) => {
  const older = hold<unknown>({});
  const current = hold({ result: "latest response" });
  const h = mountPage({
    "manual.first": () => older.promise,
    "manual.latest": () => current.promise,
  });
  await h.ready();
  h.call("manual.first");
  const olderRequest = h.request.mock.results.at(-1)!.value;
  h.source.publish({ ...h.source.gateway.snapshot, phase: "reconnecting" });
  h.source.publish({ ...h.source.gateway.snapshot, phase: "connected" });
  h.call();
  if (outcome === "error") {
    older.reject(new Error("stale manual failure"));
  } else {
    older.resolve({ result: "stale response" });
  }
  await olderRequest.catch(() => undefined);
  flush();
  expect(h.page.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  expect(h.page.textContent).not.toContain("stale response");
  expect(h.query('[role="alert"]')).toBeNull();
  current.resolve({ result: "latest response" });
  await waitForSolid(() => expect(h.page.textContent).toContain("latest response"));
});

it.each(["success", "error"] as const)(
  "clears completed manual RPC %s on client change",
  async (outcome) => {
    const expected = `previous client ${outcome}`;
    const h = mountPage({
      "manual.latest": () => {
        if (outcome === "error") {
          throw new Error(expected);
        }
        return { result: expected };
      },
    });
    await h.ready();
    const section = h.query("select")!.closest(".settings-section")!;
    h.call();
    await waitForSolid(() => expect(section.textContent).toContain(expected));
    expect(section.querySelector("pre")).not.toBeNull();
    h.mark("replacement");
    h.source.publish({
      ...h.source.gateway.snapshot,
      client: createDebugApplicationContext(h.request).gateway.snapshot.client,
    });
    flush();
    expect(section.querySelector("pre")).toBeNull();
    await waitForSolid(() => h.snapshots("replacement"));
    expect(section.querySelector("pre")).toBeNull();
  },
);

it("preserves snapshots and independent RPC errors through model failure and recovery", async () => {
  vi.useFakeTimers();
  const h = mountPage({
    "manual.latest": () => {
      throw new Error("manual request failed");
    },
  });
  await h.ready();
  h.snapshots("initial");
  h.call();
  await waitForSolid(() => expect(h.page.textContent).toContain("manual request failed"));
  expect(h.alert()).toBeNull();
  h.mark("uncommitted");
  h.responses["models.list"] = () => {
    throw new Error("models.list unavailable");
  };
  await h.refresh();
  expect(h.alert()?.textContent).toContain("models.list unavailable");
  expect(h.page.textContent).toContain("manual request failed");
  h.snapshots("initial");
  expect(h.alert()?.closest(".settings-section")?.querySelector("h2")?.textContent.trim()).toBe(
    "Snapshots",
  );
  delete h.responses["models.list"];
  h.mark("recovered");
  await h.refresh();
  h.snapshots("recovered");
  expect(h.alert()).toBeNull();
  expect(h.page.textContent).toContain("manual request failed");
});

it.each(["response", "error"] as const)(
  "keeps the submitted method on a manual RPC %s while the next draft changes",
  async (outcome) => {
    const pending = hold<unknown>({});
    const h = mountPage({
      "manual.first": () => pending.promise,
      "manual.latest": () => ({ result: "next response" }),
    });
    await h.ready();
    h.call("manual.first");
    const select = h.page.querySelector<HTMLSelectElement>('select[aria-label="Method"]')!;
    const section = select.closest(".settings-section")!;
    select.value = "manual.latest";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    h.params('{"next":true}');
    if (outcome === "error") {
      pending.reject(new Error("first request failed"));
    } else {
      pending.resolve({ result: "first response" });
    }
    await waitForSolid(() => expect(section.querySelector("pre")).not.toBeNull());
    const result = section.querySelector("pre")!;
    expect.soft(result.getAttribute("aria-label")).toMatch(/^manual\.first:/u);
    expect
      .soft(result.closest(".settings-row")?.querySelector(".settings-row__title")?.textContent)
      .toBe("manual.first");
    expect(select.value).toBe("manual.latest");
    expect(h.page.querySelector("textarea")?.value).toBe('{"next":true}');
    h.call("manual.latest");
    await waitForSolid(() => expect(section.textContent).toContain("next response"));
    expect(section.querySelector("pre")?.getAttribute("aria-label")).toBe("manual.latest: OK");
    expect(
      section.querySelector("pre")?.closest(".settings-row")?.querySelector(".settings-row__title")
        ?.textContent,
    ).toBe("manual.latest");
    expect(h.request).toHaveBeenCalledWith("manual.first", {});
    expect(h.request).toHaveBeenCalledWith("manual.latest", { next: true });
  },
);

it("disables manual Call without a selected method or a connection, then restores the draft on reconnect", async () => {
  const h = mountPage({ "manual.latest": () => ({ result: "connected response" }) });
  await h.ready();
  const call = h.page.querySelector<HTMLButtonElement>("button.primary")!;
  const select = h.page.querySelector<HTMLSelectElement>('select[aria-label="Method"]')!;
  expect.soft(call.disabled).toBe(true);
  select.value = "manual.latest";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  expect(call.disabled).toBe(false);
  h.source.publish({ ...h.source.gateway.snapshot, phase: "reconnecting" });
  flush();
  expect.soft(call.disabled).toBe(true);
  call.click();
  expect(h.request.mock.calls.some(([method]) => method === "manual.latest")).toBe(false);
  h.source.publish({ ...h.source.gateway.snapshot, phase: "connected" });
  flush();
  expect(call.disabled).toBe(false);
  expect(select.value).toBe("manual.latest");
  call.click();
  await waitForSolid(() => expect(h.page.textContent).toContain("connected response"));
});

it.each(["global", "session"] as const)(
  "keeps %s lane capacity distinct from a configured limit",
  async (scope) => {
    const lane = {
      lane: scope === "session" ? "subagent" : "system-agent",
      activeCount: 0,
      queuedCount: 0,
      maxConcurrent: Number.MAX_SAFE_INTEGER,
      draining: false,
      generation: 0,
      ...(scope === "session" ? { concurrencyScope: scope } : {}),
    };
    const h = mountPage({ "diagnostics.lanes": () => ({ lanes: [lane], dynamic: null }) });
    await h.ready();
    const row = h.query(".command-lane-row");
    expect(normalizedText(row)).toContain(
      scope === "session" ? "0 · 9007199254740991/session" : "0/∞",
    );
    expect(row?.classList.contains("command-lane-row--saturated")).toBe(false);
  },
);
