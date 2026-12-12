/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { GitHubPublication } from "./chat-github-publication.tsx";
import { publication } from "./chat-pull-requests.test-support.ts";

const shared = { source: "system-configured" as const, accountId: 1, login: "system-bot" };

function render(view = publication()) {
  const mounted = mountSolid(GitHubPublication, { publication: view });
  document.body.append(mounted.container);
  const button = () => mounted.container.querySelector<HTMLButtonElement>("button.chat-pr__create");
  const status = () => mounted.container.querySelector<HTMLElement>(".chat-pr__publication-status");
  return { ...mounted, button, status };
}

it("publishes with one button and links the published PR on the status line", () => {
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
  const link = view.status()?.querySelector("a");
  expect(link?.getAttribute("href")).toBe("https://github.com/openclaw/openclaw/pull/42");
  expect(link?.textContent).toBe("Open PR");
});

it("shows a failed publication as one server line with Retry", () => {
  const publish = vi.fn();
  const view = render(
    publication({
      publish,
      result: {
        requestId: "request-1",
        publisher: shared,
        status: "failed",
        code: "push_rejected",
        message: "fatal: the remote rejected the push",
        nextAction: "Retry",
      },
    }),
  );
  expect(view.status()?.getAttribute("role")).toBe("alert");
  expect(view.status()?.textContent).toBe("Couldn’t publish: fatal: the remote rejected the push");
  expect(view.button()?.textContent).toBe("Retry");
  view.button()!.click();
  expect(publish).toHaveBeenCalledOnce();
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

it("retries a failed options read and names the reason", () => {
  const refresh = vi.fn();
  const view = render(publication({ options: null, error: "Gateway unavailable", refresh }));
  expect(view.status()?.textContent).toBe("Couldn’t load publication status: Gateway unavailable");
  view.button()!.click();
  expect(refresh).toHaveBeenCalledOnce();
});
