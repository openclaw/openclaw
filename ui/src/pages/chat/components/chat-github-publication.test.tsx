/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { GitHubPublication } from "./chat-github-publication.tsx";
import { publication } from "./chat-pull-requests.test-support.ts";

const shared = { source: "system-configured" as const, accountId: 1, login: "system-bot" };
const failed = {
  requestId: "request-1",
  publisher: shared,
  status: "failed" as const,
  code: "push_rejected" as const,
  message: "GitHub publication failed.",
  nextAction: "Allow pushes to openclaw/demo, then retry publication.",
};

function render(view = publication()) {
  const mounted = mountSolid(GitHubPublication, { publication: view });
  document.body.append(mounted.container);
  const button = () => mounted.container.querySelector<HTMLButtonElement>("button.chat-pr__create");
  const link = () => mounted.container.querySelector<HTMLAnchorElement>("a.chat-pr__create");
  const status = () => mounted.container.querySelector<HTMLElement>(".chat-pr__publication-status");
  return { ...mounted, button, link, status };
}

it("publishes with one button and then makes the published PR link the action", () => {
  const publish = vi.fn();
  const view = render(publication({ publish }));
  expect(view.button()?.textContent).toBe("Publish PR");
  expect(view.status()).toBeNull();
  view.button()!.click();
  expect(publish).toHaveBeenCalledOnce();

  view.update({
    publication: publication({
      publish,
      result: {
        requestId: "request-1",
        publisher: shared,
        status: "published",
        url: "https://github.com/openclaw/openclaw/pull/42",
        repository: "openclaw/openclaw",
        branch: "openclaw/demo",
        headCommit: "a".repeat(40),
      },
    }),
  });
  expect(view.link()?.getAttribute("href")).toBe("https://github.com/openclaw/openclaw/pull/42");
  expect(view.link()?.textContent).toBe("Open PR");
  expect(view.button()).toBeNull();
  expect(view.status()).toBeNull();
});

it("offers no account choice beside a published PR link", () => {
  const view = render(
    publication({
      options: {
        shared,
        personal: {
          state: "connected",
          generation: "bdca439a-e787-4f9f-b5f3-a878c662cc76",
          account: { accountId: 2, login: "alice-tools" },
          accessExpiresAtMs: null,
          refreshState: "available",
          pending: null,
        },
        pendingPersonal: null,
        latestShared: null,
      },
      result: {
        requestId: "request-1",
        publisher: shared,
        status: "published",
        url: "https://github.com/openclaw/openclaw/pull/42",
        repository: "openclaw/openclaw",
        branch: "openclaw/demo",
        headCommit: "a".repeat(40),
      },
    }),
  );
  expect(view.link()?.textContent).toBe("Open PR");
  expect(view.button()).toBeNull();
  expect(view.container.querySelector(".chat-pr__actions-trigger")).toBeNull();
});

it("shows the Gateway's next action for a failed publication with Retry", () => {
  const publish = vi.fn();
  const view = render(publication({ publish, result: failed }));
  expect(view.status()?.getAttribute("role")).toBe("alert");
  expect(view.status()?.textContent).toBe(`Couldn’t publish: ${failed.nextAction}`);
  expect(view.button()?.textContent).toBe("Retry");
  view.button()!.click();
  expect(publish).toHaveBeenCalledOnce();
});

it("offers the available account when the recorded publisher is gone", () => {
  const publish = vi.fn();
  const view = render(
    publication({
      publish,
      result: failed,
      source: "personal",
      account: "alice-tools",
      options: {
        shared: null,
        personal: {
          state: "connected",
          generation: "bdca439a-e787-4f9f-b5f3-a878c662cc76",
          account: { accountId: 2, login: "alice-tools" },
          accessExpiresAtMs: null,
          refreshState: "available",
          pending: null,
        },
        pendingPersonal: null,
        latestShared: null,
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Publish as @alice-tools");
  view.button()!.click();
  expect(publish).toHaveBeenCalledOnce();
});

it("names a different shared account instead of offering Retry", () => {
  const view = render(
    publication({
      result: failed,
      account: "new-bot",
      options: {
        shared: { ...shared, accountId: 9, login: "new-bot" },
        personal: null,
        pendingPersonal: null,
        latestShared: null,
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Publish as @new-bot");
});

it("disables the control while the Gateway is publishing", () => {
  const view = render(
    publication({
      result: {
        requestId: "request-1",
        publisher: shared,
        status: "publishing",
        message: "Publishing",
      },
    }),
  );
  expect(view.button()?.disabled).toBe(true);
  expect(view.button()?.getAttribute("aria-busy")).toBe("true");
  expect(view.status()?.textContent).toBe("Publication in progress");
});

it("lets another view check a pending My GitHub publication, which sends no events", () => {
  const refresh = vi.fn();
  const view = render(
    publication({
      refresh,
      result: {
        requestId: "request-1",
        publisher: { source: "personal", accountId: 2, login: "alice-tools" },
        status: "publishing",
        message: "Publishing",
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Check status");
  expect(view.status()?.textContent).toBe("Publication in progress");
  view.button()!.click();
  expect(refresh).toHaveBeenCalledOnce();
});

it("names the original account and checkpoint before confirmation", () => {
  const view = render(
    publication({
      result: {
        requestId: "request-1",
        publisher: { source: "personal", accountId: 2, login: "alice-tools" },
        status: "needs_confirmation",
        message: "Review the original publication.",
      },
      confirmation: {
        account: { accountId: 2, login: "alice-tools" },
        generation: "bdca439a-e787-4f9f-b5f3-a878c662cc76",
        requestDigest: "a".repeat(64),
        pushRepository: "alice/demo",
        repository: "team/demo",
        branch: "feature/one",
        baseBranch: "main",
        sourceHeadCommit: "1234567".padEnd(40, "0"),
        workspaceTree: "3".repeat(40),
      },
    }),
  );
  expect(view.status()?.textContent).toContain("· @alice-tools · 1234567 · 3333333");
  expect(view.status()?.hasAttribute("data-full")).toBe(true);
});

it("retries a failed options read and names the reason", () => {
  const retry = vi.fn();
  const view = render(publication({ options: null, error: "Gateway unavailable", retry }));
  expect(view.status()?.textContent).toBe("Couldn’t load publication status: Gateway unavailable");
  view.button()!.click();
  expect(retry).toHaveBeenCalledOnce();
});

it("keeps Retry usable when a status read fails during publishing", () => {
  const retry = vi.fn();
  const view = render(
    publication({
      error: "Gateway unavailable",
      retry,
      result: { requestId: "request-1", publisher: shared, status: "publishing", message: "x" },
    }),
  );
  expect(view.button()?.disabled).toBe(false);
  view.button()!.click();
  expect(retry).toHaveBeenCalledOnce();
});

it("locks an unconfirmed publish to Retry with its original account", () => {
  const retry = vi.fn();
  const select = vi.fn();
  const view = render(
    publication({
      unconfirmed: true,
      retry,
      select,
      options: {
        shared,
        personal: {
          state: "connected",
          generation: "bdca439a-e787-4f9f-b5f3-a878c662cc76",
          account: { accountId: 2, login: "alice-tools" },
          accessExpiresAtMs: null,
          refreshState: "available",
          pending: null,
        },
        pendingPersonal: null,
        latestShared: null,
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Retry");
  expect(view.status()?.textContent).toBe(
    "The last publish wasn’t confirmed. Retry sends it again with the same account.",
  );
  expect(view.container.querySelector(".chat-pr__actions-trigger")).toBeNull();
  view.button()!.click();
  expect(retry).toHaveBeenCalledOnce();
});

it("holds an unconfirmed My GitHub Retry until the workspace is ready", () => {
  const retry = vi.fn();
  const view = render(
    publication({ unconfirmed: true, retry, source: "personal", personalReady: false }),
  );
  expect(view.button()?.disabled).toBe(true);
  expect(view.status()?.textContent).toBe(
    "Wait for work to finish and bring it back to the computer running OpenClaw to publish with My GitHub.",
  );

  // After a lost response the error stays, with the guidance; Retry reads instead of resending.
  view.update({
    publication: publication({
      unconfirmed: true,
      retry,
      source: "personal",
      personalReady: false,
      error: "connection lost",
    }),
  });
  expect(view.status()?.textContent).toBe(
    "connection lost Wait for work to finish and bring it back to the computer running OpenClaw to publish with My GitHub.",
  );
  view.button()!.click();
  expect(retry).toHaveBeenCalledOnce();
});

it("names the captured account when the offer changed since it was picked", async () => {
  const view = render(
    publication({
      source: "personal",
      account: "alice-tools",
      options: {
        shared,
        personal: {
          state: "connected",
          generation: "4b0f1a3e-2f75-4b51-9a65-1d3f0c8e9b21",
          account: { accountId: 3, login: "bob-tools" },
          accessExpiresAtMs: null,
          refreshState: "available",
          pending: null,
        },
        pendingPersonal: null,
        latestShared: null,
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Publish as @alice-tools");
  expect(
    view.container.querySelector(".chat-pr__actions-trigger")?.getAttribute("aria-label"),
  ).toContain("@alice-tools");
  // The captured account is no longer offered, so no row claims to be it; the replacement
  // stays available for an explicit pick.
  view.container.querySelector<HTMLButtonElement>(".chat-pr__actions-trigger")!.click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBeGreaterThan(1),
  );
  const rows = [...document.querySelectorAll('[role="menuitemradio"]')];
  const bob = rows.find((row) => row.getAttribute("aria-label")?.startsWith("@bob-tools"));
  expect(bob?.getAttribute("aria-checked")).toBe("false");
  expect(rows.some((row) => row.getAttribute("aria-checked") === "true")).toBe(false);
});

it("explains a disabled confirmation without dropping its checkpoint", () => {
  const view = render(
    publication({
      personalReady: false,
      source: "personal",
      account: "alice-tools",
      result: {
        requestId: "request-1",
        publisher: { source: "personal", accountId: 2, login: "alice-tools" },
        status: "needs_confirmation",
        message: "Review the original publication.",
      },
      confirmation: {
        account: { accountId: 2, login: "alice-tools" },
        generation: "bdca439a-e787-4f9f-b5f3-a878c662cc76",
        requestDigest: "a".repeat(64),
        pushRepository: "alice/demo",
        repository: "team/demo",
        branch: "feature/one",
        baseBranch: "main",
        sourceHeadCommit: "1234567".padEnd(40, "0"),
        workspaceTree: "3".repeat(40),
      },
    }),
  );
  expect(view.button()?.disabled).toBe(true);
  expect(view.status()?.textContent).toContain("@alice-tools · 1234567 · 3333333");
  expect(view.status()?.textContent).toContain("Wait for work to finish");
});

it("offers a read-only Retry while account discovery is temporarily unavailable", () => {
  const refresh = vi.fn();
  const publish = vi.fn();
  const view = render(
    publication({
      refresh,
      publish,
      options: {
        shared: null,
        sharedUnavailableReason: "rate_limited",
        personal: null,
        pendingPersonal: null,
        latestShared: null,
      },
    }),
  );
  expect(view.button()?.textContent).toBe("Retry");
  view.button()!.click();
  expect(refresh).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
});
