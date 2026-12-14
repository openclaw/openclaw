import { describe, expect, it } from "vitest";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  createContext,
  createGateway,
  createPage,
  waitForCronPage,
} from "./cron-page.test-support.tsx";
import { cronRpc } from "./cron-rpc.test-support.ts";

describe("CronPage lifecycle", () => {
  it("loads catalog choices after a detached route mount is attached", async () => {
    const request = cronRpc({
      "models.list": () => ({
        models: [{ id: "catalog-choice", provider: "fixture", name: "Catalog choice" }],
      }),
    });
    const gateway = createGateway(createTestGatewayClient(request), true);
    const page = createPage(createContext(gateway), { render: true, attach: false });
    try {
      expect(request).not.toHaveBeenCalled();
      document.body.append(page);
      page.querySelector<HTMLButtonElement>('[data-test-id="cron-new-task"]')!.click();
      await waitForCronPage(() =>
        expect(page.querySelector('[data-chat-model-select="true"]')).not.toBeNull(),
      );
      await waitForCronPage(() =>
        expect(page.cronCatalogModels).toEqual(["fixture/catalog-choice"]),
      );
      expect(request.mock.calls.filter(([method]) => method === "models.list")).toHaveLength(1);
    } finally {
      page.remove();
    }
  });
});
