import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { PRESENTATION_CHANGED_EVENT } from "../../../lib/presentation.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatDetailsDesktopContent } from "./chat-details-desktop-body.tsx";
import { ChatDetailsSession } from "./chat-details-session.tsx";
import { publication, sessionBranch } from "./chat-pull-requests.test-support.ts";
import { ChatPullRequests } from "./chat-pull-requests.tsx";
import baseStyles from "../../../styles/base.css?inline";
import desktopDetailsStyles from "../../../styles/chat/details-desktop.css?inline";
import detailsStyles from "../../../styles/chat/details.css?inline";
import layoutStyles from "../../../styles/chat/layout.css?inline";
import componentsStyles from "../../../styles/components.css?inline";

const container = document.createElement("div");
let mounted: ReturnType<typeof mountSolid> | undefined;
let originalViewport: { width: number; height: number };
beforeEach(() => {
  originalViewport = { width: window.innerWidth, height: window.innerHeight };
});
afterEach(async () => {
  mounted?.unmount();
  mounted = undefined;
  container.remove();
  await page.viewport(originalViewport.width, originalViewport.height);
});

it.each(["props", "owner", "parked"])(
  "hides a retained pane's CI popup and restores disclosure through %s presentation",
  async (mode) => {
    await page.viewport(800, 600);
    document.body.append(container);
    const owner = new EventTarget();
    let isPresented = true;
    let updatePresented!: (value: boolean) => void;
    let updateParked!: (value: boolean) => void;
    let updateDismissed!: (value: boolean) => void;
    const binding = { owner, isPresented: () => isPresented };
    mounted = mountSolid(
      () => {
        const [presented, setPresented] = createSignal(true);
        const [active, setActive] = createSignal(true);
        const [dismissed, setDismissed] = createSignal(false);
        updatePresented = setPresented;
        updateParked = setActive;
        updateDismissed = setDismissed;
        return (
          <ContentPresentation value={active}>
            <style>
              {baseStyles}
              {layoutStyles}
            </style>
            <section
              style={{
                width: "500px",
                "padding-top": "260px",
                opacity: mode === "props" && !presented() ? 0 : 1,
              }}
            >
              <ChatPullRequests
                pullRequests={[
                  {
                    number: 42,
                    owner: "example",
                    repo: "release-planning",
                    branch: "review",
                    title: "Review release checklist",
                    url: "https://github.com/example/release-planning/pull/42",
                    state: "open",
                    checks: { state: "passing", passed: 4, failed: 0, skipped: 0, running: 0 },
                  },
                ]}
                status="ready"
                presented={mode === "props" ? presented() : binding}
                dismissed={dismissed()}
                onDismiss={() => {}}
              />
            </section>
          </ContentPresentation>
        );
      },
      { container },
    );
    const draw = (presented: boolean, dismissed = false) => {
      updateDismissed(dismissed);
      isPresented = presented;
      if (mode === "props") {
        updatePresented(presented);
      } else {
        owner.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
        if (mode === "parked") {
          updateParked(presented);
        }
      }
      flush();
    };
    draw(true);
    await waitForSolid(() => expect(container.querySelector(".chat-pr__checks")).not.toBeNull());
    const disclosure = container.querySelector<HTMLDetailsElement>(".chat-pr__checks")!;
    const summary = disclosure.querySelector("summary")!;
    const menu = page.elementLocator(
      container.querySelector<HTMLElement>(".chat-pr__checks-menu")!,
    );
    await page.elementLocator(summary).click();
    await expect.element(menu).toBeVisible();

    draw(false);
    await expect.element(menu).not.toBeVisible();
    expect(disclosure.open).toBe(true);

    draw(true);
    await expect.element(menu).toBeVisible();
    expect(container.querySelector(".chat-pr__checks")).toBe(disclosure);
    expect(disclosure.open).toBe(true);
    summary.focus();
    await userEvent.keyboard(" ");
    await expect.element(menu).not.toBeVisible();
    if (mode === "props") {
      await page.elementLocator(summary).click();
      await expect.element(menu).toBeVisible();
      draw(false, true);
      await expect.element(menu).not.toBeVisible();
      expect(disclosure.open).toBe(false);
      draw(true);
      await expect.element(menu).not.toBeVisible();
      expect(disclosure.open).toBe(false);
    }
  },
);

it.each([
  { viewport: 1440, width: 360, repo: "openclaw", clipped: false },
  {
    viewport: 900,
    width: 300,
    repo: "a-very-long-repository-name-that-needs-truncation",
    clipped: false,
  },
  { viewport: 393, width: 360, repo: "openclaw", clipped: false },
  { viewport: 900, width: 300, repo: "openclaw", clipped: true },
])(
  "keeps the native branch row above aligned diff and publication actions at $viewport/$width (clipped: $clipped)",
  async ({ viewport, width, repo, clipped }) => {
    await page.viewport(viewport, 700);
    document.body.append(container);
    const onPublish = vi.fn();
    const onSelect = vi.fn();
    const onDismissBranch = vi.fn();
    const branch = sessionBranch({
      repo,
      branch: clipped
        ? "openclaw/custom-snooze-date-time-with-a-branch-name-that-needs-truncation"
        : "openclaw/custom-snooze-date-time",
    });
    const shared = { source: "agent-override" as const, accountId: 1, login: "agent-bot" };
    mounted = mountSolid(
      () => (
        <>
          <style>{`${baseStyles}${componentsStyles}${layoutStyles}${detailsStyles}${desktopDetailsStyles}`}</style>
          <section
            class="chat-details"
            data-desktop
            data-open
            data-instant
            style={{ position: "relative", width: `${width}px`, "max-width": "none" }}
          >
            <ChatDetailsDesktopContent
              presented
              dismissed={false}
              cachedReady={false}
              progressMenuRef={() => {}}
              onHideProgress={() => {}}
              chat={{
                sessionKey: "agent:main:branch",
                currentAgentId: "main",
                messages: [],
                selectedSession: undefined,
                detailsWorkspace: {
                  root: "/synthetic/project",
                  label: "project",
                  branch: branch.branch,
                },
                pullRequests: [],
                pullRequestsBranch: branch,
                pullRequestsStatus: "ready",
                onDismissPullRequestsBranch: onDismissBranch,
                githubPublication: publication({
                  onPublish,
                  onSelect,
                  options: {
                    shared,
                    personal: {
                      state: "connected",
                      generation: "personal",
                      account: { accountId: 2, login: "alice-tools" },
                      accessExpiresAtMs: null,
                      refreshState: "available",
                      pending: null,
                    },
                    pendingPersonal: null,
                    latestShared: null,
                  },
                  selection: { source: "shared", expected: shared },
                }),
              }}
            />
          </section>
        </>
      ),
      { container },
    );
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(
        container.querySelector(".chat-environment__branch .chat-pr__actions-trigger"),
      ).not.toBeNull(),
    );
    const row = container.querySelector<HTMLElement>(".chat-environment__branch")!;
    const branchLabel = row.querySelector<HTMLElement>(".chat-environment__branch-name")!;
    const diff = row.querySelector<HTMLElement>(".chat-pr__diff")!;
    const trigger = row.querySelector<HTMLButtonElement>(".chat-pr__actions-trigger")!;
    const publish = page.getByRole("button", { name: "Create PR", exact: true });
    await expect.element(publish).toBeVisible();
    const publishButton = row.querySelector<HTMLButtonElement>("button.chat-pr__create")!;
    await expect.element(page.elementLocator(row)).toBeVisible();
    await expect.element(page.elementLocator(trigger)).toBeVisible();
    expect(publishButton.getBoundingClientRect().height).toBe(26);
    expect(trigger.getBoundingClientRect().width).toBeGreaterThanOrEqual(26);
    const actions = row.querySelector<HTMLElement>(".chat-pr__publication-actions")!;
    expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      actions.getBoundingClientRect().right,
    );
    expect(row.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(viewport);
    expect(branchLabel.textContent).toBe(branch.branch);
    expect(row.querySelector(".chat-pr__repo")).toBeNull();
    const labelBounds = branchLabel.getBoundingClientRect();
    const diffBounds = diff.getBoundingClientRect();
    expect(Math.abs(labelBounds.left - diffBounds.left)).toBeLessThanOrEqual(1);
    expect(diffBounds.top).toBeGreaterThanOrEqual(labelBounds.bottom);
    expect(diffBounds.top - labelBounds.bottom).toBeLessThanOrEqual(12);
    expect(diffBounds.right).toBeLessThanOrEqual(publishButton.getBoundingClientRect().left);
    expect(publishButton.getBoundingClientRect().right).toBeLessThanOrEqual(
      trigger.getBoundingClientRect().left,
    );
    expect(diff.textContent).toContain("+2,819");
    expect(diff.textContent).toContain("−205");
    expect(getComputedStyle(diff).fontWeight).toBe("500");
    expect(getComputedStyle(diff).fontVariantNumeric).toBe("tabular-nums");
    expect(labelBounds.width).toBeGreaterThan(40);
    expect(labelBounds.height).toBeLessThanOrEqual(
      Number.parseFloat(getComputedStyle(branchLabel).lineHeight) + 1,
    );
    expect(getComputedStyle(branchLabel).textOverflow).toBe("clip");
    await waitForSolid(() => {
      expect(branchLabel.scrollWidth > branchLabel.clientWidth + 1).toBe(clipped);
      expect(getComputedStyle(branchLabel).maskImage !== "none").toBe(clipped);
    });
    expect(branchLabel.parentElement?.getAttribute("title")).toBe(branch.branch);
    const scrollPort = row.closest<HTMLElement>(".chat-details-desktop-body")!;
    expect(scrollPort.scrollWidth).toBeLessThanOrEqual(scrollPort.clientWidth + 1);

    const dismiss = page.getByRole("button", {
      name: `Hide ${branch.branch} for this session`,
      exact: true,
    });
    const menu = row.querySelector<HTMLElement>(".chat-pr-branch-menu")!;
    await expect.poll(() => menu.checkVisibility()).toBe(false);
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(dismiss).toBeVisible();
    const personalChoice = page.getByRole("menuitemradio", { name: "@alice-tools", exact: true });
    await expect.element(personalChoice).toBeVisible();
    const personalElement = row.querySelector<HTMLElement>(
      '[role="menuitemradio"][value="personal"]',
    )!;
    expect(personalElement.closest('[role="menu"]')).toBe(menu);
    await personalChoice.click();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("personal");
    await expect.poll(() => menu.checkVisibility()).toBe(false);
    expect(menu.isConnected).toBe(true);
    await publish.click();
    expect(onPublish).toHaveBeenCalledOnce();
    expect(onDismissBranch).not.toHaveBeenCalled();
    await page.elementLocator(trigger).click();
    await dismiss.click();
    expect(onDismissBranch).toHaveBeenCalledExactlyOnceWith(branch);
    await expect.poll(() => menu.checkVisibility()).toBe(false);
  },
);

it.each([
  { width: 360, repo: "openclaw", checks: "passing", state: "merged" },
  {
    width: 300,
    repo: "a-very-long-repository-name-that-needs-truncation",
    checks: "pending",
    state: "draft",
  },
  {
    width: 220,
    repo: "a-very-long-repository-name-that-needs-truncation",
    checks: "failing",
    state: "closed",
  },
] as const)(
  "keeps title-first Details cards usable at $width px with $checks checks",
  async ({ width, repo, checks, state }) => {
    await page.viewport(800, 700);
    document.body.append(container);
    const onDismiss = vi.fn();
    const onOpenSessionDiff = vi.fn();
    const pullRequest = {
      number: 173824,
      owner: "openclaw",
      repo,
      branch: "fix/sidebar-cards",
      title: "fix: keep long pull request titles readable in the session Details sidebar",
      url: "https://github.com/openclaw/" + repo + "/pull/173824",
      state: "open" as const,
      additions: 383,
      deletions: 441,
      checks: {
        state: checks,
        passed: 12,
        failed: checks === "failing" ? 1 : 0,
        skipped: 0,
        running: checks === "pending" ? 2 : 0,
      },
    };
    mounted = mountSolid(
      () => (
        <>
          <style>{baseStyles + componentsStyles + layoutStyles + detailsStyles}</style>
          <section class="chat-details" style={"position:relative;width:" + width + "px"}>
            {createComponent(ChatDetailsSession, {
              presented: true,
              props: {
                sessionKey: "agent:main:cards",
                selectedSession: undefined,
                currentAgentId: "main",
                messages: [],
                pullRequests: [pullRequest, { ...pullRequest, number: 173825, state }],
                pullRequestsBranch: {
                  owner: pullRequest.owner,
                  repo,
                  branch: pullRequest.branch,
                  additions: 12,
                  deletions: 3,
                },
                onDismissPullRequest: onDismiss,
                onOpenSessionDiff,
              },
            })}
          </section>
        </>
      ),
      { container },
    );
    const host = container.querySelector("openclaw-chat-details-session")!;
    await host.updateComplete;
    await waitForSolid(() => expect(container.querySelector("a.chat-pr__link")).not.toBeNull());
    const group = container.querySelector<HTMLDetailsElement>(
      '[data-details-group="pull-requests"]',
    )!;
    const row = group.querySelector<HTMLElement>(".chat-pr")!;
    const title = row.querySelector<HTMLElement>(".chat-pr__link")!;
    const titleText = row.querySelector<HTMLElement>(".chat-pr__title")!;
    await expect.element(page.elementLocator(title)).toBeVisible();
    expect(title.getAttribute("href")).toBe(pullRequest.url);
    expect(title.getAttribute("aria-label")).toContain("openclaw/" + repo + "#173824");
    expect(titleText.textContent).toBe(pullRequest.title);
    const expectTitleFade = (overflow: boolean) =>
      waitForSolid(() => {
        expect(titleText.scrollWidth > titleText.clientWidth + 1).toBe(overflow);
        expect(getComputedStyle(titleText).maskImage !== "none").toBe(overflow);
      });
    await expectTitleFade(true);
    const details = container.querySelector<HTMLElement>(".chat-details")!;
    details.style.width = "1200px";
    await expectTitleFade(false);
    details.style.width = `${width}px`;
    await expectTitleFade(true);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    expect(container.querySelector<HTMLElement>(".chat-details")!.scrollWidth).toBeLessThanOrEqual(
      width,
    );
    expect(
      row
        .querySelector(".chat-pr__badge")
        ?.classList.contains(
          "chat-pr__badge--" +
            (checks === "failing" ? "failed" : checks === "pending" ? "running" : "passed"),
        ),
    ).toBe(true);
    expect(group.querySelectorAll(".chat-pr")).toHaveLength(2);
    expect(group.querySelectorAll(".chat-pr")[1]?.getAttribute("data-state")).toBe(state);
    expect(row.querySelector("button.chat-pr__diff")).toBeNull();
    const changes = container.querySelector<HTMLButtonElement>(
      ".chat-environment__branch button.chat-pr__diff",
    )!;
    await expect.element(page.elementLocator(changes)).toBeVisible();
    expect(changes.textContent).toContain("+12");
    expect(changes.textContent).toContain("−3");
    expect(changes.closest("summary")).toBeNull();
    expect(changes.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      row.getBoundingClientRect().top,
    );
    await page.elementLocator(changes).click();
    expect(onOpenSessionDiff).toHaveBeenCalledOnce();
    expect(group.open).toBe(true);
    const summary = group.querySelector<HTMLElement>(":scope > summary")!;
    summary.focus();
    await userEvent.keyboard(" ");
    await expect.element(page.elementLocator(title)).not.toBeVisible();
    summary.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.elementLocator(title)).toBeVisible();
    const trigger = row.querySelector<HTMLButtonElement>(".chat-pr__actions button")!;
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    const dismiss = page.getByRole("menuitem", {
      name: "Hide",
      exact: true,
    });
    await expect.element(dismiss).toBeVisible();
    const facts = row.querySelector<HTMLElement>(".chat-pr-menu__facts")!;
    expect(facts.querySelector(".chat-pr-menu__repository")?.textContent).toContain(
      "openclaw/" + repo,
    );
    expect(facts.querySelector(".chat-pr-menu__repository")?.textContent).toContain("#173824");
    expect(facts.textContent).toContain("+383");
    expect(facts.textContent).toContain("−441");
    expect(facts.textContent).toContain("Open");
    await userEvent.keyboard("{Escape}");
    const menu = row.querySelector<HTMLElement>('[role="menu"]')!;
    await expect.poll(() => menu.matches(":popover-open")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Enter}");
    await expect.element(dismiss).toBeVisible();

    for (const id of ["checks", "monitoring"]) {
      await page.elementLocator(menu.querySelector<HTMLElement>(`[data-value="${id}"]`)!).click();
      await expect.poll(() => document.activeElement?.getAttribute("data-value")).toBe("back");
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.activeElement?.getAttribute("data-value")).toBe(id);
    }
    host.presented = false;
    await host.updateComplete;
    await expect.poll(() => menu.matches(":popover-open")).toBe(false);
    host.presented = true;
    await host.updateComplete;
    expect(menu.matches(":popover-open")).toBe(false);
    await page.elementLocator(trigger).click();
    await dismiss.click();
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith(pullRequest);
  },
);

it("continues keyboard focus into revealed pull requests and keeps the active pull request in the preview", async () => {
  await page.viewport(900, 900);
  document.body.append(container);
  const pullRequest = (number: number, state: "open" | "merged" = "open") => ({
    number,
    owner: "openclaw",
    repo: "openclaw",
    branch: `fix/${number}`,
    title: `Change ${number}`,
    url: `https://github.com/openclaw/openclaw/pull/${number}`,
    state,
  });
  const open = [1, 2, 3, 4, 5, 6, 7].map((number) => pullRequest(number));
  let update!: (value: typeof open) => void;
  mounted = mountSolid(
    () => {
      const [pullRequests, setPullRequests] = createSignal(open);
      update = setPullRequests;
      return (
        <>
          <style>{baseStyles + componentsStyles + layoutStyles + detailsStyles}</style>
          <section class="chat-details" style={{ position: "relative", width: "360px" }}>
            <ChatPullRequests
              compact
              previewLimit={5}
              pullRequests={pullRequests()}
              status="ready"
              onDismiss={() => {}}
            />
          </section>
        </>
      );
    },
    { container },
  );
  const links = () => [...container.querySelectorAll<HTMLAnchorElement>(".chat-pr__link")];
  const more = () => container.querySelector<HTMLButtonElement>(".chat-details__more")!;
  await waitForSolid(() => expect(links()).toHaveLength(5));
  more().focus();
  await userEvent.keyboard("{Enter}");
  await waitForSolid(() => expect(document.activeElement).toBe(links()[5]));
  expect(links()).toHaveLength(7);
  await page.elementLocator(more()).click();
  expect(links()).toHaveLength(5);

  const urls = (...numbers: number[]) => numbers.map((number) => pullRequest(number).url);
  const shown = () => links().map((link) => link.href);
  const merged = open.map((entry) => (entry.number === 5 ? pullRequest(5, "merged") : entry));
  const fifth = links()[4]!;
  fifth.focus();
  flush();
  update(merged.slice(0, 6));
  flush();
  expect(shown()).toEqual(urls(1, 2, 3, 4, 5));
  expect(document.activeElement).toBe(fifth);
  expect(more().textContent).toBe("Show 1 more");
  await userEvent.keyboard("{Tab}");
  const trigger = fifth.closest(".chat-pr")!.querySelector(".chat-pr__actions-trigger");
  expect(document.activeElement).toBe(trigger);
  await userEvent.keyboard("{Enter}");
  const copy = page.getByRole("menuitem", { name: "Copy PR link" });
  await expect.element(copy).toBeVisible();
  (document.activeElement as HTMLElement).blur();
  flush();
  update(merged);
  flush();
  await expect.element(copy).toBeVisible();
  expect(shown()).toEqual(urls(1, 2, 3, 4, 5));
  expect(more().textContent).toBe("Show 2 more");
  (copy.element() as HTMLElement).focus();
  await userEvent.keyboard("{Escape}");
  await waitForSolid(() => expect(document.activeElement).toBe(trigger));
  expect(shown()).toEqual(urls(1, 2, 3, 4, 5));
  await userEvent.keyboard("{Tab}");
  await waitForSolid(() => expect(shown()).toEqual(urls(1, 2, 3, 4, 6)));
  expect(document.activeElement).toBe(more());
});

it("keeps verified task PR facts visible without checkout CI actions and removes orphan separators when metadata is absent", async () => {
  await page.viewport(900, 700);
  document.body.append(container);
  const verifiedTask = {
    number: 208412,
    owner: "openclaw",
    repo: "openclaw",
    branch: "fix/setup-labels",
    title: "fix: let people choose their AI during setup",
    url: "https://github.com/openclaw/openclaw/pull/208412",
    state: "draft" as const,
    additions: 148,
    deletions: 32,
    checks: { state: "passing" as const, passed: 14, failed: 0, skipped: 1, running: 0 },
    checksUrl: "https://github.com/openclaw/openclaw/pull/208412/checks",
    taskOnly: true as const,
  };
  const mergedTask = {
    number: 208390,
    owner: "openclaw",
    repo: "openclaw",
    branch: "fix/keyboard-selection",
    title: "fix: wait for keyboard selection in picker",
    url: "https://github.com/openclaw/openclaw/pull/208390",
    state: "merged" as const,
    additions: 24,
    deletions: 6,
    taskOnly: true as const,
  };
  const unverifiedTask = {
    number: 208415,
    owner: "openclaw",
    repo: "openclaw",
    branch: "chore/lazy-preview",
    title: "chore: wait for lazy Files preview mount",
    url: "https://github.com/openclaw/openclaw/pull/208415",
    state: undefined,
    taskOnly: true as const,
  };
  mounted = mountSolid(
    () => (
      <>
        <style>{`${baseStyles}${componentsStyles}${layoutStyles}${detailsStyles}${desktopDetailsStyles}`}</style>
        <section
          class="chat-details"
          data-desktop
          data-open
          data-instant
          style={{
            position: "relative",
            width: "300px",
            "max-width": "none",
            "margin-left": "auto",
          }}
        >
          {createComponent(ChatDetailsSession, {
            presented: true,
            props: {
              sessionKey: "agent:main:task-prs",
              selectedSession: undefined,
              currentAgentId: "main",
              messages: [],
              pullRequests: [],
              displayPullRequests: [verifiedTask, unverifiedTask, mergedTask],
              onDismissPullRequest: vi.fn(),
            },
          })}
        </section>
      </>
    ),
    { container },
  );
  const host = container.querySelector("openclaw-chat-details-session")!;
  await host.updateComplete;
  await waitForSolid(() => expect(container.querySelectorAll("article.chat-pr")).toHaveLength(3));

  const rowFor = (url: string) =>
    [...container.querySelectorAll<HTMLElement>("article.chat-pr")].find(
      (article) => article.querySelector(`a.chat-pr__link[href="${url}"]`) !== null,
    )!;

  const draftRow = rowFor(verifiedTask.url);
  await page
    .elementLocator(draftRow.querySelector<HTMLButtonElement>(".chat-pr__actions-trigger")!)
    .click();
  const draftMenu = draftRow.querySelector<HTMLElement>('[role="menu"]')!;
  await expect.poll(() => draftMenu.getAttribute("data-phase")).toBe("open");
  const facts = draftMenu.querySelector<HTMLElement>(".chat-pr-menu__facts")!;
  expect(facts.textContent).toContain("openclaw/openclaw");
  expect(facts.textContent).toContain("#208412");
  expect(facts.textContent).toContain("+148");
  expect(facts.textContent).toContain("−32");
  expect(facts.textContent).toContain("Draft");
  const checksLink = draftMenu.querySelector<HTMLAnchorElement>('[data-value="checks-external"]')!;
  expect(checksLink.getAttribute("href")).toBe(verifiedTask.checksUrl);
  expect(checksLink.textContent).toContain("Passed");
  expect(checksLink.textContent).toContain("14");
  expect(draftMenu.querySelector('[data-value="checks"], [data-value="monitoring"]')).toBeNull();
  expect(Math.round(draftMenu.getBoundingClientRect().width)).toBe(300);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => draftMenu.matches(":popover-open")).toBe(false);

  const mergedRow = rowFor(mergedTask.url);
  await page
    .elementLocator(mergedRow.querySelector<HTMLButtonElement>(".chat-pr__actions-trigger")!)
    .click();
  const mergedMenu = mergedRow.querySelector<HTMLElement>('[role="menu"]')!;
  await expect.poll(() => mergedMenu.getAttribute("data-phase")).toBe("open");
  expect(mergedMenu.querySelector(".chat-pr-menu__facts")?.textContent).toContain("Merged");
  expect(
    mergedMenu.querySelector('[data-value="checks-external"], [data-value="checks"]'),
  ).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => mergedMenu.matches(":popover-open")).toBe(false);

  const absentRow = rowFor(unverifiedTask.url);
  await page
    .elementLocator(absentRow.querySelector<HTMLButtonElement>(".chat-pr__actions-trigger")!)
    .click();
  const absentMenu = absentRow.querySelector<HTMLElement>('[role="menu"]')!;
  await expect.poll(() => absentMenu.getAttribute("data-phase")).toBe("open");
  expect(absentMenu.querySelector(".chat-pr-menu__facts")).toBeNull();
  const groups = [...absentMenu.querySelectorAll<HTMLElement>(".chat-pr-menu__group")];
  expect(groups).toHaveLength(2);
  const firstGroupStyle = getComputedStyle(groups[0]!);
  expect(firstGroupStyle.borderTopWidth).toBe("0px");
  expect(firstGroupStyle.marginTop).toBe("0px");
  expect(firstGroupStyle.paddingTop).toBe("0px");
  const hideGroupStyle = getComputedStyle(groups[1]!);
  expect(hideGroupStyle.borderTopWidth).toBe("1px");
  const firstItem = absentMenu.querySelector<HTMLElement>('[role="menuitem"]')!;
  expect(
    Math.round(firstItem.getBoundingClientRect().top - absentMenu.getBoundingClientRect().top),
  ).toBe(8);
  expect(Math.round(absentMenu.getBoundingClientRect().width)).toBe(220);
  await userEvent.keyboard("{Escape}");
});
