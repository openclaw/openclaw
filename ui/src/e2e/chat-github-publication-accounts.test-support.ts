import type { BrowserContext, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD } from "../../../src/gateway/control-ui-contract.js";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { openChatPublication } from "./chat-details.test-support.ts";
import { exactButton as publicationAction } from "./chat-flow.test-support.ts";
import {
  personalAccount,
  personalGeneration,
  publicationMethods,
  publicationOptions,
  showPublicationBranch,
} from "./chat-github-publication.test-support.ts";
import type { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

export { publicationAction };

export async function selectPublicationAccount(
  page: Page,
  source: string,
  root: Page | Locator = page,
) {
  const trigger = root.getByRole("button", { name: /^Publication account:/ });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  const name = source === "personal" ? "@alice-tools · My GitHub" : /^@system-bot · /;
  await page.getByRole("menuitemradio", { name }).click();
}

export function installPublicationGateway(
  page: Page,
  options: NonNullable<Parameters<typeof installMockGateway>[1]> = {},
) {
  return installMockGateway(page, {
    operatorScopes: ["operator.read", "operator.write"],
    featureMethods: publicationMethods,
    ...options,
    methodResponses: {
      [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
      "sessions.github.options": publicationOptions,
      ...options.methodResponses,
    },
  });
}

export function defineGitHubPublicationAccountTests({
  suite,
  newPublicationContext,
}: {
  suite: ReturnType<typeof createControlUiE2eSuite>;
  newPublicationContext: () => Promise<BrowserContext>;
}) {
  async function openPublication(
    options: Parameters<typeof installPublicationGateway>[1] = {},
    width?: number,
  ) {
    const page = await (await newPublicationContext()).newPage();
    if (width) {
      await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    }
    const gateway = await installPublicationGateway(page, options);
    await page.goto(`${suite.server.baseUrl}chat`);
    await showPublicationBranch(gateway);
    return { page, gateway };
  }

  it.each([1180, 390])("publishes with the chosen account at %ipx", async (width) => {
    const { page, gateway } = await openPublication({}, width);
    const surface = await openChatPublication(page);
    await selectPublicationAccount(page, "personal", surface);
    await surface.getByRole("button", { name: "Publication account: @alice-tools" }).waitFor();
    await publicationAction(surface, "Create PR").click();
    const request = await gateway.waitForRequest("sessions.github.publish");
    expect(request.params).toMatchObject({
      selection: { source: "personal", generation: personalGeneration, account: personalAccount },
    });
  });

  it("gates personal publication for each session's workspace", async () => {
    const workspaces = [
      { name: "reclaimed", state: "reclaimed", running: false, conflict: false, ready: true },
      { name: "remote", state: "active", running: false, conflict: false, ready: false },
      { name: "running", state: "reclaimed", running: true, conflict: false, ready: false },
      { name: "conflicted", state: "reclaimed", running: false, conflict: true, ready: false },
    ];
    const now = Date.now();
    const rows = workspaces.map(({ name, state, running, conflict }, index) =>
      createControlUiSessionRow(
        index === 0 ? "agent:main:main" : `agent:main:publication-${name}`,
        `${name} publication workspace`,
        now,
        {
          hasActiveRun: running,
          status: running ? "running" : "done",
          placement: {
            state,
            generation: 1,
            createdAtMs: now,
            updatedAtMs: now,
            stateChangedAtMs: now,
            workspaceResultConflict: conflict
              ? {
                  paths: ["src/example.ts"],
                  stagedResultRef: "refs/openclaw/worker-results/test",
                  totalCount: 1,
                }
              : undefined,
          },
        },
      ),
    );
    const { page, gateway } = await openPublication({ sessions: rows });
    for (const [index, { name, ready }] of workspaces.entries()) {
      const sessionKey = rows[index]!.key;
      if (index !== 0) {
        await page
          .locator(
            `.sidebar-recent-session[data-session-key="${sessionKey}"] a.sidebar-recent-session__link`,
          )
          .click();
        await showPublicationBranch(gateway, undefined, sessionKey);
      }
      const publication = await openChatPublication(page);
      await selectPublicationAccount(page, "personal", publication);
      const publish = publication.getByRole("button", { name: "Create PR" });
      await publish.waitFor();
      await expect.poll(() => publish.isEnabled(), { message: `${name} workspace` }).toBe(ready);
    }
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
  });
}
