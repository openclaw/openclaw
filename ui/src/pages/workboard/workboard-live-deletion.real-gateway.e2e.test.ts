import type { WorkboardCard, WorkboardListResult } from "@openclaw/workboard-contract";
import { expect, it } from "vitest";
import { ensureGatewayOwnerProfile } from "../../../../src/state/user-profiles.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../../test/helpers/openclaw-test-instance.ts";
import { connectChatGateway } from "../../e2e/chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";

let owner: OpenClawTestInstance;
let operator: Awaited<ReturnType<typeof connectChatGateway>>;
const suite = createControlUiE2eSuite({
  name: "Live Workboard deletion on a paginated board",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      operator = await connectChatGateway(owner, signal);
    },
    async close() {
      await operator?.stopAndWait();
    },
  },
  async startServer() {
    owner = await createOpenClawTestInstance({
      name: "workboard-live-deletion",
      entrypoint: ["dist/index.js"],
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined, NODE_ENV: undefined },
      config: {
        gateway: { controlUi: { enabled: true } },
        models: { catalogRefresh: { enabled: false } },
        update: { checkOnStart: false },
        plugins: { allow: ["workboard"], entries: { workboard: { enabled: true } } },
      },
    });
    try {
      ensureGatewayOwnerProfile("Workboard operator", { env: owner.env });
      await owner.startGateway();
      return { baseUrl: `http://127.0.0.1:${owner.port}/`, close: () => owner.cleanup() };
    } catch (error) {
      await owner.cleanup();
      throw error;
    }
  },
});

suite.define(() => {
  it("dismisses a deleted card and shows a sibling rename without a manual refresh", async () => {
    const create = async (title: string, status: "todo" | "backlog") =>
      (await operator.request<{ card: WorkboardCard }>("workboard.cards.create", { title, status }))
        .card;
    const target = await create("Update runbook", "todo");
    const sibling = await create("Publish release notes", "todo");
    // Keep a second page after the delete, with both observed cards in the first page.
    for (let i = 0; i < 100; i++) {
      await create(`Planning item ${i + 1}`, "backlog");
    }
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const url = new URL("workboard/default", suite.server.baseUrl);
      url.hash = new URLSearchParams({ token: owner.gatewayToken }).toString();
      await page.goto(url.href);
      const tile = (id: string) => page.locator(`[data-card-id="${id}"] .workboard-card`);
      await tile(sibling.id).getByText(sibling.title, { exact: true }).waitFor();
      await tile(target.id).press("Enter");
      const drawer = page.getByRole("dialog", { name: target.title, exact: true });
      await drawer.waitFor();

      expect(await operator.request("workboard.cards.delete", { id: target.id })).toMatchObject({
        deleted: true,
      });
      const first = await operator.request<WorkboardListResult>("workboard.cards.list", {});
      expect(first.nextCursor).toBeDefined();
      const last = await operator.request<WorkboardListResult>("workboard.cards.list", {
        after: first.nextCursor,
      });
      const remaining = [...first.cards, ...last.cards];
      expect(remaining).toHaveLength(101);
      expect(remaining.some((card) => card.id === target.id)).toBe(false);
      const title = "Publish final release notes";
      expect(
        await operator.request("workboard.cards.update", { id: sibling.id, patch: { title } }),
      ).toMatchObject({ card: { id: sibling.id, title } });

      await expect
        .poll(
          async () => ({
            deletedDrawerVisible: await drawer.isVisible(),
            siblingRenameVisible: await tile(sibling.id)
              .getByText(title, { exact: true })
              .isVisible(),
          }),
          {
            timeout: 10_000,
            message:
              "The deleted drawer closes and the sibling rename becomes visible without refresh",
          },
        )
        .toEqual({ deletedDrawerVisible: false, siblingRenameVisible: true });
    });
  }, 60_000);
});
