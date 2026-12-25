import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginControlUiDiagnostic } from "../../../packages/gateway-protocol/src/schema/plugins.js";
import type { ControlUiAction } from "../../../src/plugin-sdk/control-ui.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { createAgentSelectionCapability } from "../app/agent-selection.ts";
import type { ApplicationContext } from "../app/context.ts";
import { t } from "../i18n/index.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import { createComposerTasks } from "../lib/chat/composer-tasks.runtime.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import {
  createGatewayHarness,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { MessagePluginActions } from "../pages/chat/components/chat-message-plugin-actions.tsx";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../test-helpers/solid-application-context.tsx";
import { createControlUiPluginHost } from "./control-ui-host.ts";
import { PluginManager } from "./control-ui-manager.solid.tsx";
import "./control-ui-view.solid.tsx";
import "./control-ui-contributions.solid.tsx";
import type { ControlUiPluginOwner, ControlUiPluginRuntime } from "./control-ui-runtime.ts";

type ContributionsElement = HTMLElementTagNameMap["openclaw-plugin-contributions"];
const sessionKey = "agent:main:main";
const cleanups: (() => void)[] = [];

it("renders customization inline and recovers reload controls after failure or success", async () => {
  const listeners = new Set<() => void>();
  const replacement = {
    key: "fixture/composer",
    pluginId: "fixture",
    value: { surface: "composer", label: "Fixture composer" },
  };
  let selected: typeof replacement | undefined;
  const pendingReload = createDeferred();
  const retryReload = createDeferred();
  const diagnostics: PluginControlUiDiagnostic[] = [
    {
      pluginId: "custom-review",
      message: "Disabled by Gateway configuration",
      code: "custom-plugin-ui-disabled",
    },
  ];
  const plugins = {
    hasPlugins: true,
    errors: diagnostics,
    canReload: true,
    registrations: () => [replacement],
    selectedReplacement: (surface: string) => (surface === "composer" ? selected : undefined),
    selectReplacement: vi.fn((_surface: string, key: string | null) => {
      selected = key ? replacement : undefined;
      listeners.forEach((listener) => listener());
    }),
    reload: vi.fn(() => pendingReload.promise),
    refresh: vi.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const navigate = vi.fn();
  // SAFETY: this fixture supplies the application services consumed by the manager.
  const provider = createSolidApplicationContextProvider({
    plugins,
    gateway: createApplicationGateway().gateway,
    basePath: "/console",
    navigate,
  } as unknown as ApplicationContext);
  const { container: manager } = mountSolid(() => PluginManager({}), { wrapper: provider.wrapper });
  const button = (label: string) => {
    const found = [...manager.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === label,
    );
    if (!found) {
      throw new Error(`Missing button: ${label}`);
    }
    return found;
  };
  try {
    expect(manager.querySelector("openclaw-modal-dialog")).toBeNull();
    await vi.waitFor(() => expect(manager.querySelector("select")).not.toBeNull());
    expect(manager.querySelector('[role="alert"]')).toBeNull();
    expect(manager.querySelector('[role="status"]')?.textContent).toContain("custom-review");
    expect(manager.querySelector('a[href="/console/settings/labs"]')).toBeNull();
    expect(manager.querySelector('[role="status"]')?.textContent).toContain(
      "Disabled by the Gateway configuration",
    );
    expect(navigate).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(manager.querySelector("select")).not.toBeNull());

    const select = manager.querySelector<HTMLSelectElement>("select");
    if (!select) {
      throw new Error("Missing replacement selector");
    }
    expect(select.value).toBe("");
    expect(plugins.selectReplacement).not.toHaveBeenCalled();
    button("Keep on reload").click();
    expect(plugins.selectReplacement).toHaveBeenCalledWith("composer", null);
    plugins.selectReplacement("composer", replacement.key);
    await vi.waitFor(() => expect(select.value).toBe(replacement.key));
    plugins.selectReplacement.mockClear();
    button("Keep on reload").click();
    expect(plugins.selectReplacement).toHaveBeenCalledWith("composer", replacement.key);
    plugins.selectReplacement("composer", null);
    await vi.waitFor(() => expect(select.value).toBe(""));

    plugins.errors = [];
    listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(manager.querySelector('[role="status"]')).toBeNull());
    plugins.errors = [{ pluginId: "custom-review", message: "Synthetic activation failure" }];
    listeners.forEach((listener) => listener());
    await vi.waitFor(() =>
      expect(manager.querySelector('[role="alert"]')?.textContent).toContain(
        "Synthetic activation failure",
      ),
    );
    plugins.errors = [];
    listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(manager.querySelector('[role="alert"]')).toBeNull());

    select.value = replacement.key;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(plugins.selectReplacement).toHaveBeenLastCalledWith("composer", replacement.key);
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(plugins.selectReplacement).toHaveBeenLastCalledWith("composer", null);

    button(t("pluginUi.reload")).click();
    expect(plugins.reload).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(button(t("pluginUi.reload")).disabled).toBe(true));
    button(t("pluginUi.reload")).click();
    expect(plugins.reload).toHaveBeenCalledOnce();
    pendingReload.reject(new Error("Synthetic reload failure"));
    await vi.waitFor(() =>
      expect(manager.querySelector('[role="alert"]')?.textContent).toContain(
        "Synthetic reload failure",
      ),
    );
    expect(button(t("pluginUi.reload")).disabled).toBe(false);
    expect(manager.querySelector("select")).toBe(select);

    plugins.reload.mockReturnValueOnce(retryReload.promise);
    button(t("pluginUi.reload")).click();
    await vi.waitFor(() => expect(button(t("pluginUi.reload")).disabled).toBe(true));
    expect(manager.querySelector('[role="alert"]')).toBeNull();
    retryReload.resolve();
    await vi.waitFor(() => expect(button(t("pluginUi.reload")).disabled).toBe(false));
    expect(manager.querySelector('[role="alert"]')).toBeNull();

    button(t("common.retry")).click();
    expect(plugins.refresh).toHaveBeenCalledOnce();
    expect(manager.querySelector("openclaw-modal-dialog")).toBeNull();
  } finally {
    pendingReload.resolve();
    retryReload.resolve();
  }
});

afterEach(() => {
  document.body.replaceChildren();
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function mountActions(
  options: {
    placement?: "header" | "composer" | "message";
    second?: boolean;
    session?: GatewaySessionRow;
    agentId?: string;
    icon?: string;
    composerToolbar?: boolean;
  } = {},
) {
  const request = vi.fn().mockResolvedValue({ ok: true });
  const client = { request } as unknown as GatewayBrowserClient;
  const { gateway: gatewayHarness } = createGatewayHarness(client);
  const setSessionKey = vi.fn();
  const gateway = Object.assign(gatewayHarness, { setSessionKey });
  const navigate = vi.fn();
  const agents = createAgentCapability(gateway);
  const agentSelection = createAgentSelectionCapability(
    { ...gateway, connection: { gatewayUrl: "ws://fixture.invalid" } },
    agents,
  );
  const sessions = createSessionCapability(gateway, agentSelection);
  const session: GatewaySessionRow = options.session ?? {
    key: sessionKey,
    kind: "direct",
    updatedAt: 1,
    label: "Ready",
  };
  sessions.reconcile(session, undefined, { resultAgentId: session.agentId });
  const abort = new AbortController();
  const actionAbort = new AbortController();
  const actionSignal = AbortSignal.any([abort.signal, actionAbort.signal]);
  const pluginListeners = new Set<() => void>();
  let registered = true;
  const run = vi.fn<ControlUiAction["run"]>();
  const resolve = vi.fn<NonNullable<ControlUiAction["resolve"]>>(({ session: currentSession }) => ({
    label: `Review ${currentSession?.label ?? "unavailable"}`,
    hidden: currentSession?.archived === true,
    disabled: currentSession?.hasActiveRun === true,
  }));
  const save = vi.fn<ControlUiAction["run"]>();
  const action: ControlUiAction = {
    id: "review",
    label: "Review session",
    placement: options.placement ?? "header",
    ...(options.icon ? { icon: options.icon } : {}),
    resolve,
    run,
  };
  const plugins = {
    registrations: (kind: string) =>
      registered && kind === "actions"
        ? [
            {
              key: "fixture/review",
              pluginId: "fixture",
              value: action,
              host,
              signal: actionSignal,
            },
            ...(options.second
              ? [
                  {
                    key: "bookmarks/review",
                    pluginId: "bookmarks",
                    value: { ...action, run: save, label: "Bookmark", resolve: undefined },
                    host,
                    signal: abort.signal,
                  },
                ]
              : []),
          ]
        : [],
    subscribe: (listener: () => void) => {
      pluginListeners.add(listener);
      return () => pluginListeners.delete(listener);
    },
    reportError: vi.fn(),
    isCurrent: () => !abort.signal.aborted,
  } as unknown as ControlUiPluginRuntime;
  const context = {
    basePath: "",
    gateway,
    agents,
    agentSelection,
    sessions,
    plugins,
    navigate,
  } as unknown as ApplicationContext;
  const owner = {
    abort,
    client,
    descriptor: { pluginId: "fixture" },
    disposers: new Set(),
  } as Omit<ControlUiPluginOwner, "host">;
  const host = createControlUiPluginHost(() => context, plugins, owner);
  const provider = createApplicationContextProvider(context);
  let element: ContributionsElement;
  if (options.placement === "message") {
    cleanups.push(
      render(
        () =>
          MessagePluginActions({
            sessionKey: session.key,
            agentId: options.agentId,
            messageId: "older",
          }),
        provider,
      ),
    );
    element = provider.querySelector("openclaw-plugin-contributions")!;
  } else {
    element = document.createElement("openclaw-plugin-contributions");
    element.kind = options.placement ?? "header";
    element.composerToolbar = options.composerToolbar ?? true;
    element.sessionKey = session.key;
    element.agentId = options.agentId;
    provider.append(element);
  }
  cleanups.push(() => {
    abort.abort();
    agents.dispose();
    sessions.dispose();
  });
  document.body.append(provider);
  await element.updateComplete;
  return {
    element,
    footer: provider,
    sessions,
    save,
    run,
    resolve,
    request,
    navigate,
    setSessionKey,
    removeBookmark: () => {
      options.second = false;
      for (const listener of pluginListeners) {
        listener();
      }
    },
    unregister: () => {
      registered = false;
      actionAbort.abort();
      for (const listener of pluginListeners) {
        listener();
      }
    },
  };
}

describe("message actions", () => {
  it("runs on the clicked entry and retires it when the row changes", async () => {
    const { element, footer, run, resolve, unregister } = await mountActions({
      placement: "message",
      icon: "eye",
    });
    const button = await vi.waitFor(() => {
      const found = footer.querySelector("button");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(element.querySelector("button")).toBeNull();
    expect(button.textContent?.trim()).toBe("");
    button.click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ messageId: "older" }));
    const context = run.mock.calls[0]![0];
    expect(context).toMatchObject({ sessionKey: element.sessionKey, messageId: "older" });
    element.messageId = "newer";
    expect(context.signal.aborted).toBe(true);
    unregister();
    await vi.waitFor(() => expect(footer.querySelector("button")).toBeNull());
  });
  it("uses a single menu trigger for multiple actions", async () => {
    const { element, footer, save, run, removeBookmark } = await mountActions({
      placement: "message",
      second: true,
    });
    await vi.waitFor(() => expect(footer.querySelectorAll("button")).toHaveLength(1));
    const trigger = footer.querySelector("button")!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    trigger.click();
    const bookmark = await vi.waitFor(() => {
      const button = footer.querySelector<HTMLButtonElement>(
        '[role="menuitem"][aria-label="Bookmark"]',
      );
      expect(button).toBeTruthy();
      return button!;
    });
    bookmark.click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({
      messageId: "older",
      sessionKey: element.sessionKey,
    });
    expect(run).not.toHaveBeenCalled();
    removeBookmark();
    await vi.waitFor(() => {
      expect(footer.querySelector("button")?.getAttribute("aria-label")).toMatch(/^Review/);
      expect(footer.querySelector('[aria-haspopup="menu"]')).toBeNull();
    });
  });
});

describe("native plugin session actions", () => {
  it("shows a concurrent action failure after a later invocation succeeds", async () => {
    const { element, run } = await mountActions();
    const failed = createDeferred();
    const succeeded = createDeferred();
    const button = element.querySelector<HTMLButtonElement>("button")!;
    try {
      run.mockReturnValueOnce(failed.promise).mockReturnValueOnce(succeeded.promise);
      button.click();
      button.click();
      succeeded.resolve();
      await succeeded.promise;
      failed.reject(new Error("Synthetic concurrent action failure"));
      await vi.waitFor(() =>
        expect(element.querySelector('[role="alert"]')?.textContent).toBe(
          "Synthetic concurrent action failure",
        ),
      );
      expect(element.querySelector("button")).toBe(button);
    } finally {
      failed.resolve();
      succeeded.resolve();
    }
  });

  it("clears action failures on retry without replacing its controls", async () => {
    const { element, run } = await mountActions();
    const failed = createDeferred();
    const retry = createDeferred();
    const button = element.querySelector<HTMLButtonElement>("button")!;
    try {
      run.mockReturnValueOnce(failed.promise);
      button.click();
      failed.reject(new Error("Synthetic action failure"));
      await vi.waitFor(() =>
        expect(element.querySelector('[role="alert"]')?.textContent).toBe(
          "Synthetic action failure",
        ),
      );
      expect(element.querySelector("button")).toBe(button);

      run.mockReturnValueOnce(retry.promise);
      button.click();
      await vi.waitFor(() => expect(element.querySelector('[role="alert"]')).toBeNull());
      expect(element.querySelector("button")).toBe(button);
      retry.resolve();
      await retry.promise;
      await element.updateComplete;
      expect(element.querySelector('[role="alert"]')).toBeNull();
      expect(element.querySelector("button")).toBe(button);
    } finally {
      failed.resolve();
      retry.resolve();
    }
  });

  it("replaces placement subscriptions and resumes current session presentation", async () => {
    const { element, sessions } = await mountActions();
    expect(element.querySelector("button")?.textContent).toBe("Review Ready");

    element.kind = "composer";
    await element.updateComplete;
    expect(element.querySelector("button")).toBeNull();
    sessions.patchRowLocal(sessionKey, { label: "Updated while hidden" });

    element.kind = "header";
    await element.updateComplete;
    expect(element.querySelector("button")?.textContent).toBe("Review Updated while hidden");
    sessions.patchRowLocal(sessionKey, { label: "Live again" });
    await element.updateComplete;
    expect(element.querySelector("button")?.textContent).toBe("Review Live again");
  });

  it("keeps header metadata scoped to its pane agent when the global key is shared", async () => {
    const { element, sessions, run, resolve, request } = await mountActions({
      placement: "header",
      agentId: "writer",
      session: { key: "global", kind: "global", agentId: "main", updatedAt: 1, label: "Main" },
    });
    const button = () => element.querySelector<HTMLButtonElement>("button");
    expect(button()?.textContent?.trim()).toBe("Review unavailable");
    button()?.click();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0].session).toBeUndefined();
    expect(resolve).toHaveBeenLastCalledWith({
      sessionKey: "global",
      agentId: "writer",
      session: undefined,
    });
    expect(run.mock.calls[0]?.[0]).toMatchObject({ sessionKey: "global", agentId: "writer" });

    request.mockResolvedValueOnce(
      sessionsResult(
        [{ key: "global", kind: "global", agentId: "writer", updatedAt: 2, label: "Writer" }],
        2,
      ),
    );
    await sessions.refresh({ agentId: "writer", force: true });
    await element.updateComplete;
    expect(button()?.textContent?.trim()).toBe("Review Writer");
    button()?.click();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0].session).toMatchObject({
      key: "global",
      agentId: "writer",
      label: "Writer",
    });
  });

  it("retires a composer invocation when only its pane agent changes", async () => {
    const { element, run, request } = await mountActions({
      placement: "composer",
      agentId: "main",
      session: { key: "global", kind: "global", agentId: "main", updatedAt: 1, label: "Main" },
    });
    element.querySelector<HTMLButtonElement>("button")?.click();
    const invocation = run.mock.calls[0]?.[0];
    if (!invocation) {
      throw new Error("Expected the pane's plugin action to run");
    }
    expect(invocation.session).toMatchObject({ key: "global", agentId: "main" });
    await invocation.host.request("fixture.current-owner");

    element.agentId = "writer";
    expect(invocation.signal.aborted).toBe(true);
    await expect(invocation.host.request("fixture.retired-owner")).rejects.toThrow(
      "view has ended",
    );
    expect(request.mock.calls.filter(([method]) => method === "fixture.retired-owner")).toEqual([]);
    await element.updateComplete;
  });

  it("binds composer actions to the invoking pane's live draft until the pane retires", async () => {
    const { element, run } = await mountActions({ placement: "composer" });
    let draft = "fix the bug";
    let hasAttachments = false;
    const setDraft = vi.fn((text: string) => {
      draft = text;
    });
    const tasks = createComposerTasks({
      taskPresenters: 1,
      composerComposing: false,
      composerTextarea: null,
      sendDraft: null,
    });
    element.composer = {
      draft: "stale render",
      getDraft: () => draft,
      hasAttachments: () => hasAttachments,
      onDraftChange: setDraft,
      tasks: () => tasks,
      loadTasks: async () => tasks,
    };
    element.querySelector<HTMLButtonElement>("button")?.click();
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    const composer = run.mock.calls[0]?.[0].composer;
    if (!composer) {
      throw new Error("Expected the composer action to receive its pane draft");
    }
    draft = "fix the login bug";
    expect(composer.draft).toBe("fix the login bug");
    composer.setDraft(composer.draft.toUpperCase());
    expect(draft).toBe("FIX THE LOGIN BUG");
    expect(composer.hasAttachments).toBe(false);
    hasAttachments = true;
    expect(composer.hasAttachments).toBe(true);

    element.sessionKey = "agent:main:other";
    expect(() => composer.draft).toThrow("view has ended");
    expect(() => composer.hasAttachments).toThrow("view has ended");
    expect(() => composer.setDraft("stale")).toThrow("view has ended");
    expect(setDraft).toHaveBeenCalledOnce();
    expect(draft).toBe("FIX THE LOGIN BUG");
    await element.updateComplete;
  });

  it("retires a hidden header action across a same-turn hide/show and admits a fresh action", async () => {
    const { element, run, navigate, setSessionKey } = await mountActions({ placement: "header" });
    const destination = { sessionKey: "agent:writer:resumed", agentId: "writer" };
    const release = createDeferred();
    run.mockImplementationOnce(async ({ host }) => {
      await release.promise;
      host.sessions.open(destination);
    });
    const retained = element.querySelector<HTMLButtonElement>("button")!;
    retained.click();
    const invocation = run.mock.calls[0]?.[0];
    if (!invocation) {
      throw new Error("Expected the visible plugin action to run");
    }
    const pending = Promise.resolve(run.mock.results[0]?.value);

    element.presented = false;
    retained.click();
    element.presented = true;
    release.resolve();
    const completionError = await pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(setSessionKey).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(invocation.signal.aborted).toBe(true);
    expect(completionError).toMatchObject({ message: "This plugin UI view has ended." });
    expect(() => invocation.host.sessions.open(destination)).toThrow("view has ended");
    await element.updateComplete;
    expect(element.querySelector('[role="alert"]')).toBeNull();

    run.mockImplementationOnce(({ host }) => {
      host.sessions.open(destination);
    });
    retained.click();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0].signal.aborted).toBe(false);
    expect(setSessionKey).toHaveBeenCalledExactlyOnceWith(destination.sessionKey);
    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate.mock.calls[0]?.[0]).toBe("chat");
    expect(invocation.signal.aborted).toBe(true);
  });

  it("revokes a removed action before its pending render", async () => {
    const { element, run, unregister } = await mountActions();
    const retained = element.querySelector<HTMLButtonElement>("button")!;
    unregister();
    retained.click();
    expect(run.mock.calls.length).toBe(0);
    await element.updateComplete;
    expect(element.querySelector("button")).toBeNull();
  });

  it("does not start an action that withdraws itself during resolution", async () => {
    const { element, run, resolve, unregister } = await mountActions();
    resolve.mockImplementationOnce(() => {
      unregister();
      return {};
    });

    element.querySelector<HTMLButtonElement>("button")!.click();

    expect(run.mock.calls.length).toBe(0);
    await element.updateComplete;
    expect(element.querySelector("button")).toBeNull();
  });

  it("keeps icon composer actions above the composer only when no toolbar shows them", async () => {
    const withToolbar = await mountActions({ placement: "composer", icon: "pencilSparkles" });
    expect(withToolbar.element.querySelector("button")).toBeNull();
    withToolbar.element.remove();
    const replacement = await mountActions({
      placement: "composer",
      icon: "pencilSparkles",
      composerToolbar: false,
    });
    expect(replacement.element.querySelector("button")?.textContent?.trim()).toBe("Review Ready");
  });

  it("updates composer action presentation and retires hidden invocations", async () => {
    const { element, sessions, run, navigate, setSessionKey } = await mountActions({
      placement: "composer",
    });
    const button = () => element.querySelector<HTMLButtonElement>("button");
    expect(button()?.textContent?.trim()).toBe("Review Ready");
    expect(button()?.disabled).toBe(false);
    const pending = createDeferred();
    run.mockImplementationOnce(async ({ host }) => {
      await pending.promise;
      host.sessions.open({ sessionKey: "agent:writer:resumed", agentId: "writer" });
    });
    button()?.click();
    const invocation = run.mock.calls[0]?.[0];
    if (!invocation) {
      throw new Error("Expected the visible action to run");
    }
    const completion = Promise.resolve(run.mock.results[0]?.value).then(
      () => undefined,
      (error: unknown) => error,
    );

    sessions.patchRowLocal(sessionKey, { label: "Busy", hasActiveRun: true });
    await element.updateComplete;
    expect(button()?.textContent?.trim()).toBe("Review Busy");
    expect(button()?.disabled).toBe(true);
    expect(invocation.signal.aborted).toBe(false);

    sessions.patchRowLocal(sessionKey, { archived: true });
    const hiddenBeforeRender = invocation.signal.aborted;
    pending.resolve();
    const completionError = await completion;
    expect(hiddenBeforeRender).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(setSessionKey).not.toHaveBeenCalled();
    expect(completionError).toMatchObject({ message: "This plugin UI view has ended." });
    await element.updateComplete;
    expect(button()).toBeNull();

    sessions.patchRowLocal(sessionKey, {
      label: "Resumed",
      archived: false,
      hasActiveRun: false,
    });
    await element.updateComplete;
    const retained = button()!;
    expect(retained.textContent?.trim()).toBe("Review Resumed");
    expect(retained.disabled).toBe(false);
    expect(invocation.signal.aborted).toBe(true);

    element.remove();
    sessions.patchRowLocal(sessionKey, { label: "Detached", hasActiveRun: true });
    await element.updateComplete;
    expect(retained.textContent?.trim()).toBe("Review Resumed");
    expect(retained.disabled).toBe(false);
    retained.click();
    expect(run.mock.calls.length).toBe(1);
  });

  it("rechecks eligibility and passes the current session before a pending render", async () => {
    const { element, sessions, run, request } = await mountActions();
    const button = () => element.querySelector<HTMLButtonElement>("button")!;

    sessions.patchRowLocal(sessionKey, { hasActiveRun: true });
    button().click();
    expect(run.mock.calls.length).toBe(0);
    await element.updateComplete;

    sessions.patchRowLocal(sessionKey, { hasActiveRun: false });
    await element.updateComplete;
    sessions.patchRowLocal(sessionKey, { archived: true });
    button().click();
    expect(run.mock.calls.length).toBe(0);
    await element.updateComplete;

    sessions.patchRowLocal(sessionKey, { archived: false });
    await element.updateComplete;
    sessions.patchRowLocal(sessionKey, { label: "Latest" });
    button().click();
    expect(run.mock.calls.length).toBe(1);
    const invocation = run.mock.calls[0]![0];
    expect(invocation.sessionKey).toBe(sessionKey);
    expect(invocation.session).toMatchObject({
      key: sessionKey,
      label: "Latest",
      hasActiveRun: false,
      archived: false,
    });
    await invocation.host.request("fixture.current-action");
    expect(request).toHaveBeenCalledWith("fixture.current-action", {});
    await element.updateComplete;

    element.remove();
    const retiredRequest = invocation.host.request("fixture.retired-action");
    expect(
      request.mock.calls.filter(([method]) => method === "fixture.retired-action"),
    ).toHaveLength(0);
    await expect(retiredRequest).rejects.toThrow("view has ended");
    await Promise.resolve();
    expect(invocation.signal.aborted).toBe(true);
  });
});
