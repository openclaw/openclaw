import { expect, it } from "vitest";
import { mediaTicketPayload } from "../test-helpers/control-ui-attachment-fixtures.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Uploaded image request recovery" });
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
  "base64",
);

suite.define(() => {
  it.each(["404", "decode", "revoked", "removed", "network", "202", "503"] as const)(
    "rechecks access before retrying an uploaded image after %s",
    (failure) =>
      suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          await page.clock.install();
          const source = "media://inbound/a.png";
          const prompt = "Inspect this image.";
          const automatic = failure === "network" || failure === "202" || failure === "503";
          const denied = failure === "revoked" || failure === "removed";
          const denialStatus = failure === "revoked" ? 403 : 404;
          let metadataRequests = 0;
          let imageRequests = 0;
          let retry = false;
          await page.route("**/__openclaw__/assistant-media?**", async (route) => {
            const request = route.request();
            const query = new URL(request.url()).searchParams;
            const target = [query.get("source"), request.method(), query.has("allow")];
            expect(target).toEqual([source, "GET", false]);
            if (query.get("meta") === "1") {
              metadataRequests += 1;
              return route.fulfill(
                retry && denied
                  ? { status: denialStatus, json: { error: "Attachment unavailable" } }
                  : {
                      json: mediaTicketPayload("upload-ticket-" + metadataRequests, 300_000),
                    },
              );
            }
            imageRequests += 1;
            expect(query.get("mediaTicket")).toBe("upload-ticket-" + metadataRequests);
            if (automatic && !retry) {
              return failure === "network"
                ? route.abort("connectionreset")
                : route.fulfill({ status: Number(failure) });
            }
            await route.fulfill(
              retry || failure === "decode"
                ? { contentType: "image/png", body: retry ? png : "not a PNG" }
                : { status: denialStatus },
            );
          });
          await installMockGateway(page, {
            historyMessages: [
              {
                role: "user",
                content: [{ type: "text", text: prompt }],
                __openclaw: {
                  id: "upload",
                  seq: 1,
                  media: [{ path: source, contentType: "image/png", fileName: "a.png" }],
                  mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
                },
                timestamp: 1,
              },
            ],
          });
          await page.goto(suite.server.baseUrl + "chat");
          const row = page.locator(".chat-bubble").filter({ hasText: prompt });
          const card = row.locator(".chat-assistant-attachment-card");
          const image = row.locator("img.chat-message-image");
          await expect.poll(() => imageRequests).toBe(1);
          retry = automatic && failure !== "503";
          if (automatic) {
            await page.clock.fastForward(2_500);
            expect(await row.locator(".chat-image-skeleton").isVisible()).toBe(true);
            expect([metadataRequests, imageRequests]).toEqual([1, 1]);
            await page.clock.fastForward(5_000);
            await expect.poll(() => imageRequests).toBe(2);
          }
          if (!retry) {
            await card.waitFor();
            expect(await card.textContent()).toContain("Couldn’t load this image. Try again.");
            expect(await image.count()).toBe(0);
            await page.clock.fastForward(15_000);
            const attempts = automatic ? 2 : 1;
            expect([metadataRequests, imageRequests]).toEqual([attempts, attempts]);
            retry = true;
            await card.getByRole("button", { name: "Retry a.png", exact: true }).click();
          }
          const expected = failure === "503" ? 3 : 2;
          await expect.poll(() => metadataRequests).toBe(expected);
          if (denied) {
            await expect.poll(() => card.textContent()).toContain("Unavailable");
            await page.clock.fastForward(15_000);
            expect([metadataRequests, imageRequests, await image.count()]).toEqual([2, 1, 0]);
          } else {
            await expect
              .poll(() =>
                image.evaluate((img: HTMLImageElement) => [img.complete, img.naturalWidth]),
              )
              .toEqual([true, 1]);
            expect([imageRequests, await card.count()]).toEqual([expected, 0]);
          }
        },
      ),
  );
});
