import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD } from "../../../src/gateway/control-ui-contract.js";
import type { ControlUiMockPresenceUser } from "../test-helpers/control-ui-e2e-contract.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionPath,
  controlUiSessionUrl,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { openChatDetails, openChatPublication } from "./chat-details.test-support.ts";
import {
  defineGitHubPublicationAccountTests,
  installPublicationGateway,
  publicationAction,
  selectPublicationAccount,
} from "./chat-github-publication-accounts.test-support.ts";
import {
  reviewHome,
  personalAccount,
  personalGeneration,
  publicationOptions,
  sharedPublisher,
  showPublicationBranch,
} from "./chat-github-publication.test-support.ts";
import { createLightDesktopControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI personal GitHub publication",
  trackBrowserContexts: true,
});

function viewer(id: string, name: string): ControlUiMockPresenceUser[] {
  return [{ self: true, id, identity: { type: "profile", id }, name }];
}

function confirmationFixture(repository: string, pushRepository: string, branch: string) {
  return {
    requestDigest: "a".repeat(64),
    generation: personalGeneration,
    account: personalAccount,
    repository,
    pushRepository,
    baseBranch: "main",
    branch,
    sourceHeadCommit: "1".repeat(40),
    workspaceTree: "3".repeat(40),
  };
}

function published(requestId: string, repository: string, branch: string) {
  return {
    requestId,
    status: "published",
    publisher: { source: "personal", ...personalAccount },
    url: `https://github.com/${repository}/pull/42`,
    repository,
    branch,
    headCommit: "a".repeat(40),
  };
}

async function expectHiddenProjection(pane: Locator, name: string) {
  const button = pane.getByRole("button", { name, exact: true, includeHidden: true });
  const error = await expect
    .poll(() => button.count())
    .toBe(1)
    .then(
      () => undefined,
      (failure: unknown) => failure,
    );
  expect.soft(error).toBeUndefined();
}

async function expectText(locator: Locator, text: string) {
  await expect.poll(() => locator.textContent()).toContain(text);
}

async function newPublicationContext() {
  return await suite.newBrowserContext(createLightDesktopControlUiContextOptions());
}

async function openPublicationPage(
  options: Parameters<typeof installPublicationGateway>[1] = {},
  branch?: string,
  width?: number,
) {
  const page = await (await newPublicationContext()).newPage();
  if (width) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
  }
  const gateway = await installPublicationGateway(page, options);
  await page.goto(
    options.sessionKey
      ? controlUiSessionUrl(suite.server.baseUrl, options.sessionKey)
      : `${suite.server.baseUrl}chat`,
  );
  await openChatDetails(page);
  await showPublicationBranch(gateway, branch, options.sessionKey);
  await openChatPublication(page);
  return { page, gateway };
}

suite.define(() => {
  it.each([1180, 390])(
    "publishes an agent-prepared personal PR only after the button at %ipx",
    async (width) => {
      const requestId = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b9";
      const confirmation = confirmationFixture("team/demo", "alice/demo", "feature/prepared");
      const { page, gateway } = await openPublicationPage(
        {
          methodResponses: {
            "sessions.github.options": {
              ...publicationOptions,
              pendingPersonal: {
                result: {
                  requestId,
                  status: "needs_confirmation",
                  publisher: { source: "personal", ...personalAccount },
                  message: "Your PR is prepared. Use Publish as me.",
                },
                confirmation,
              },
            },
            "sessions.github.confirm": published(requestId, "team/demo", "feature/prepared"),
          },
        },
        confirmation.branch,
        width,
      );
      const button = page
        .locator("article.chat-pr[data-publication-task]")
        .getByRole("button", { name: "Publish as @alice-tools", exact: true });
      await button.waitFor();
      expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
      await button.click();
      expect((await gateway.waitForRequest("sessions.github.confirm")).params).toMatchObject({
        requestId,
        requestDigest: confirmation.requestDigest,
        account: personalAccount,
      });
      await page
        .getByRole("link", { name: "Open PR", includeHidden: true })
        .waitFor({ state: "attached" });
      expect(await button.count()).toBe(0);
      expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "publishes from the mobile personal-account button with shared account available: %s",
    async (sharedAvailable) => {
      const { page, gateway } = await openPublicationPage(
        {
          methodResponses: {
            "sessions.github.options": {
              ...publicationOptions,
              shared: sharedAvailable ? sharedPublisher : null,
            },
            "sessions.github.publish": published(
              "8c698e8a-bdc7-4927-a0f2-73a842c2d7b7",
              "synthetic/publication-demo",
              "feature/mobile",
            ),
          },
        },
        "feature/mobile",
        390,
      );
      if (sharedAvailable) {
        await selectPublicationAccount(page, "personal");
      }
      const button = publicationAction(
        page,
        sharedAvailable ? "Publish PR" : "Publish as @alice-tools",
      );
      await button.click();
      const request = await gateway.waitForRequest("sessions.github.publish");
      expect(request.params).toMatchObject({
        sessionKey: "agent:main:main",
        selection: { source: "personal", generation: personalGeneration, account: personalAccount },
      });
      await page
        .getByRole("link", { name: /^Open PR/ })
        .first()
        .waitFor();
      expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
    },
  );

  it.each([1180, 390])("keeps publication status checks responsive at %ipx", async (width) => {
    const requestId = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b5";
    const result = {
      requestId,
      status: "publishing",
      publisher: sharedPublisher,
      message: "The Gateway is publishing the reconciled workspace.",
    };
    const { page, gateway } = await openPublicationPage(
      {
        assistantName: "Lobster",
        agentModel: "gpt-4.1",
        workspace: "/synthetic/progress-audit",
        communityInvite: false,
        methodResponses: {
          "sessions.github.options": {
            ...publicationOptions,
            latestShared: { result, confirmation: null },
          },
          "sessions.github.status": { result, confirmation: null },
        },
      },
      "openclaw/publication-progress",
      width,
    );
    const mobile = width === 390;
    const surface = page.locator(
      mobile ? ".github-publication-mobile" : ".chat-pr-branch-menu:popover-open",
    );
    const action = surface.locator("button.chat-pr__create");
    if (!mobile) {
      await surface.locator(".chat-pr__publication-status > summary").click();
    }
    const prior = await gateway.deferNext("sessions.github.status");
    await action.click();
    await gateway.waitForRequest("sessions.github.status", { after: prior });
    await expect.poll(() => action.isDisabled()).toBe(true);
    expect(await action.getAttribute("aria-busy")).toBe("true");
    expect(await action.textContent()).toContain("Loading");
    await action.locator(".btn__spinner").waitFor();
    await gateway.rejectDeferred("sessions.github.status", {
      code: "UNAVAILABLE",
      message: "Synthetic status check unavailable.",
    });
    await expect.poll(() => action.isEnabled()).toBe(true);
    await surface.getByText("Synthetic status check unavailable.", { exact: true }).waitFor();
    await gateway.deferNext("sessions.github.status");
    await action.click();
    await expect.poll(() => action.isDisabled()).toBe(true);
    await action.locator(".btn__spinner").waitFor();
    await gateway.resolveDeferred("sessions.github.status", { result, confirmation: null });
    await expect.poll(() => action.isEnabled()).toBe(true);
    expect(await action.textContent()).toContain("Check publication");
    expect(await action.getAttribute("aria-busy")).toBeNull();
    expect(
      await surface.getByText("Synthetic status check unavailable.", { exact: true }).count(),
    ).toBe(0);
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
  });

  it("carries the selected agent through the complete global publication flow", async () => {
    await suite.withPage(createLightDesktopControlUiContextOptions(), async ({ page }) => {
      const sessionKey = "global";
      const target = { sessionKey, agentId: "research" };
      const requestId = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b6";
      const row = createControlUiSessionRow(sessionKey, "Research publication", 1, {
        createdActor: reviewHome.createdActor,
        kind: "global",
      });
      const result = {
        requestId,
        status: "needs_confirmation",
        publisher: { source: "personal", ...personalAccount },
        message: "Review the selected research session before continuing.",
      };
      const confirmation = confirmationFixture(
        "synthetic/publication-demo",
        "alice-tools/publication-demo",
        "feature/research",
      );
      const gateway = await installPublicationGateway(page, {
        defaultAgentId: "ops",
        assistantAgentId: "research",
        assistantName: "Research QA",
        workspace: "/synthetic/research",
        communityInvite: false,
        sessionKey,
        sessionScope: "global",
        sessions: [row],
        presenceUsers: viewer("synthetic", "Synthetic reviewer"),
        methodResponses: {
          "agents.list": {
            agents: [
              { id: "ops", name: "Operations" },
              { id: "research", name: "Research QA" },
            ],
            defaultId: "ops",
            mainKey: "main",
            scope: "global",
          },
          "sessions.list": {
            ts: 1,
            path: "",
            count: 1,
            agentId: "research",
            defaults: { modelProvider: null, model: null, contextTokens: null },
            sessions: [row],
          },
          "sessions.github.publish": result,
          "sessions.github.status": { result, confirmation },
          "sessions.github.confirm": {
            ...published(requestId, confirmation.repository, confirmation.branch),
            publisher: result.publisher,
            headCommit: "4".repeat(40),
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:research:main"));
      await openChatDetails(page);
      await showPublicationBranch(gateway, confirmation.branch);
      await openChatPublication(page);
      const optionRequest = await gateway.waitForRequest("sessions.github.options");
      expect(optionRequest.params).toEqual(target);
      await selectPublicationAccount(page, "personal");

      await publicationAction(page, "Create PR").click();
      const publication = await gateway.waitForRequest("sessions.github.publish");
      expect(publication.params).toMatchObject({
        ...target,
        selection: {
          source: "personal",
          account: personalAccount,
          generation: personalGeneration,
        },
      });
      const status = await gateway.waitForRequest("sessions.github.status");
      expect(status.params).toEqual({ ...target, requestId });
      const surface = await openChatPublication(page);
      const confirm = publicationAction(surface, "Publish as @alice-tools");
      await confirm.waitFor();

      await confirm.click();
      const confirmed = await gateway.waitForRequest("sessions.github.confirm");
      expect(confirmed.params).toEqual({
        ...target,
        requestId,
        generation: personalGeneration,
        account: personalAccount,
        requestDigest: confirmation.requestDigest,
      });
      const openPr = page.getByRole("link", { name: /^Open PR:/ });
      await openPr.waitFor();
      expect(await openPr.getAttribute("href")).toBe(
        "https://github.com/synthetic/publication-demo/pull/42",
      );
      expect(new URL(page.url()).pathname).toBe("/chat/research");
    });
  });

  it("shares admitted publication state between already-open same-session split panes", async () => {
    const context = await newPublicationContext();
    const sessionKey = "agent:main:publication";
    await context.addInitScript(
      ({ settingsKey, sessionKey: initialSessionKey }) => {
        localStorage.setItem(
          settingsKey,
          JSON.stringify({
            chatSplitLayout: {
              activePaneId: "p1",
              columns: [1, 2].map((id) => ({
                id: `c${id}`,
                panes: [{ id: `p${id}`, sessionKey: initialSessionKey }],
                paneWeights: [1],
              })),
              columnWeights: [0.5, 0.5],
            },
          }),
        );
      },
      { settingsKey: controlUiBundledSettingsStorageKey(suite.server.baseUrl), sessionKey },
    );
    const page = await context.newPage();
    const gateway = await installPublicationGateway(page, {
      assistantName: "Publication QA",
      workspace: "/synthetic/publication-qa",
      sessionKey,
      sessions: [
        createControlUiSessionRow(sessionKey, "Publication task", 1, {
          createdActor: reviewHome.createdActor,
        }),
      ],
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
    await openChatDetails(page.locator("openclaw-chat-pane.chat-split-view__pane").nth(1));
    await showPublicationBranch(gateway);
    const panes = page.locator("openclaw-chat-pane.chat-split-view__pane");
    await expect.poll(() => panes.count()).toBe(2);
    const first = panes.nth(0);
    const second = panes.nth(1);
    await openChatPublication(second);

    await publicationAction(second, "Create PR").waitFor();
    await openChatPublication(first);
    await publicationAction(first, "Create PR").waitFor();
    expect(await second.locator(".chat-details-toggle").getAttribute("aria-expanded")).toBe(
      "false",
    );
    await gateway.deferNext("sessions.github.publish");
    await publicationAction(first, "Create PR").click();
    const original = await gateway.waitForRequest("sessions.github.publish");
    await publicationAction(first, "Creating…").waitFor();
    await expectHiddenProjection(second, "Creating…");

    await gateway.rejectDeferred("sessions.github.publish", {
      code: "UNAVAILABLE",
      message: "Publication response lost; retry the original request.",
    });
    await openChatPublication(first);
    await publicationAction(first, "Retry publication").waitFor();
    await expectHiddenProjection(second, "Retry publication");

    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(1);
    await second.click({ position: { x: 20, y: 80 } });
    await openChatPublication(second);
    const retry = publicationAction(second, "Retry publication");
    await retry.waitFor();
    await gateway.deferNext("sessions.github.publish");
    await retry.click();
    const repeated = await gateway.waitForRequest("sessions.github.publish", { after: 1 });
    expect(repeated.params).toEqual(original.params);
  });

  it("keeps the original shared retry after LRU eviction", async () => {
    const via = ["agent:main:other", "agent:main:third", "agent:main:fourth"];
    const sessionA = "agent:main:publication";
    const { page, gateway } = await openPublicationPage({
      assistantName: "Publication QA",
      workspace: "/synthetic/publication-qa",
      sessionKey: sessionA,
      sessions: [
        createControlUiSessionRow(sessionA, "Publication task", 2, {
          createdActor: reviewHome.createdActor,
        }),
        ...via.map((key, index) =>
          createControlUiSessionRow(key, index === 0 ? "Other task" : `Other task ${index + 1}`, 1),
        ),
      ],
      presenceUsers: viewer("synthetic", "Synthetic reviewer"),
    });
    const activePane = page.locator(".chat-pane-cache__pane--active");
    await selectPublicationAccount(activePane, "shared");
    await gateway.deferNext("sessions.github.publish");
    await publicationAction(activePane, "Create PR").click();
    const first = await gateway.waitForRequest("sessions.github.publish");
    await gateway.rejectDeferred("sessions.github.publish", {
      code: "UNAVAILABLE",
      message: "Publication response lost; retry the original request.",
    });
    await openChatPublication(activePane);
    const retry = publicationAction(activePane, "Retry publication");
    await retry.waitFor();
    await page.keyboard.press("Escape");
    const originalPane = await activePane.elementHandle();
    expect(originalPane).not.toBeNull();

    const sessionLink = (key: string) =>
      page.locator(
        `.sidebar-recent-session[data-session-key="${key}"] a.sidebar-recent-session__link`,
      );
    for (const next of via) {
      await sessionLink(next).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(next));
    }
    await expect.poll(() => originalPane!.evaluate((element) => element.isConnected)).toBe(false);
    await sessionLink(sessionA).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(sessionA));
    await openChatDetails(page);
    await showPublicationBranch(gateway, undefined, sessionA);
    await openChatPublication(page);
    const publication = activePane.locator(".chat-environment__branch");
    await publication.waitFor();
    await expect
      .poll(() =>
        publication.getByRole("button", { name: /^(Create PR|Retry publication)$/ }).isEnabled(),
      )
      .toBe(true);

    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(1);
    expect(await retry.count()).toBe(1);
    expect(await publicationAction(activePane, "Publication account").count()).toBe(0);
    await gateway.deferNext("sessions.github.publish");
    await retry.click();
    const second = await gateway.waitForRequest("sessions.github.publish", { after: 1 });
    expect(second.params).toEqual(first.params);
  });

  defineGitHubPublicationAccountTests({ suite, newPublicationContext });

  it.each(["shared", "personal"] as const)(
    "refreshes a rejected first %s selection without replaying or publishing automatically",
    async (source) => {
      const { page, gateway } = await openPublicationPage(
        {
          assistantName: "Publication QA",
          workspace: "/synthetic/publication-qa",
          presenceUsers: viewer("synthetic", "Synthetic reviewer"),
        },
        "fix/publisher-recovery",
      );
      await selectPublicationAccount(page, source);
      await gateway.deferNext("sessions.github.publish");
      await publicationAction(page, "Create PR").click();
      const first = await gateway.waitForRequest("sessions.github.publish");
      if (!isRecord(first.params)) {
        throw new Error("Publication parameters were not an object");
      }
      expect(first.params).toEqual({
        sessionKey: "agent:main:main",
        agentId: "main",
        idempotencyKey: expect.any(String),
        selection:
          source === "shared"
            ? { source, expected: sharedPublisher }
            : { source, generation: personalGeneration, account: personalAccount },
      });
      await gateway.rejectDeferred("sessions.github.publish", {
        code: "UNAVAILABLE",
        message: "The selected publisher changed. Refresh and review the current account.",
        details: {
          code: "GITHUB_PUBLICATION_SELECTION_REJECTED",
          idempotencyKey: first.params.idempotencyKey,
        },
      });
      const publish = publicationAction(page, "Create PR");
      await expect.poll(() => publish.isDisabled()).toBe(true);
      const nextAccount = { accountId: 4, login: "publisher-current" };
      const next = {
        ...publicationOptions,
        shared: { ...sharedPublisher, ...nextAccount },
        personal: {
          ...publicationOptions.personal,
          account: nextAccount,
          generation: "e08f9472-c435-4d8d-b970-fb97da80a642",
        },
      };
      await gateway.setMethodResponse("sessions.github.options", next);
      await openChatPublication(page);
      await publicationAction(page, "Refresh publication").click();
      await expect.poll(() => publish.isEnabled()).toBe(true);
      await selectPublicationAccount(page, source);
      const selectedAccount = page.locator(
        `.chat-pr-branch-menu [role="menuitemradio"][value="${source}"][aria-checked="true"]`,
      );
      await selectedAccount.waitFor({ state: "hidden" });
      expect(await selectedAccount.textContent()).toContain("@publisher-current");
      expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(1);

      await gateway.deferNext("sessions.github.publish");
      await publish.click();
      const second = await gateway.waitForRequest("sessions.github.publish", { after: 1 });
      const selection =
        source === "shared"
          ? { source, expected: next.shared }
          : { source, generation: next.personal.generation, account: nextAccount };
      expect(second.params).toMatchObject({
        sessionKey: "agent:main:main",
        selection,
      });
      expect(second.params).not.toHaveProperty("idempotencyKey", first.params.idempotencyKey);
      await gateway.resolveDeferred("sessions.github.publish", {
        ...published(
          "8c698e8a-bdc7-4927-a0f2-73a842c2d7b4",
          "synthetic/publication-demo",
          "fix/publisher-recovery",
        ),
        publisher: {
          source: source === "shared" ? sharedPublisher.source : "personal",
          ...nextAccount,
        },
      });
      await page.getByRole("link", { name: /^Open PR:/ }).waitFor();
      expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(2);

      const openPr = page.getByRole("link", { name: /^Open PR:/ });
      expect(await openPr.getAttribute("href")).toBe(
        "https://github.com/synthetic/publication-demo/pull/42",
      );
      const publishedRow = page.locator('.chat-pr[data-state="published"]');
      await publishedRow.locator(".chat-pr__actions-trigger").click();
      await publishedRow.getByRole("menuitem", { name: "Hide", exact: true }).click();
      await expect.poll(() => publish.isEnabled()).toBe(true);
      expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(2);
      await selectPublicationAccount(page, source);
      await gateway.deferNext("sessions.github.publish");
      await publish.click();
      const third = await gateway.waitForRequest("sessions.github.publish", { after: 2 });
      expect(third.params).toMatchObject({
        sessionKey: "agent:main:main",
        selection,
      });
      if (!isRecord(second.params)) {
        throw new Error("Publication parameters were not an object");
      }
      expect(third.params).not.toHaveProperty("idempotencyKey", second.params.idempotencyKey);
    },
  );

  it("freezes an explicitly selected personal account through a lost response and shows the server actor", async () => {
    const { page, gateway } = await openPublicationPage({
      presenceUsers: viewer("alice", "Alice"),
    });
    const chooser = page.locator('.chat-pr-branch-menu [role="menuitemradio"]');
    const shared = page.getByRole("menuitemradio", { name: "@system-bot", exact: true });
    expect(await shared.getAttribute("aria-checked")).toBe("true");
    const personal = page.getByRole("menuitemradio", { name: "@alice-tools", exact: true });
    await personal.click();
    await personal.waitFor({ state: "hidden" });
    expect(
      await page
        .locator('.chat-pr-branch-menu [role="menuitemradio"][value="personal"]')
        .getAttribute("aria-checked"),
    ).toBe("true");
    await gateway.deferNext("sessions.github.publish");
    await page.getByRole("button", { name: "Create PR" }).click();
    const first = await gateway.waitForRequest("sessions.github.publish");
    expect(first.params).toEqual({
      sessionKey: "agent:main:main",
      agentId: "main",
      idempotencyKey: expect.any(String),
      selection: { source: "personal", generation: personalGeneration, account: personalAccount },
    });
    await expect.poll(() => chooser.count()).toBe(0);
    await gateway.rejectDeferred("sessions.github.publish", {
      code: "UNAVAILABLE",
      message: "Response lost.",
    });
    await openChatPublication(page);
    await expect
      .poll(() => page.getByRole("button", { name: "Retry publication" }).count())
      .toBe(1);
    await expect.poll(() => chooser.count()).toBe(0);
    await gateway.setMethodResponse("sessions.github.options", {
      ...publicationOptions,
      personal: {
        ...publicationOptions.personal,
        generation: "other-generation",
        account: { accountId: 4, login: "replacement" },
      },
    });
    await openChatPublication(page);
    await page.getByRole("button", { name: "Refresh publication" }).click();
    await expect
      .poll(() => page.getByRole("button", { name: "Retry publication" }).isEnabled())
      .toBe(true);
    await expect.poll(() => chooser.count()).toBe(0);
    await expectText(page.locator("[data-publication-account]"), "Publish as @alice-tools");
    expect(await page.locator(".chat-pr__publication-outcome").textContent()).not.toContain(
      "replacement",
    );
    await gateway.setMethodResponse("sessions.github.publish", {
      requestId: "8c698e8a-bdc7-4927-a0f2-73a842c2d7b2",
      status: "failed",
      code: "identity_changed",
      publisher: { source: "personal", ...personalAccount },
      message: "The selected connection changed.",
      nextAction: "Review the account and choose a new publication.",
    });
    await page.getByRole("button", { name: "Retry publication" }).click();
    const second = await gateway.waitForRequest("sessions.github.publish", { after: 1 });
    expect(second.params).toEqual(first.params);
    await expect
      .poll(() => page.getByRole("button", { name: "Choose a new publication" }).count())
      .toBe(1);
    await expectText(page.locator("[data-publication-account]"), "Publish as @alice-tools");
    await expectText(page.locator(".chat-pr__publication-outcome"), "My GitHub");
    expect(await gateway.getRequests("secrets.set")).toHaveLength(0);
  });

  it("recovers the original personal request in a reclaimed workspace and confirms its account, target, and snapshot", async () => {
    const requestId = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b3";
    const confirmation = confirmationFixture("team/demo", "alice/demo", "feature/original");
    const { page, gateway } = await openPublicationPage({
      sessions: [
        createControlUiSessionRow("agent:main:main", "Publication workspace", Date.now(), {
          placement: {
            state: "reclaimed",
            generation: 1,
            createdAtMs: 1,
            updatedAtMs: 1,
            stateChangedAtMs: 1,
          },
        }),
      ],
      presenceUsers: viewer("alice", "Alice"),
      methodResponses: {
        "sessions.github.options": {
          ...publicationOptions,
          pendingPersonal: {
            result: {
              requestId,
              status: "needs_confirmation",
              publisher: { source: "personal", ...personalAccount },
              message: "Review the original publication before continuing.",
              effect: { kind: "push", status: "dispatched", headCommit: "4".repeat(40) },
            },
            confirmation,
          },
        },
        "sessions.github.confirm": {
          ...published(requestId, "team/demo", "feature/original"),
          headCommit: "4".repeat(40),
        },
      },
    });
    await page
      .locator("article.chat-pr[data-publication-task]")
      .getByRole("button", { name: "Publish as @alice-tools", exact: true })
      .waitFor();
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
    await page.reload();
    await openChatDetails(page);
    await showPublicationBranch(gateway);
    const surface = await openChatPublication(page);
    const details = surface.locator(".chat-pr__publication-outcome");
    await expectText(details, "Publish as @alice-tools");
    await expectText(details, "team/demo → main");
    await expectText(details, "alice/demo · feature/original");
    await details.getByText("Original accepted snapshot", { exact: true }).click();
    await expectText(
      details.locator(".chat-pr__publication-note details"),
      confirmation.workspaceTree,
    );
    expect(await details.getByText("remote outcome may still be unknown").count()).toBe(0);
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);

    await publicationAction(surface, "Publish as @alice-tools").click();
    const confirmed = await gateway.waitForRequest("sessions.github.confirm");
    expect(confirmed.params).toEqual({
      sessionKey: "agent:main:main",
      agentId: "main",
      requestId,
      requestDigest: confirmation.requestDigest,
      generation: personalGeneration,
      account: personalAccount,
    });
    await expect
      .poll(() => page.getByRole("link", { name: "Open PR" }).getAttribute("href"))
      .toBe("https://github.com/team/demo/pull/42");
    expect(await page.locator(".chat-pr__publication-outcome").count()).toBe(0);
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
  });

  it("acknowledges a completed personal publication with read scope without publishing", async () => {
    const requestId = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b5";
    const { page, gateway } = await openPublicationPage({
      assistantName: "Publication QA",
      workspace: "/synthetic/publication-qa",
      operatorScopes: ["operator.read"],
      presenceUsers: viewer("alice", "Alice"),
      methodResponses: {
        "sessions.github.options": {
          ...publicationOptions,
          pendingPersonal: {
            result: {
              requestId,
              status: "publishing",
              publisher: { source: "personal", ...personalAccount },
              message: "The original publication is still running.",
            },
            confirmation: null,
          },
        },
      },
    });
    await page
      .getByText("The original publication is still running.", { exact: true })
      .waitFor({ state: "attached" });
    await gateway.setMethodResponse("sessions.github.status", {
      result: published(requestId, "synthetic/publication-demo", "feature/original"),
      confirmation: null,
    });
    await gateway.setMethodResponse("sessions.github.options", publicationOptions);
    await publicationAction(page, "Check publication").click();
    const statusRequest = await gateway.waitForRequest("sessions.github.status");
    expect(statusRequest.params).toEqual({
      sessionKey: "agent:main:main",
      agentId: "main",
      requestId,
    });
    const openPr = page.getByRole("link", { name: /^Open PR:/ });
    await openPr.waitFor();
    expect(await openPr.getAttribute("href")).toBe(
      "https://github.com/synthetic/publication-demo/pull/42",
    );
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);

    const publishedRow = page.locator('.chat-pr[data-state="published"]');
    await publishedRow.locator(".chat-pr__actions-trigger").click();
    const dismiss = publishedRow.getByRole("menuitem", { name: "Hide", exact: true });
    const previousOptions = (await gateway.getRequests("sessions.github.options")).length;
    await dismiss.click();
    await gateway.waitForRequest("sessions.github.options", { after: previousOptions });
    await openPr.waitFor({ state: "hidden" });
    expect(await publicationAction(page, "Create PR").count()).toBe(0);
    expect(await publicationAction(page, "Publish as @alice-tools").count()).toBe(0);
    expect(await publicationAction(page, "Publication account").count()).toBe(0);
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
  });

  it("removes publication mutation controls when the connection becomes read-only", async () => {
    const { page, gateway } = await openPublicationPage({
      presenceUsers: viewer("alice", "Alice"),
    });
    await selectPublicationAccount(page, "personal");
    await gateway.deferNext("sessions.github.publish");
    await page.getByRole("button", { name: "Create PR" }).click();
    await gateway.waitForRequest("sessions.github.publish");
    const previousSubscriptions = (
      await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)
    ).length;
    await gateway.setOperatorScopes(["operator.read"]);
    await gateway.closeLatest();
    await gateway.waitForRequest(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD, {
      after: previousSubscriptions,
    });
    await showPublicationBranch(gateway);
    await openChatPublication(page);
    await expect.poll(() => publicationAction(page, "Publication account").count()).toBe(0);
    await gateway.resolveDeferred("sessions.github.publish", {
      ...published("stale", "team/demo", "feature/old"),
      url: "https://github.com/team/demo/pull/99",
    });
    await expect.poll(() => page.getByRole("button", { name: "Create PR" }).count()).toBe(0);
    expect(await page.getByRole("link", { name: "Open PR" }).count()).toBe(0);
    expect(await gateway.getRequests("sessions.github.confirm")).toHaveLength(0);
  });
});
