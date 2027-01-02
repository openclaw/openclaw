import { expect, it } from "vitest";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { fillInput, waitForElement } from "./cron-assertions.test-support.ts";
import { waitForCronPage } from "./cron-page.test-support.tsx";
import { catalogModel, cronRpc, emitEvent, mountCronPage } from "./cron-rpc.test-support.ts";

useMockCleanup({ clearBody: true });

it("clears a failed catalog refresh during retry without holding the task draft", async () => {
  const failed = Promise.withResolvers<{ models: { id: string }[] }>();
  const retry = Promise.withResolvers<{ models: { id: string }[] }>();
  let reads = 0;
  const client = createTestGatewayClient(
    cronRpc({
      "models.list": () =>
        ++reads === 1
          ? { models: [catalogModel("initial-model")] }
          : reads === 2
            ? failed.promise
            : retry.promise,
    }),
  );
  const { page } = mountCronPage(client);
  try {
    (await waitForElement(page, '[data-test-id="cron-new-task"]')).click();
    await waitForCronPage(() => expect(page.querySelector("#cron-payload-text")).not.toBeNull());
    await waitForCronPage(() => expect(page.cronCatalogModels).toEqual(["fixture/initial-model"]));
    const prompt = fillInput(page, "#cron-payload-text", "Retained task draft");
    invalidateChatMetadataStore(client);
    await waitForCronPage(() => expect(reads).toBe(2));
    failed.reject(new Error("Catalog refresh unavailable"));
    await waitForCronPage(() => expect(page.textContent).toContain("Catalog refresh unavailable"));
    expect(prompt.value).toBe("Retained task draft");

    invalidateChatMetadataStore(client);
    await waitForCronPage(() => expect(reads).toBe(3));
    await waitForCronPage(() =>
      expect(page.textContent).not.toContain("Catalog refresh unavailable"),
    );
    expect(page.querySelector("#cron-payload-text")).toBe(prompt);
    fillInput(page, "#cron-payload-text", "Draft edited during retry");
    await waitForCronPage(() =>
      expect(page.cron.cronForm.payloadText).toBe("Draft edited during retry"),
    );
    expect(page.cronCatalogModels).toEqual(["fixture/initial-model"]);
    retry.resolve({ models: [catalogModel("updated-model")] });
    await waitForCronPage(() => expect(page.cronCatalogModels).toEqual(["fixture/updated-model"]));
    expect(prompt.value).toBe("Draft edited during retry");
  } finally {
    failed.resolve({ models: [] });
    retry.resolve({ models: [] });
    page.remove();
  }
});

it("keeps the editor free of page errors when one provider's background refresh fails", async () => {
  let models = [catalogModel("current")];
  let refreshFailed = false;
  const client = createTestGatewayClient(
    cronRpc({ "models.list": () => ({ models, refreshFailed }) }),
  );
  const { gateway, page } = mountCronPage(client);
  (await waitForElement(page, '[data-test-id="cron-new-task"]')).click();
  await waitForCronPage(() => expect(page.cronCatalogModels).toEqual(["fixture/current"]));

  models = [catalogModel("current"), catalogModel("retained")];
  refreshFailed = true;
  emitEvent(gateway, "chat.metadata.changed");
  await waitForCronPage(() =>
    expect(page.cronCatalogModels).toEqual(["fixture/current", "fixture/retained"]),
  );
  await page.settle();
  expect(page.querySelector(".callout")).toBeNull();
  expect(page.textContent).not.toContain("Couldn’t refresh the model list.");
});

it("loads the catalogue only for an open editor and retires closed-editor invalidations", async () => {
  const request = cronRpc({ "models.list": () => ({ models: [catalogModel("editor-model")] }) });
  const { gateway, page } = mountCronPage(createTestGatewayClient(request));
  const modelCalls = () => request.mock.calls.filter(([method]) => method === "models.list");
  try {
    await page.settle();
    expect(modelCalls()).toHaveLength(0);
    emitEvent(gateway, "chat.metadata.changed");
    await page.settle();
    expect(modelCalls()).toHaveLength(0);
    (await waitForElement(page, '[data-test-id="cron-new-task"]')).click();
    await waitForCronPage(() => expect(page.cronCatalogModels).toEqual(["fixture/editor-model"]));
    expect(modelCalls()).toHaveLength(1);
    page.closePanel();
    await page.settle();
    emitEvent(gateway, "chat.metadata.changed");
    await page.settle();
    expect(modelCalls()).toHaveLength(1);
    (await waitForElement(page, '[data-test-id="cron-new-task"]')).click();
    await waitForCronPage(() => expect(modelCalls()).toHaveLength(2));
    await waitForCronPage(() => expect(page.cronCatalogModels).toEqual(["fixture/editor-model"]));
  } finally {
    page.remove();
  }
});
