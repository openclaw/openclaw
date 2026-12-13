import { expect, it } from "vitest";
import { openChatPublication } from "./chat-details.test-support.ts";
import {
  defineGitHubPublicationAccountTests,
  installPublicationGateway,
  publicationAction,
} from "./chat-github-publication-accounts.test-support.ts";
import {
  publicationOptions,
  sharedPublisher,
  showPublicationBranch,
} from "./chat-github-publication.test-support.ts";
import { createLightDesktopControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI GitHub publication",
  trackBrowserContexts: true,
});

const failed = {
  requestId: "8c698e8a-bdc7-4927-a0f2-73a842c2d7c1",
  status: "failed",
  publisher: sharedPublisher,
  code: "push_rejected",
  message: "GitHub publication failed.",
  nextAction:
    "GitHub rejected the push to the protected branch. Allow pushes, then retry publication.",
};
const published = {
  requestId: "8c698e8a-bdc7-4927-a0f2-73a842c2d7c2",
  status: "published",
  publisher: sharedPublisher,
  url: "https://github.com/openclaw/openclaw/pull/4242",
  repository: "openclaw/openclaw",
  branch: "openclaw/personal-publication",
  headCommit: "a".repeat(40),
};

async function newPublicationContext() {
  return await suite.newBrowserContext(createLightDesktopControlUiContextOptions());
}

suite.define(() => {
  it.each([1180, 390])(
    "publishes, shows the failure with Retry, and links the PR after Retry at %ipx",
    async (width) => {
      const page = await (await newPublicationContext()).newPage();
      await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
      const gateway = await installPublicationGateway(page, { communityInvite: false });
      await page.goto(`${suite.server.baseUrl}chat`);
      await showPublicationBranch(gateway);
      const surface = await openChatPublication(page);

      const first = await gateway.deferNext("sessions.github.publish");
      await publicationAction(surface, "Create PR").click();
      await gateway.waitForRequest("sessions.github.publish", { after: first });
      const pending = publicationAction(surface, "Publishing…");
      await expect.poll(() => pending.isDisabled()).toBe(true);
      await gateway.resolveDeferred("sessions.github.publish", failed);

      const status = surface.locator('.chat-pr__publication-status[role="alert"]');
      await expect.poll(() => status.textContent()).toBe(`Couldn’t publish: ${failed.nextAction}`);

      const second = await gateway.deferNext("sessions.github.publish");
      await publicationAction(surface, "Retry").click();
      await gateway.waitForRequest("sessions.github.publish", { after: second });
      await gateway.resolveDeferred("sessions.github.publish", published);

      const link = page.getByRole("link", { name: "Open PR" }).first();
      await expect.poll(() => link.getAttribute("href")).toBe(published.url);
      // A published receipt offers its link only, never another publish.
      expect(await publicationAction(surface, "Create PR").count()).toBe(0);
      const requests = await gateway.getRequests("sessions.github.publish");
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request.params).toMatchObject({
          selection: { source: "shared", expected: sharedPublisher },
        });
      }
    },
  );

  it("shows the Gateway's recorded failure when the session opens", async () => {
    const page = await (await newPublicationContext()).newPage();
    const gateway = await installPublicationGateway(page, {
      communityInvite: false,
      methodResponses: {
        "sessions.github.options": {
          ...publicationOptions,
          latestShared: { result: failed, confirmation: null },
        },
      },
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    await showPublicationBranch(gateway);
    const surface = await openChatPublication(page);
    await expect
      .poll(() => surface.locator(".chat-pr__publication-status").textContent())
      .toBe(`Couldn’t publish: ${failed.nextAction}`);
    await publicationAction(surface, "Retry").waitFor();
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
  });

  defineGitHubPublicationAccountTests({ suite, newPublicationContext });
});
