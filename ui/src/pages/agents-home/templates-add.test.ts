/* @vitest-environment jsdom */

import { setImmediate as nextTurn } from "node:timers/promises";
import { createComponent } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { agentCreationRejection } from "../../lib/agents/creation.test-support.ts";
import "../../lib/toast-host.tsx";
import "../../lib/toast-view.tsx";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { takeCreatedComposer } from "../new-session/creation-composer-registry.ts";
import { TemplatesPage } from "../templates/page.tsx";
import {
  cleanupAgentsHomePageTest,
  createPage,
  setupAgentsHomePageTest,
  workflowOperator,
} from "./agents-home-page.test-helpers.ts";
import { addTemplateAgent } from "./templates-add-agent.ts";
import { createAddSurface, createDetail } from "./templates-catalog.test-helpers.ts";

beforeEach(setupAgentsHomePageTest);
afterEach(cleanupAgentsHomePageTest);

type Requests = ReturnType<typeof createAddSurface>["request"];
const calls = (request: Requests, method: string) =>
  request.mock.calls.filter(([called]) => called === method);
const source = {
  packageName: workflowOperator.packageName,
  version: workflowOperator.latestVersion,
};
const chatAdd = { mode: "chat", source, agentId: "workflow-operator" };
const sessionKey = "agent:workflow-operator:team-room";

async function mountToastHost() {
  const toast = document.createElement("openclaw-toast-host");
  document.body.append(toast);
  await toast.updateComplete;
  return toast;
}

async function prepareDeferredAdd(surface: "card" | "detail") {
  const toast = await mountToastHost();
  const fixture = createAddSurface(surface, { templatesEnabled: true });
  const { find, addSelector, request, publishEvent } = fixture;
  const original = request.getMockImplementation()!;
  const apply = createDeferredCore<unknown>();
  request.mockImplementation((method, params, options) => {
    if (method === "templates.add.apply") {
      options?.onSent?.("add-request");
      return apply.promise;
    }
    return original(method, params, options);
  });
  function progress(
    stage: "agent-admitted" | "agent-ready",
    saved = { agentId: "workflow-operator", sessionKey },
  ) {
    publishEvent(
      gatewayEventFrame("templates.add.progress", { requestId: "add-request", stage, ...saved }),
    );
  }
  await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
  return { ...fixture, toast, apply, progress };
}

describe("Template Add", () => {
  it.each(["resolved", "failed", "disconnected"] as const)(
    "opens card chat immediately while the release identity is still loading: %s",
    async (outcome) => {
      const toast = await mountToastHost();
      const { find, request, navigate, context, setPhase, setTemplatesEnabled, addSelector } =
        createAddSurface("card", { templatesEnabled: false });
      const original = request.getMockImplementation()!;
      const detail = createDeferredCore<unknown>();
      request.mockImplementation((method, params, options) =>
        method === "templates.catalog.detail" ? detail.promise : original(method, params, options),
      );
      setTemplatesEnabled(true);
      await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
      find(addSelector)!.click();
      find(addSelector)!.click();
      expect(navigate).toHaveBeenCalledWith("chat", expect.anything());
      expect(context.chatSubmissions.creation?.admitted).toBe(false);
      expect(calls(request, "templates.catalog.detail")).toHaveLength(1);
      expect(calls(request, "templates.add.apply")).toHaveLength(0);
      if (outcome === "disconnected") {
        setPhase("reconnecting");
        flush();
        setPhase("connected");
      }
      if (outcome === "failed") {
        detail.reject(new Error("Release unavailable"));
        await waitForSolid(() => expect(toast.textContent).toContain("Release unavailable"));
        expect(find("[role=alert]")).toBeNull();
        expect(context.chatSubmissions.creating).toBe(false);
      } else {
        const response = (await original("templates.catalog.detail", {})) as {
          detail: Record<string, unknown>;
        };
        detail.resolve({ detail: { ...response.detail, agentId: "declared-agent" } });
        await nextTurn();
        await waitForSolid(() =>
          expect(calls(request, "templates.add.apply")).toHaveLength(
            outcome === "resolved" ? 1 : 0,
          ),
        );
        if (outcome === "resolved") {
          expect(calls(request, "templates.add.apply")[0]![1]).toEqual({
            ...chatAdd,
            agentId: "declared-agent",
          });
        }
      }
      expect(calls(request, "templates.add.plan")).toHaveLength(0);
    },
  );

  it.each(["card", "detail", "modal"] as const)(
    "sends one plan-free %s Add from same-task clicks and opens pending chat before setup settles",
    async (surface) => {
      const apply = createDeferredCore();
      const { find, request, navigate, context, addSelector } = createAddSurface(surface, {
        templatesEnabled: true,
        applyWait: apply.promise,
      });
      await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
      const button = find(addSelector)!;
      button.click();
      button.click();
      await waitForSolid(() => expect(calls(request, "templates.add.apply")).toHaveLength(1));
      expect(calls(request, "templates.add.apply")[0]![1]).toEqual(chatAdd);
      expect(calls(request, "templates.add.plan")).toHaveLength(0);
      expect(find(".templates-add-consent")).toBeNull();
      expect(navigate).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ pathname: "/chat/workflow-operator" }),
      );
      expect(context.agents.state.pendingAgent).toMatchObject({
        id: "workflow-operator",
        name: "Workflow Operator",
      });
      expect(context.chatSubmissions.creation).toEqual({ sessionKey, admitted: false });
      await waitForSolid(() => expect(context.chatSubmissions.readCreate()).toBeDefined());
      const composer = context.chatSubmissions.readCreate()!.composer!;
      composer.setMessage("Keep this draft while the Template is added");
      button.click();
      expect(calls(request, "templates.add.apply")).toHaveLength(1);
      if (surface === "card") {
        expect(calls(request, "templates.catalog.detail")).toHaveLength(1);
        expect(navigate).not.toHaveBeenCalledWith("templates", expect.anything());
      }
      apply.resolve();
      await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
      expect(context.agents.state.pendingAgent).toBeUndefined();
      const transfer = takeCreatedComposer(context, sessionKey, context.gateway.snapshot.client);
      expect(transfer?.draft).toBe("Keep this draft while the Template is added");
      transfer?.complete();
      expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(1);
    },
  );

  it.each(["card", "detail"] as const)(
    "returns a rolled-back %s Add to the catalog with one toast and no agent or chat",
    async (surface) => {
      const { find, request, context, replace, addSelector, toast, apply, progress } =
        await prepareDeferredAdd(surface);
      const origin = context.router.getState().location;
      find(addSelector)!.click();
      await waitForSolid(() => expect(context.chatSubmissions.readCreate()).toBeDefined());
      await waitForSolid(() => expect(calls(request, "templates.add.apply")).toHaveLength(1));
      progress("agent-admitted");
      expect(
        context.agents.state.agentsList?.agents.some((agent) => agent.id === "workflow-operator"),
      ).toBe(true);
      apply.reject(agentCreationRejection("ClawHub could not deliver this Template."));
      await waitForSolid(() =>
        expect(toast.textContent).toContain("ClawHub could not deliver this Template."),
      );
      expect(toast.toasts.map(({ options }) => options.severity)).toEqual(["error"]);
      expect(find("[role=alert]")).toBeNull();
      expect(replace).toHaveBeenCalledWith("templates", origin);
      expect(context.router.getState().location.pathname).toBe(origin.pathname);
      expect(context.agents.state.pendingAgent).toBeUndefined();
      expect(context.chatSubmissions.creating).toBe(false);
      expect(context.chatSubmissions.creationFor(sessionKey)).toBeUndefined();
      expect(
        takeCreatedComposer(context, sessionKey, context.gateway.snapshot.client),
      ).toBeUndefined();
      await waitForSolid(() =>
        expect(
          context.agents.state.agentsList?.agents.some((agent) => agent.id === "workflow-operator"),
        ).toBe(false),
      );
      expect(find(addSelector)).toHaveProperty("disabled", false);
      expect(calls(request, "templates.add.apply")).toHaveLength(1);
    },
  );

  it.each(["featured", "productivity"])(
    "shows one toast for a rejected Add in %s without disabling either card",
    async (shelf) => {
      const toast = await mountToastHost();
      const { page, request, setTemplatesEnabled } = createPage({ templatesEnabled: false });
      const original = request.getMockImplementation()!;
      request.mockImplementation((method, params, options) => {
        if (
          method === "templates.catalog.search" &&
          params &&
          typeof params === "object" &&
          "overview" in params
        ) {
          return Promise.resolve({
            overview: {
              featured: [workflowOperator],
              sections: [{ category: "productivity", entries: [workflowOperator] }],
            },
          });
        }
        if (method === "templates.add.apply") {
          return Promise.reject(agentCreationRejection("ClawHub could not deliver this Template."));
        }
        return original(method, params, options);
      });
      setTemplatesEnabled(true);
      const buttons = () => page.querySelectorAll<HTMLButtonElement>(".agents-home__template-add");
      const shelfSelector =
        shelf === "featured"
          ? "[data-templates-featured]"
          : "[data-templates-category=productivity]";
      await waitForSolid(() => expect(buttons()).toHaveLength(2));
      page.querySelector<HTMLButtonElement>(`${shelfSelector} .agents-home__template-add`)!.click();
      await waitForSolid(() =>
        expect(toast.textContent).toContain("ClawHub could not deliver this Template."),
      );
      expect(toast.toasts).toHaveLength(1);
      expect(page.querySelector("[role=alert]")).toBeNull();
      expect(Array.from(buttons(), (button) => button.disabled)).toEqual([false, false]);
      expect(calls(request, "templates.add.apply").map(([, params]) => params)).toEqual([chatAdd]);
    },
  );

  it.each(["error", "early", "late", "new visit", "new Gateway"])(
    "remounts after Add: %s",
    async (timing) => {
      const toast = await mountToastHost();
      const { request, context, wrapper, unmountPage, page, setRecoveryScope } = createPage({
        templatesEnabled: true,
        riskConsentRequired: timing !== "error",
      });
      await waitForSolid(() => expect(page.querySelector("[data-templates-entry]")).not.toBeNull());
      if (timing === "late") {
        unmountPage();
      }
      if (timing === "error") {
        const original = request.getMockImplementation()!;
        request.mockImplementation((method, params, options) =>
          method === "templates.add.apply"
            ? Promise.reject(agentCreationRejection("ClawHub could not deliver this Template."))
            : original(method, params, options),
        );
      }
      await addTemplateAgent(
        context,
        { entry: workflowOperator, source, agentId: "workflow-operator" },
        false,
      );
      if (timing !== "late") {
        unmountPage();
      }
      if (timing === "new visit") {
        context.navigate("chat", { pathname: "/chat" });
        context.navigate("templates", { pathname: "/templates" });
      } else if (timing === "new Gateway") {
        setRecoveryScope("another-gateway-identity");
      }
      const openCatalog = () => {
        const view = mountSolid(
          () =>
            createComponent(TemplatesPage, {
              routeData: {
                basePath: "",
                location: { pathname: "/templates", search: "", hash: "" },
              },
            }),
          { wrapper },
        );
        onTestFinished(view.unmount);
        return view;
      };
      const reopened = openCatalog().container;
      if (timing === "early" || timing === "late") {
        await waitForSolid(() =>
          expect(reopened.querySelector(".templates-trust-warning")).not.toBeNull(),
        );
        expect(
          reopened.querySelector(".templates-add-consent__actions .btn.primary")?.textContent,
        ).toContain("Add anyway");
      } else {
        await waitForSolid(() =>
          expect(reopened.querySelector("[data-templates-entry]")).toBeTruthy(),
        );
        expect(reopened.querySelector("[role=alert]")).toBeNull();
        expect(reopened.querySelector(".templates-add-consent")).toBeNull();
      }
      expect(calls(request, "templates.add.apply").map(([, params]) => params)).toEqual([chatAdd]);
      expect(toast.toasts.map(({ options }) => options.message)).toEqual(
        timing === "error" ? ["ClawHub could not deliver this Template."] : [],
      );
    },
  );

  it.each(["card", "detail", "modal"] as const)(
    "returns a flagged %s release for the user's decision and applies once on duplicate confirmation",
    async (surface) => {
      const { find, request, navigate, replace, context, addSelector } = createAddSurface(surface, {
        templatesEnabled: true,
        riskConsentRequired: true,
      });
      await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
      const origin = context.router.getState().location;
      find(addSelector)!.click();
      await waitForSolid(() => expect(find(".templates-trust-warning")).not.toBeNull());
      expect(calls(request, "templates.add.apply").map(([, params]) => params)).toEqual([chatAdd]);
      expect(replace).toHaveBeenCalledWith("templates", origin);
      expect(context.chatSubmissions.creating).toBe(false);
      expect(context.agents.state.pendingAgent).toBeUndefined();
      const confirm = find(".templates-add-consent__actions .btn.primary")!;
      confirm.click();
      confirm.click();
      await waitForSolid(() => expect(calls(request, "templates.add.apply")).toHaveLength(2));
      expect(calls(request, "templates.add.apply")[1]![1]).toEqual({
        ...chatAdd,
        acknowledgeClawHubRisk: true,
      });
      await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
      expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(2);
      expect(calls(request, "templates.add.apply")).toHaveLength(2);
    },
  );

  it("isolates a successor pending chat from a disconnected Add's late result", async () => {
    const { find, request, navigate, context, setPhase } = createDetail({ templatesEnabled: true });
    await waitForSolid(() =>
      expect(find("[data-templates-confirm] button")).toHaveProperty("disabled", false),
    );
    const original = request.getMockImplementation()!;
    const oldApply = createDeferredCore<unknown>();
    const newApply = createDeferredCore<unknown>();
    let applications = 0;
    request.mockImplementation((method, params, options) => {
      if (method === "templates.add.apply") {
        return applications++ === 0 ? oldApply.promise : newApply.promise;
      }
      return original(method, params, options);
    });
    find("[data-templates-confirm] button")!.click();
    const oldCreation = context.chatSubmissions.creation;
    setPhase("reconnecting");
    flush();
    setPhase("connected");
    await waitForSolid(() =>
      expect(find("[data-templates-confirm] button")).toHaveProperty("disabled", false),
    );
    find("[data-templates-confirm] button")!.click();
    const successor = context.chatSubmissions.creation;
    expect(successor).not.toBe(oldCreation);
    oldApply.resolve({
      agentId: "workflow-operator",
      sessionKey: "agent:workflow-operator:team-room",
      status: "complete",
      readiness: { ready: true },
    });
    await nextTurn();
    expect(context.chatSubmissions.creation).toBe(successor);
    expect(successor?.admitted).toBe(false);
    expect(context.agents.state.pendingAgent?.id).toBe("workflow-operator");
    expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(2);
    newApply.resolve({
      agentId: "workflow-operator",
      sessionKey: "agent:workflow-operator:team-room",
      status: "complete",
      readiness: { ready: true },
    });
    await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
    expect(successor?.admitted).toBe(true);
    expect(applications).toBe(2);
  });

  it("opens the created chat without waiting for a roster refresh", async () => {
    const { find, request, navigate, context } = createDetail({ templatesEnabled: true });
    await waitForSolid(() =>
      expect(find("[data-templates-confirm] button")).toHaveProperty("disabled", false),
    );
    const original = request.getMockImplementation()!;
    request.mockImplementation((method, params, options) => {
      if (method === "agents.list") {
        throw new Error("Roster unavailable");
      }
      return original(method, params, options);
    });
    find("[data-templates-confirm] button")!.click();
    expect(navigate).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/workflow-operator" }),
    );
    await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
    expect(context.agentSelection.state.selectedId).toBe("workflow-operator");
    expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(
      1,
    );
  });

  it.each(["agent-kept", "request-lost"] as const)(
    "reports an Add that did not roll back and preserves only an admitted chat: %s",
    async (stage) => {
      const { find, request, context, replace, addSelector, toast, apply, progress } =
        await prepareDeferredAdd("detail");
      const origin = context.router.getState().location;
      find(addSelector)!.click();
      await waitForSolid(() => expect(context.chatSubmissions.readCreate()).toBeDefined());
      const composer = context.chatSubmissions.readCreate()!.composer!;
      composer.setMessage("My next step");
      if (stage === "agent-kept") {
        progress("agent-ready");
        expect(context.chatSubmissions.creating).toBe(false);
        apply.resolve({
          agentId: "workflow-operator",
          sessionKey,
          status: "partial",
          agentRetained: true,
          readiness: { ready: false },
          error: { code: "SETUP_FAILED", message: "Dependency setup failed" },
        });
      } else {
        apply.reject(new Error("Dependency setup failed"));
      }
      await waitForSolid(() => expect(toast.textContent).toContain("Dependency setup failed"));
      const severity = toast.toasts.find(
        (entry) => entry.options.message === "Dependency setup failed",
      )?.options.severity;
      expect(context.agents.state.pendingAgent).toBeUndefined();
      expect(context.chatSubmissions.creating).toBe(false);
      expect(find("[role=alert]")).toBeNull();
      if (stage === "agent-kept") {
        expect(replace).not.toHaveBeenCalled();
        expect(context.router.getState().location.pathname).toBe("/chat/workflow-operator");
        const transfer = takeCreatedComposer(context, sessionKey, context.gateway.snapshot.client);
        expect(transfer?.draft).toBe("My next step");
        transfer?.complete();
        expect(severity).toBe("warning");
      } else {
        expect(replace).toHaveBeenCalledWith("templates", origin);
        expect(context.router.getState().location.pathname).toBe(origin.pathname);
        expect(severity).toBe("error");
      }
      expect(calls(request, "templates.add.apply")).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "keeps retained setup recoverable and notifies only away from the chat (away=%s)",
    async (away) => {
      const message = "Template setup was interrupted.";
      const { find, request, context, addSelector, toast, apply, progress } =
        await prepareDeferredAdd("detail");
      find(addSelector)!.click();
      const composer = context.chatSubmissions.readCreate()!.composer!;
      const saved = {
        agentId: "workflow-operator-2",
        sessionKey: "agent:workflow-operator-2:team-room",
      };
      progress("agent-admitted", saved);
      if (away) {
        context.navigate("templates", { pathname: "/templates" });
      }
      const destination = context.router.getState().location.pathname;
      apply.resolve({
        ...saved,
        status: "partial",
        agentRetained: true,
        initializationPending: true,
        readiness: { ready: false },
        error: { code: "SETUP_FAILED", message },
      });
      await waitForSolid(() =>
        expect(composer.recovery).toMatchObject({
          label: "Retry setup",
          pending: false,
        }),
      );
      expect(composer.acceptedSessionKey).toBe(saved.sessionKey);
      const notices = toast.toasts.filter((entry) => entry.options.message === message);
      expect(notices).toHaveLength(away ? 1 : 0);
      if (away) {
        expect(notices[0]?.options.severity).toBe("warning");
        expect(notices[0]?.options.durationMs).toBeUndefined();
      }
      expect(context.router.getState().location.pathname).toBe(destination);
      expect(calls(request, "templates.add.apply")).toHaveLength(1);
    },
  );

  it("retains the selected Template on revalidation and clears it when the package changes", async () => {
    const { detail, request, setPackageName } = createDetail({ templatesEnabled: true });

    await vi.waitFor(() =>
      expect(detail.querySelector(".plugin-capabilities")?.textContent).toContain(
        "@openclaw/research",
      ),
    );
    const selected = detail.querySelector(".plugin-capabilities");
    const details = request.mock.calls.filter(([method]) => method === "templates.catalog.detail");
    setPackageName(workflowOperator.packageName);
    await waitForSolid(() => {
      expect(detail.querySelector(".plugin-capabilities")).toBe(selected);
      expect(
        request.mock.calls.filter(([method]) => method === "templates.catalog.detail"),
      ).toEqual(details);
    });
    setPackageName("@openclaw/another-template");

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("templates.catalog.detail", {
        packageName: "@openclaw/another-template",
      }),
    );
    await vi.waitFor(() => expect(detail.querySelector(".plugin-capabilities")).toBeNull());
    expect(detail.querySelector<HTMLButtonElement>("[data-templates-confirm] button")).toBeNull();
  });

  it("keeps an admitted Add app-owned across package route changes without stealing navigation", async () => {
    const apply = createDeferredCore();
    const { find, request, navigate, replace, context, setPackageName } = createDetail({
      templatesEnabled: true,
      applyWait: apply.promise,
    });
    await waitForSolid(() =>
      expect(find("[data-templates-confirm] button")).toHaveProperty("disabled", false),
    );
    find("[data-templates-confirm] button")!.click();
    expect(navigate).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/workflow-operator" }),
    );
    setPackageName("@openclaw/another-template");
    await waitForSolid(() => expect(find(".plugin-capabilities")).toBeNull());
    setPackageName(workflowOperator.packageName);
    await waitForSolid(() => expect(find(".plugin-capabilities")).not.toBeNull());
    expect(find("[data-templates-confirm] button")).toHaveProperty("disabled", true);
    const location = context.router.getState().location;
    apply.resolve();
    await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
    expect(context.agents.state.pendingAgent).toBeUndefined();
    expect(context.router.getState().location).toBe(location);
    expect(replace).not.toHaveBeenCalled();
    expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(1);
    expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(
      1,
    );
  });

  it("keeps dismissed consent closed when the catalog remounts on the same visit", async () => {
    const { find, request, setTemplatesEnabled, addSelector } = createAddSurface("card", {
      templatesEnabled: true,
      riskConsentRequired: true,
    });
    await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
    find(addSelector)!.click();
    await waitForSolid(() => expect(find(".templates-trust-warning")).not.toBeNull());
    find(".templates-add-consent__actions .btn")!.click();
    await waitForSolid(() => expect(find(addSelector)).toHaveProperty("disabled", false));
    setTemplatesEnabled(false);
    flush();
    expect(find(addSelector)).toBeNull();
    setTemplatesEnabled(true);
    await waitForSolid(() =>
      expect(find(addSelector) ?? find(".templates-trust-warning")).not.toBeNull(),
    );
    expect(find(".templates-trust-warning")).toBeNull();
    expect(find(addSelector)).toHaveProperty("disabled", false);
    expect(calls(request, "templates.add.apply")).toHaveLength(1);
    find(addSelector)!.click();
    await waitForSolid(() => expect(find(".templates-trust-warning")).not.toBeNull());
    expect(calls(request, "templates.add.apply").map(([, params]) => params)).toEqual([
      chatAdd,
      chatAdd,
    ]);
  });

  it("asks again after a cancelled ClawHub trust warning", async () => {
    const { detail, request, navigate } = createDetail({
      templatesEnabled: true,
      riskConsentRequired: true,
      clawHubTrustWarning: "Review this release before adding it.",
    });
    const add = () => detail.querySelector<HTMLButtonElement>("[data-templates-confirm] button");
    await vi.waitFor(() => expect(add()?.disabled).toBe(false));
    add()?.click();
    await vi.waitFor(() =>
      expect(detail.querySelector(".templates-trust-warning")?.textContent).toContain(
        "Review this release before adding it.",
      ),
    );

    detail.querySelector<HTMLButtonElement>(".templates-add-consent__actions .btn")?.click();
    await vi.waitFor(() => expect(detail.querySelector(".templates-add-consent")).toBeNull());
    add()?.click();
    await vi.waitFor(() => expect(detail.querySelector(".templates-trust-warning")).not.toBeNull());
    expect(calls(request, "templates.add.apply").map(([, params]) => params)).toEqual([
      chatAdd,
      chatAdd,
    ]);

    detail
      .querySelector<HTMLButtonElement>(".templates-add-consent__actions .btn.primary")
      ?.click();
    await vi.waitFor(() => expect(calls(request, "templates.add.apply")).toHaveLength(3));
    expect(calls(request, "templates.add.apply")[2]![1]).toEqual({
      ...chatAdd,
      acknowledgeClawHubRisk: true,
    });
    expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(3);
  });
});
