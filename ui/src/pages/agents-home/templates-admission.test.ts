/* @vitest-environment jsdom */
import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { takeCreatedComposer } from "../new-session/creation-composer-registry.ts";
import { CreationComposer as CreationComposerView } from "../new-session/creation-composer-render.tsx";
import {
  cleanupAgentsHomePageTest,
  createPage,
  setupAgentsHomePageTest,
  workflowOperator,
} from "./agents-home-page.test-helpers.ts";
import { addTemplateAgent } from "./templates-add-agent.ts";
beforeEach(setupAgentsHomePageTest);
afterEach(cleanupAgentsHomePageTest);

const source = {
  packageName: workflowOperator.packageName,
  version: workflowOperator.latestVersion,
};
/** What the catalog hands over: the card, its release, and the Template's own agent. */
const template = {
  entry: workflowOperator,
  source,
  agentId: "workflow-operator",
  agentName: "Workflow Operator",
};

/** A catalog page is never shown before the roster that names the main session. */
function createLoadedPage(options: Parameters<typeof createPage>[0]) {
  const page = createPage(options);
  return waitForSolid(() => expect(page.context.agents.state.agentsList).not.toBeNull()).then(
    () => page,
  );
}

it.each([
  "complete",
  "running",
  "failed",
  "rolled-back",
  "unknown",
  "scope-changed",
  "navigated-away",
] as const)(
  "observes the admitted Add without replay after a lost response: %s",
  async (outcome) => {
    const { request, context, publishEvent, setPhase, setRecoveryScope } = await createLoadedPage({
      templatesEnabled: true,
    });
    const first = createDeferredCore<unknown>();
    const saved = { agentId: "treg-sdr", sessionKey: "agent:treg-sdr:team-room" };
    const complete = { ...saved, status: "complete", readiness: { ready: true } };
    const original = request.getMockImplementation()!;
    const applies = vi.fn(() => first.promise);
    const status = vi.fn().mockResolvedValue({ status: "settled", result: complete });
    if (outcome === "running" || outcome === "unknown") {
      status.mockResolvedValueOnce({ status: outcome });
    } else if (outcome === "rolled-back") {
      status.mockResolvedValueOnce({
        status: "rejected",
        error: { code: "UNAVAILABLE", message: "The template workspace could not be written" },
      });
    } else if (outcome === "failed") {
      status.mockResolvedValueOnce({
        status: "settled",
        result: {
          ...saved,
          status: "partial",
          agentRetained: true,
          initializationPending: true,
          error: { code: "template_opening_failed", message: "Required automation missing" },
        },
      });
    }
    request.mockImplementation((method, params, options) => {
      if (method === "templates.add.apply") {
        options?.onSent?.("add-one");
        return applies();
      }
      return method === "templates.add.status" ? status(params) : original(method, params, options);
    });
    const applying = addTemplateAgent(
      context,
      {
        ...template,
        agentId: "sdr",
        resolveAgent: async () => ({ agentId: saved.agentId }),
      },
      false,
    );
    const composer = context.chatSubmissions.readCreate()!.composer!;
    composer.setMessage("Draft waiting for setup");
    await waitForSolid(() => expect(applies).toHaveBeenCalledTimes(1));
    expect(context.router.getState().location.pathname).toBe("/chat/sdr");
    if (outcome === "navigated-away") {
      context.navigate("templates", { pathname: "/templates" });
    }
    publishEvent({
      type: "event",
      event: "templates.add.progress",
      payload: { ...saved, requestId: "add-one", stage: "agent-admitted" },
    });
    setPhase("reconnecting");
    first.reject(new Error("Connection closed"));
    await Promise.resolve();
    expect(status).not.toHaveBeenCalled();
    if (outcome === "scope-changed") {
      setRecoveryScope("another-principal");
    }
    if (outcome === "running") {
      vi.useFakeTimers();
    }
    Object.assign(context.gateway.snapshot, { client: createTestGatewayClient(request) });
    setPhase("connected");
    if (outcome === "scope-changed") {
      await applying;
      expect(status).not.toHaveBeenCalled();
      expect(composer.canRecover()).toBe(false);
      return;
    }
    await waitForSolid(() =>
      expect(status).toHaveBeenCalledWith({ requestId: "add-one", agentId: saved.agentId }),
    );
    if (outcome === "rolled-back") {
      await applying;
      expect(context.router.getState().location.pathname).toBe("/templates");
      expect(composer.canRecover()).toBe(false);
      expect(applies).toHaveBeenCalledTimes(1);
      return;
    }
    expect(context.router.getState().location.pathname).toBe(
      outcome === "navigated-away" ? "/templates" : "/chat/treg-sdr",
    );
    if (outcome === "running" || outcome === "unknown" || outcome === "failed") {
      const view = mountSolid(() =>
        createComponent(CreationComposerView, { composer, onOpenImage: () => {} }),
      );
      onTestFinished(view.unmount);
      if (outcome === "failed") {
        await applying;
        expect(view.getByRole("alert").textContent).toContain("Required automation missing");
        applies.mockResolvedValueOnce(complete);
        view.getByRole("button", { name: "Retry setup" }).click();
        expect(
          request.mock.calls.filter(([m]) => m === "templates.add.apply")[1]?.[1],
        ).toMatchObject({ agentId: saved.agentId, resume: true });
      } else {
        expect(view.queryByRole("button", { name: "Retry setup" })).toBeNull();
        expect(composer.canAdopt()).toBe(false);
        if (outcome === "unknown") {
          expect(
            view.getByText(
              "OpenClaw couldn’t confirm whether setup finished. Select Check setup status to look for the result without running setup again.",
            ),
          ).toBeTruthy();
          view.getByRole("button", { name: "Check setup status" }).click();
        } else {
          expect(
            view.getByText(/Setup is still running/).closest('[role="status"]'),
          ).not.toBeNull();
          await vi.advanceTimersByTimeAsync(2_000);
        }
      }
    }
    await waitForSolid(() => expect(composer.canAdopt()).toBe(true));
    await applying;
    expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined();
    expect(composer.message).toBe("Draft waiting for setup");
    expect(applies).toHaveBeenCalledTimes(outcome === "failed" ? 2 : 1);
    expect(
      request.mock.calls.filter(([m]) => ["sessions.create", "chat.send", "cron.add"].includes(m)),
    ).toHaveLength(0);
  },
);

it.each(["ready", "initialization-failed"] as const)(
  "retains buffered input after durable admission until initialization: %s",
  async (outcome) => {
    const { request, context, replace, publishEvent } = await createLoadedPage({
      templatesEnabled: true,
    });
    const original = request.getMockImplementation()!;
    const apply = createDeferredCore<unknown>();
    request.mockImplementation((method, params, options) => {
      if (method === "templates.add.apply") {
        options?.onSent?.("durable-add");
        return apply.promise;
      }
      return original(method, params, options);
    });
    const applying = addTemplateAgent(context, template, false);
    const composer = context.chatSubmissions.readCreate()!.composer!;
    composer.setMessage("Buffered follow-up");
    expect(composer.enqueue()).toBe(true);
    composer.setMessage("Still editing");
    const saved = {
      requestId: "durable-add",
      agentId: "workflow-operator",
      sessionKey: "agent:workflow-operator:team-room",
    };
    publishEvent({
      type: "event",
      event: "templates.add.progress",
      payload: { ...saved, stage: "agent-admitted" },
    });
    expect(context.agents.state.pendingAgent).toBeUndefined();
    expect(context.agents.state.agentsList?.agents.some((row) => row.id === saved.agentId)).toBe(
      true,
    );
    expect(context.chatSubmissions.creation?.admitted).toBe(false);
    expect(
      takeCreatedComposer(context, saved.sessionKey, context.gateway.snapshot.client),
    ).toBeUndefined();
    expect(composer.message).toBe("Still editing");
    expect(composer.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
    expect(
      request.mock.calls.find(([method]) => method === "templates.add.apply")?.[1],
    ).toHaveProperty("agentId", saved.agentId);
    if (outcome === "ready") {
      publishEvent({
        type: "event",
        event: "templates.add.progress",
        payload: { ...saved, stage: "agent-ready" },
      });
      expect(context.chatSubmissions.creationFor(saved.sessionKey)?.admitted).toBe(true);
      expect(context.chatSubmissions.readCreateComposer(saved.sessionKey)).toBe(composer);
      expect(composer.canAdopt()).toBe(false);
      apply.resolve({ ...saved, status: "complete", readiness: { ready: true } });
      await applying;
      expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined();
      const transfer = takeCreatedComposer(
        context,
        saved.sessionKey,
        context.gateway.snapshot.client,
      );
      expect(transfer?.draft).toBe("Still editing");
      expect(transfer?.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
      transfer?.complete();
    } else {
      apply.resolve({
        ...saved,
        status: "partial",
        agentRetained: true,
        initializationPending: true,
        readiness: { ready: false },
        error: { code: "verification_failed", message: "Template verification failed" },
      });
      await waitForSolid(() => expect(composer.error).toContain("Template verification failed"));
      expect(context.chatSubmissions.readCreate()?.composer).toBe(composer);
      expect(composer.canDisplay()).toBe(true);
      expect(composer.message).toBe("Still editing");
      expect(composer.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
      expect(
        takeCreatedComposer(context, saved.sessionKey, context.gateway.snapshot.client),
      ).toBeUndefined();
    }
    await applying;
    expect(replace).not.toHaveBeenCalled();
    expect(context.router.getState().location.pathname).toBe("/chat/workflow-operator");
    expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
    expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(
      1,
    );
  },
);

it.each([false, true])(
  "retries retained Template setup in the same chat and composer (reconnect=%s)",
  async (reconnect) => {
    const { request, context, navigate, replace, publishEvent, setPhase } = await createLoadedPage({
      templatesEnabled: true,
      riskConsentRequired: true,
    });
    const original = request.getMockImplementation()!;
    const first = createDeferredCore<unknown>();
    const second = createDeferredCore<unknown>();
    let attempts = 0;
    request.mockImplementation((method, params, options) => {
      if (method === "templates.add.apply") {
        attempts += 1;
        options?.onSent?.(attempts === 1 ? "partial-setup" : "retry-setup");
        return attempts === 1 ? first.promise : second.promise;
      }
      return original(method, params, options);
    });
    // Consent was already given at the catalog seam; retry must reuse it, not re-add.
    const applying = addTemplateAgent(context, template, true);
    const creation = context.chatSubmissions.creation;
    const composer = context.chatSubmissions.readCreate()!.composer!;
    composer.setMessage("Buffered follow-up");
    expect(composer.enqueue()).toBe(true);
    composer.setMessage("Draft before setup failed");
    const view = mountSolid(() =>
      createComponent(CreationComposerView, { composer, onOpenImage: () => {} }),
    );
    onTestFinished(view.unmount);
    const saved = {
      agentId: "workflow-operator",
      sessionKey: "agent:workflow-operator:team-room",
    };
    first.resolve({
      ...saved,
      status: "partial",
      agentRetained: true,
      initializationPending: true,
      readiness: { ready: false },
      error: { code: "verification_failed", message: "Template verification failed" },
    });
    await applying;
    expect(attempts).toBe(1);
    await waitForSolid(() =>
      expect(view.getByRole("button", { name: "Retry setup" })).toBeDefined(),
    );
    // Editing the retained draft must not erase the recovery action.
    composer.setMessage("Draft edited after setup failed");
    await waitForSolid(() =>
      expect(view.getByRole("button", { name: "Retry setup" })).toHaveProperty("disabled", false),
    );
    if (reconnect) {
      setPhase("reconnecting");
      view.getByRole("button", { name: "Retry setup" }).click();
      expect(attempts).toBe(1);
      Object.assign(context.gateway.snapshot, { client: createTestGatewayClient(request) });
      setPhase("connected");
      await waitForSolid(() => expect(context.agents.state.agentsList).not.toBeNull());
      expect(composer.canDisplay()).toBe(true);
    }
    const retry = view.getByRole("button", { name: "Retry setup" });
    retry.click();
    retry.click();
    expect(attempts).toBe(2);
    expect(context.chatSubmissions.creation).toBe(creation);
    expect(context.chatSubmissions.readCreate()?.composer).toBe(composer);
    expect(composer.acceptedSessionKey).toBe(saved.sessionKey);
    expect(composer.canAdopt()).toBe(false);
    await waitForSolid(() =>
      expect(view.getByRole("button", { name: "Retry setup" })).toHaveProperty("disabled", true),
    );
    const applies = request.mock.calls.filter(([method]) => method === "templates.add.apply");
    expect(applies).toHaveLength(2);
    expect(applies[1]?.[1]).toEqual({
      mode: "chat",
      agentId: saved.agentId,
      resume: true,
      source,
      acknowledgeClawHubRisk: true,
    });
    expect(request.mock.calls.filter(([method]) => method === "templates.add.plan")).toHaveLength(
      0,
    );
    expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
    expect(request.mock.calls.filter(([method]) => method === "sessions.create")).toHaveLength(0);
    publishEvent({
      type: "event",
      event: "templates.add.progress",
      payload: { ...saved, requestId: "retry-setup", stage: "agent-ready" },
    });
    expect(context.chatSubmissions.readCreateComposer(saved.sessionKey)).toBe(composer);
    expect(composer.canAdopt()).toBe(false);
    second.resolve({ ...saved, status: "complete", readiness: { ready: true } });
    await waitForSolid(() =>
      expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined(),
    );
    const transfer = takeCreatedComposer(
      context,
      saved.sessionKey,
      context.gateway.snapshot.client,
    );
    expect(transfer?.draft).toBe("Draft edited after setup failed");
    expect(transfer?.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
    transfer?.complete();
    expect(context.router.getState().location.pathname).toBe("/chat/workflow-operator");
    expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(1);
    expect(replace).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(
      2,
    );
    expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
  },
);

it("explains a restart-required save and resumes the same chat without a duplicate agent", async () => {
  const { request, context } = await createLoadedPage({ templatesEnabled: true });
  const original = request.getMockImplementation()!;
  const first = createDeferredCore<unknown>();
  const second = createDeferredCore<unknown>();
  let attempts = 0;
  request.mockImplementation((method, params, options) => {
    if (method === "templates.add.apply") {
      attempts += 1;
      options?.onSent?.(attempts === 1 ? "restart-required" : "restart-retry");
      return attempts === 1 ? first.promise : second.promise;
    }
    return original(method, params, options);
  });
  const applying = addTemplateAgent(context, template, false);
  const creation = context.chatSubmissions.creation;
  const composer = context.chatSubmissions.readCreate()!.composer!;
  const view = mountSolid(() =>
    createComponent(CreationComposerView, { composer, onOpenImage: () => {} }),
  );
  onTestFinished(view.unmount);

  first.resolve({
    agentId: template.agentId,
    sessionKey: "agent:workflow-operator:team-room",
    status: "partial",
    agentRetained: true,
    initializationPending: true,
    readiness: { ready: false },
    error: {
      code: "agent_runtime_recovery_required",
      message: "The Gateway published the agent but requires a recovery restart.",
    },
  });
  await applying;
  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "Workflow Operator was saved. The Gateway is restarting to finish adding it. When it reconnects, select Retry setup.",
    ),
  );

  view.getByRole("button", { name: "Retry setup" }).click();
  expect(attempts).toBe(2);
  expect(context.chatSubmissions.creation).toBe(creation);
  expect(context.chatSubmissions.readCreate()?.composer).toBe(composer);
  expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")[1]?.[1]).toEqual(
    {
      mode: "chat",
      source,
      agentId: template.agentId,
      resume: true,
    },
  );
  expect(
    request.mock.calls.filter(([method]) => ["sessions.create", "chat.send"].includes(method)),
  ).toHaveLength(0);

  second.resolve({
    agentId: template.agentId,
    sessionKey: "agent:workflow-operator:team-room",
    status: "complete",
    readiness: { ready: true },
  });
  await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
  expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(2);
});

it.each([false, true])(
  "recovers Template A after creating B while A fails (live: %s)",
  async (live) => {
    const { request, context, navigate, publishEvent } = await createLoadedPage({
      templatesEnabled: true,
    });
    const original = request.getMockImplementation()!;
    const first = createDeferredCore<unknown>();
    const retry = createDeferredCore<unknown>();
    let attempts = 0;
    request.mockImplementation((method, params, options) => {
      if (method === "templates.add.apply") {
        attempts += 1;
        options?.onSent?.("cross-chat-" + attempts);
        if (attempts === 2) {
          return Promise.resolve({
            agentId: "second-agent",
            sessionKey: "agent:second-agent:team-room",
            status: "complete",
            readiness: { ready: true },
          });
        }
        return attempts === 1 ? first.promise : retry.promise;
      }
      return original(method, params, options);
    });
    const saved = { agentId: "workflow-operator", sessionKey: "agent:workflow-operator:team-room" };
    const applying = addTemplateAgent(context, template, false);
    const composer = context.chatSubmissions.readCreateComposer(saved.sessionKey)!;
    composer.setMessage("A buffered follow-up");
    expect(composer.enqueue()).toBe(true);
    composer.setMessage("A unfinished draft");
    publishEvent({
      type: "event",
      event: "templates.add.progress",
      payload: { ...saved, requestId: "cross-chat-1", stage: "agent-admitted" },
    });
    await waitForSolid(() => expect(context.agents.state.pendingAgent).toBeUndefined());
    if (live) {
      publishEvent({
        type: "event",
        event: "templates.add.progress",
        payload: { ...saved, requestId: "cross-chat-1", stage: "agent-ready" },
      });
    }
    await addTemplateAgent(
      context,
      { ...template, agentId: "second-agent", agentName: "Second agent" },
      false,
    );
    await waitForSolid(() =>
      expect(context.router.getState().location.pathname).toBe("/chat/second-agent"),
    );
    first.resolve({
      ...saved,
      status: "partial",
      agentRetained: true,
      initializationPending: true,
      readiness: { ready: false },
      error: { code: "verification_failed", message: "A setup failed" },
    });
    await applying;
    expect(context.router.getState().location.pathname).toBe("/chat/second-agent");
    expect(context.chatSubmissions.readCreateComposer(saved.sessionKey)).toBeUndefined();
    context.navigate("chat", { pathname: "/chat/workflow-operator" });
    await waitForSolid(() =>
      expect(context.router.getState().location.pathname).toBe("/chat/workflow-operator"),
    );
    const recovered = context.chatSubmissions.readCreateComposer(saved.sessionKey);
    expect(recovered).toBe(composer);
    expect(context.chatSubmissions.creationFor(saved.sessionKey)?.admitted).toBe(live);
    expect(recovered?.message).toBe("A unfinished draft");
    expect(recovered?.inputs.map((input) => input.text)).toEqual(["A buffered follow-up"]);
    const view = mountSolid(() =>
      createComponent(CreationComposerView, { composer: recovered!, onOpenImage: () => {} }),
    );
    onTestFinished(view.unmount);
    await waitForSolid(() =>
      expect(view.getByRole("button", { name: "Retry setup" })).toHaveProperty("disabled", false),
    );
    expect(attempts).toBe(2);
    if (live) {
      context.navigate("chat", { pathname: "/chat/second-agent" });
      expect(context.chatSubmissions.readSessionSetupComposer(saved.sessionKey)).toBe(composer);
    }
    view.getByRole("button", { name: "Retry setup" }).click();
    expect(attempts).toBe(3);
    const applies = request.mock.calls.filter(([method]) => method === "templates.add.apply");
    expect(applies[2]?.[1]).toEqual({ mode: "chat", source, agentId: saved.agentId, resume: true });
    retry.resolve({ ...saved, status: "complete", readiness: { ready: true } });
    await waitForSolid(() => expect(context.chatSubmissions.creating).toBe(false));
    expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined();
    const transfer = takeCreatedComposer(
      context,
      saved.sessionKey,
      context.gateway.snapshot.client,
    );
    expect(transfer?.draft).toBe("A unfinished draft");
    expect(transfer?.inputs.map((input) => input.text)).toEqual(["A buffered follow-up"]);
    transfer?.complete();
    expect(navigate.mock.calls.filter(([route]) => route === "chat")).toHaveLength(live ? 4 : 3);
    expect(
      request.mock.calls.filter(
        ([method]) => method === "chat.send" || method === "sessions.create",
      ),
    ).toHaveLength(0);
  },
);

it.each([false, true])(
  "retires settled partial routing with its Gateway scope (background=%s)",
  async (background) => {
    const { request, context, setPhase } = await createLoadedPage({ templatesEnabled: true });
    const original = request.getMockImplementation()!;
    const saved = { agentId: "workflow-operator", sessionKey: "agent:workflow-operator:team-room" };
    request.mockImplementation((method, params, options) =>
      method === "templates.add.apply"
        ? Promise.resolve({
            ...saved,
            status: "partial",
            agentRetained: true,
            initializationPending: true,
            error: { code: "verification_failed", message: "Template verification failed" },
          })
        : original(method, params, options),
    );
    await addTemplateAgent(context, template, false);
    const composer = context.chatSubmissions.readCreateFor(saved.sessionKey)!.composer!;
    composer.setMessage("Private retained draft");
    const retry = composer.recovery!.retry;
    const replacement = { sessionKey: "agent:another:team-room", admitted: false };
    const clearReplacement = background
      ? context.chatSubmissions.beginCreate({
          creation: replacement,
          message: null,
          canDisplay: () => true,
        })
      : undefined;
    expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeDefined();
    context.gateway.snapshot.hello!.auth!.recoveryScope = "other-principal";
    setPhase("connected");
    expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined();
    expect(context.chatSubmissions.readCreateFor(saved.sessionKey)).toBeUndefined();
    expect(composer.canRecover()).toBe(false);
    expect(composer.message).toBe("");
    expect(composer.recovery).toBeUndefined();
    expect(context.chatSubmissions.creation).toEqual(background ? replacement : undefined);
    clearReplacement?.();
    expect(context.chatSubmissions.creating).toBe(false);
    retry();
    expect(request.mock.calls.filter(([method]) => method === "templates.add.apply")).toHaveLength(
      1,
    );
    expect(
      request.mock.calls.filter(
        ([method]) => method === "chat.send" || method === "sessions.create",
      ),
    ).toHaveLength(0);
  },
);

it("asks for an id its roster does not use and retries the id the Gateway admitted", async () => {
  const { request, context, navigate } = await createLoadedPage({ templatesEnabled: true });
  const original = request.getMockImplementation()!;
  // Another client took harbor-2 first, so the Gateway chose the next unused id.
  const saved = { agentId: "harbor-3", sessionKey: "agent:harbor-3:team-room" };
  request.mockImplementation((method, params, options) =>
    method === "templates.add.apply"
      ? Promise.resolve({
          ...saved,
          status: "partial",
          agentRetained: true,
          initializationPending: true,
          readiness: { ready: false },
          error: { code: "template_setup_failed", message: "ClawHub is unavailable" },
        })
      : original(method, params, options),
  );
  // This Template's own agent id belongs to an agent already in the roster.
  await addTemplateAgent(context, { ...template, agentId: "harbor" }, false);
  expect(navigate).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ pathname: "/chat/harbor-2" }),
  );
  const applies = () => request.mock.calls.filter(([method]) => method === "templates.add.apply");
  expect(applies()[0]?.[1]).toEqual({ mode: "chat", source, agentId: "harbor-2" });
  const pendingChat = context.chatSubmissions.readCreateFor(saved.sessionKey)!;
  expect(pendingChat.displayName).toBe("Workflow Operator 2");
  pendingChat.composer!.recovery!.retry();
  expect(applies()[1]?.[1]).toEqual({ mode: "chat", source, agentId: "harbor-3", resume: true });
});

it.each([false, true])(
  "keeps live setup custody and same-agent Retry (canonical route=%s)",
  async (canonical) => {
    const { request, context, publishEvent } = await createLoadedPage({ templatesEnabled: true });
    const original = request.getMockImplementation()!;
    const first = createDeferredCore<unknown>();
    const second = createDeferredCore<unknown>();
    let attempts = 0;
    request.mockImplementation((method, params, options) => {
      if (method !== "templates.add.apply") {
        return original(method, params, options);
      }
      options?.onSent?.("live-" + ++attempts);
      return attempts === 1 ? first.promise : second.promise;
    });
    const applying = addTemplateAgent(context, template, false);
    const composer = context.chatSubmissions.readCreate()!.composer!;
    composer.setMessage("Buffered follow-up");
    expect(composer.enqueue()).toBe(true);
    composer.setMessage("Draft while setup runs");
    const provisional = context.chatSubmissions.creation!.sessionKey;
    const agentId = canonical ? "workflow-operator-2" : "workflow-operator";
    const saved = { agentId, sessionKey: "agent:" + agentId + ":team-room" };
    for (const stage of ["agent-admitted", "agent-ready"]) {
      publishEvent({
        type: "event",
        event: "templates.add.progress",
        payload: { ...saved, requestId: "live-1", stage },
      });
    }
    expect(context.router.getState().location.pathname).toBe("/chat/" + agentId);
    if (canonical) {
      expect(context.chatSubmissions.creationFor(provisional)).toBeUndefined();
    }
    expect(context.chatSubmissions.creationFor(saved.sessionKey)?.admitted).toBe(true);
    expect(context.chatSubmissions.readCreateComposer(saved.sessionKey)).toBe(composer);
    expect(composer.canAdopt()).toBe(false);
    expect(
      takeCreatedComposer(context, saved.sessionKey, context.gateway.snapshot.client),
    ).toBeUndefined();
    first.resolve({
      ...saved,
      status: "partial",
      agentRetained: true,
      initializationPending: true,
      error: { code: "template_opening_failed", message: "Opening failed after attachment" },
    });
    await applying;
    expect(composer.recovery).toBeDefined();
    expect(composer.message).toBe("Draft while setup runs");
    expect(composer.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
    composer.recovery!.retry();
    expect(attempts).toBe(2);
    expect(
      request.mock.calls.filter(([method]) => method === "templates.add.apply")[1]?.[1],
    ).toMatchObject({ agentId: saved.agentId, resume: true });
    second.resolve({ ...saved, status: "complete", readiness: { ready: true } });
    await waitForSolid(() =>
      expect(context.chatSubmissions.creationFor(saved.sessionKey)).toBeUndefined(),
    );
    const transfer = takeCreatedComposer(
      context,
      saved.sessionKey,
      context.gateway.snapshot.client,
    );
    expect(transfer?.draft).toBe("Draft while setup runs");
    expect(transfer?.inputs.map((input) => input.text)).toEqual(["Buffered follow-up"]);
    transfer?.complete();
    expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
  },
);
