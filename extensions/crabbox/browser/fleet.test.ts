import type { ControlUiHost, ControlUiPage, ControlUiWidget } from "openclaw/plugin-sdk/control-ui";
import { flush } from "solid-js";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import plugin from "./index.js";

async function mount(
  surface: "page" | "widget",
  tab = "fleet",
  cli = false,
  options: { canWrite?: boolean; canAdmin?: boolean; denyCatalog?: boolean } = {},
) {
  const canWrite = options.canWrite ?? cli;
  const canAdmin = options.canAdmin ?? cli;
  const request = vi.fn<ControlUiHost["request"]>();
  if (options.denyCatalog) {
    request
      .mockRejectedValueOnce(new Error("Tool not available"))
      .mockResolvedValueOnce({ environments: [] });
  } else if (cli) {
    for (const details of [
      { mode: "observe" },
      { stdout: "0.85.1" },
      { runs: [], providers: [], operations: [] },
    ]) {
      request.mockResolvedValueOnce({ ok: true, output: { details } });
    }
  } else {
    const worker = {
      id: "worker-2",
      label: "Build worker",
      worker: { providerId: "crabbox", state: "attached" },
    };
    request
      .mockRejectedValueOnce(new Error("Feed offline"))
      .mockResolvedValueOnce({ environments: [worker] })
      .mockRejectedValueOnce(new Error("Feed offline"))
      .mockResolvedValueOnce({ environments: [] });
  }
  const abort = new AbortController();
  const register = () => () => undefined;
  const unused = (): never => assert.fail("Unexpected host interaction");
  const sessionKey = "agent:demo:test";
  let page!: ControlUiPage;
  let widget!: ControlUiWidget;
  const host: ControlUiHost = {
    apiVersion: 1,
    pluginId: "crabbox",
    signal: abort.signal,
    basePath: "",
    locale: "en",
    redact: (text) => text,
    connection: {
      connected: true,
      canRead: true,
      canWrite,
      canGrant: false,
      canAdmin,
      assistantAgentId: "demo",
    },
    request: request as ControlUiHost["request"],
    onEvent: unused,
    subscribe: register,
    get agents() {
      return unused();
    },
    get navigation() {
      return unused();
    },
    get components() {
      return unused();
    },
    sessions: {
      rows: [],
      selectedKey: sessionKey,
      normalizeKey: (key) => key,
      refresh: unused,
      observe: unused,
      open: unused,
      create: unused,
      patch: unused,
    },
    ui: {
      registerPage: (entry) => {
        page = entry;
        return register();
      },
      registerWidget: (entry) => {
        widget = entry;
        return register();
      },
      registerPanel: register,
      registerInlineView: register,
      registerAccessory: register,
      registerAction: register,
      registerNavigation: register,
      registerNoticeView: unused,
      registerReplacement: unused,
      selectReplacement: unused,
      pinNavigation: unused,
      unpinNavigation: unused,
      isNavigationPinned: () => false,
      openPanel: unused,
      showToast: unused,
      invalidate: unused,
    },
  };
  const stop = await plugin.activate(host);
  const root = document.body.appendChild(document.createElement("div"));
  const context = { host, presented: true, signal: abort.signal, mountDefault: unused };
  const view =
    surface === "page"
      ? page.mount(root, { ...context, props: { tab } })
      : widget.mount(root, {
          ...context,
          props: {
            sessionKey,
            agentId: "demo",
            widget: { name: "fleet" },
            canGrant: false,
            canMutate: false,
          },
        });
  onTestFinished(() => {
    view?.dispose?.();
    stop?.();
    abort.abort();
    root.remove();
    vi.useRealTimers();
  });
  const settle = async () => {
    flush();
    await vi.advanceTimersByTimeAsync(0);
    flush();
  };
  await settle();
  return { root, settle };
}

it.each(["page", "widget"] as const)(
  "keeps unavailable, stale and successful empty snapshots distinct on the %s",
  async (surface) => {
    vi.useFakeTimers();
    const { root, settle } = await mount(surface);
    const find = (label: string) =>
      root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(root.textContent).toContain("Inventory unavailable");
    expect(root.textContent).not.toMatch(/No machines on lease|No leases returned/);
    expect(root.querySelector(".cb-metric")).toBeNull();
    find("Retry inventory")?.click();
    await settle();
    expect(root.textContent).toContain("Build worker");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    if (surface === "widget") {
      await vi.advanceTimersByTimeAsync(15000);
    } else {
      find("Refresh")?.click();
    }
    await settle();
    expect(root.textContent).toContain("last successful snapshot");
    expect(root.textContent).toContain("Build worker");
    find("Retry inventory")?.click();
    await settle();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).not.toContain("Build worker");
    expect(root.textContent).toMatch(/No machines on lease|No leases returned/);
  },
);

it.each(["history", "providers", "activity"])(
  "restores the selected %s section on the full console",
  async (tab) => {
    vi.useFakeTimers();
    const { root } = await mount("page", tab, true);
    expect(
      root.querySelector('.cb-tab[aria-pressed="true"]')?.textContent?.trim().toLowerCase(),
    ).toBe(tab);
  },
);

it("discovers console mode for write-only operators when backend allows catalog and stays off when denied", async () => {
  vi.useFakeTimers();
  const allowed = await mount("page", "history", true, { canWrite: true, canAdmin: false });
  expect(
    allowed.root.querySelector('.cb-tab[aria-pressed="true"]')?.textContent?.trim().toLowerCase(),
  ).toBe("history");
  const denied = await mount("page", "history", false, {
    canWrite: true,
    canAdmin: false,
    denyCatalog: true,
  });
  expect(
    denied.root.querySelector('.cb-tab[aria-pressed="true"]')?.textContent?.trim().toLowerCase(),
  ).toBe("fleet");
});

it("falls back to available providers, switches providers, and unlocks session-mode CLI lease controls for writers", async () => {
  vi.useFakeTimers();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request = vi.fn<ControlUiHost["request"]>(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    calls.push({ method, params });
    if (method === "environments.list") {
      return { environments: [] } as never;
    }
    if (method !== "tools.invoke") {
      throw new Error("Unexpected method: " + method);
    }
    const args = (params.args ?? {}) as Record<string, unknown>;
    const action = args.action;
    const provider = args.provider;
    const okDetails = (details: Record<string, unknown>) =>
      ({ ok: true, output: { details } }) as never;
    if (action === "catalog") {
      return okDetails({ mode: "session" });
    }
    if (action === "version") {
      return okDetails({ stdout: "0.85.1" });
    }
    if (action === "list" && !provider) {
      return okDetails({ ok: false, stderr: "ascii-box requires ASCII_BOX_API_KEY" });
    }
    if (action === "history") {
      return okDetails({ runs: [{ provider: "aws", startedAt: "2026-12-19T10:00:00Z" }] });
    }
    if (action === "claims list") {
      return okDetails({ ok: false, stderr: "Output truncated." });
    }
    if (action === "whoami") {
      return okDetails({ ok: true, data: { user: "octocat" } });
    }
    if (action === "providers") {
      return okDetails({
        providers: [
          { provider: "aws", coordinator: "supported" },
          { provider: "azure", coordinator: "supported" },
        ],
      });
    }
    if (action === "list" && provider === "aws") {
      return okDetails({
        leases: [{ id: "cbx_aws1", slug: "aws-runner", state: "running", provider: "aws" }],
      });
    }
    if (action === "list" && provider === "azure") {
      return okDetails({
        leases: [{ id: "cbx_az1", slug: "azure-box", state: "running", provider: "azure" }],
      });
    }
    throw new Error("Unexpected invoke: " + JSON.stringify(params));
  });
  const abort = new AbortController();
  const register = () => () => undefined;
  const unused = (): never => assert.fail("Unexpected host interaction");
  let page!: ControlUiPage;
  const host: ControlUiHost = {
    apiVersion: 1,
    pluginId: "crabbox",
    signal: abort.signal,
    basePath: "",
    locale: "en",
    redact: (text) => text,
    connection: {
      connected: true,
      canRead: true,
      canWrite: true,
      canGrant: false,
      canAdmin: false,
      assistantAgentId: "demo",
    },
    request: request as ControlUiHost["request"],
    onEvent: unused,
    subscribe: register,
    get agents() {
      return unused();
    },
    get navigation() {
      return unused();
    },
    get components() {
      return unused();
    },
    sessions: {
      rows: [],
      selectedKey: "agent:demo:test",
      normalizeKey: (key) => key,
      refresh: unused,
      observe: unused,
      open: unused,
      create: unused,
      patch: unused,
    },
    ui: {
      registerPage: (entry) => {
        page = entry;
        return register();
      },
      registerWidget: register,
      registerPanel: register,
      registerInlineView: register,
      registerAccessory: register,
      registerAction: register,
      registerNavigation: register,
      registerNoticeView: unused,
      registerReplacement: unused,
      selectReplacement: unused,
      pinNavigation: unused,
      unpinNavigation: unused,
      isNavigationPinned: () => false,
      openPanel: unused,
      showToast: unused,
      invalidate: unused,
    },
  };
  const stop = await plugin.activate(host);
  const root = document.body.appendChild(document.createElement("div"));
  const view = page.mount(root, {
    host,
    presented: true,
    signal: abort.signal,
    mountDefault: unused,
    props: { tab: "fleet" },
  });
  onTestFinished(() => {
    view?.dispose?.();
    stop?.();
    abort.abort();
    root.remove();
    vi.useRealTimers();
  });
  const settle = async () => {
    flush();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    await vi.advanceTimersByTimeAsync(0);
    flush();
  };
  await settle();

  expect(root.querySelector(".cb-meta")?.textContent).toContain("Session");
  expect(root.querySelector(".cb-meta")?.textContent).not.toContain("Read only");
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(root.textContent).toContain("aws-runner");
  expect(root.textContent).toContain("azure-box");

  const providerSelect = root.querySelector<HTMLSelectElement>('select[aria-label="Provider"]');
  expect(providerSelect).not.toBeNull();
  expect(Array.from(providerSelect?.options ?? []).map((o) => o.value)).toEqual([
    "",
    "__all__",
    "aws",
    "azure",
  ]);

  providerSelect!.value = "azure";
  providerSelect!.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(root.textContent).toContain("azure-box");
  expect(root.textContent).not.toContain("aws-runner");

  const rowButton = root.querySelector<HTMLButtonElement>('button[aria-label="Manage azure-box"]');
  expect(rowButton).not.toBeNull();
  rowButton!.click();
  await settle();
  const stopButton = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent?.trim() === "Stop",
  );
  expect(stopButton).toBeDefined();
  expect(
    calls.some(
      (call) =>
        call.method === "tools.invoke" &&
        (call.params.args as Record<string, unknown>)?.action === "list" &&
        (call.params.args as Record<string, unknown>)?.provider === "azure",
    ),
  ).toBe(true);
});
