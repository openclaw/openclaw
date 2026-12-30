/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { interrupted, options, setup, settled } from "./chat-github-publication.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { disposeChatView, renderChatInto } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

let container: ReturnType<typeof createComposerContainer>;
beforeEach(() => {
  installTranscriptDomMocks();
  container = createComposerContainer();
});
afterEach(() => {
  disposeChatView(container);
  resetChatViewState();
  resetTranscriptTestDom();
});

it.each([
  { detailsEnabled: true, mobileComposer: false },
  { detailsEnabled: false, mobileComposer: false },
  { detailsEnabled: true, mobileComposer: true },
  { detailsEnabled: false, mobileComposer: true },
])(
  "shows a fresh confirmation with Details=$detailsEnabled, mobile=$mobileComposer",
  async ({ detailsEnabled, mobileComposer }) => {
    const { controller, request } = setup(options);
    const draw = () =>
      renderChatInto(container, {
        detailsEnabled,
        mobileComposer,
        githubPublication: controller.view(),
        pullRequestsBranch: { owner: "team", repo: "demo", branch: "feature/one" },
        pullRequests: [],
      });
    await settled(controller);
    draw();
    flush();
    expect(container.querySelector("[data-publication-task]")).toBeNull();

    request.mockResolvedValue({ ...options, pendingPersonal: interrupted });
    await controller.view()?.onRefresh();
    draw();
    await waitForSolid(() =>
      expect(container.querySelector("[data-publication-task]")).not.toBeNull(),
    );

    const card = container.querySelector("[data-publication-task]");
    expect(card?.textContent).toContain("Publish as @alice-tools");
    expect(card?.textContent).toContain("Confirmation needed");
    const confirm = card?.querySelector<HTMLButtonElement>("button.chat-pr__create");
    expect(confirm?.disabled).toBe(false);
    request.mockResolvedValue({
      ...interrupted.result,
      status: "published",
      url: "https://github.com/team/demo/pull/1",
    });
    confirm?.click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("sessions.github.confirm", {
        sessionKey: "agent:main:one",
        agentId: "main",
        requestId: interrupted.result.requestId,
        account: interrupted.confirmation.account,
        generation: interrupted.confirmation.generation,
        requestDigest: interrupted.confirmation.requestDigest,
      }),
    );
  },
);
