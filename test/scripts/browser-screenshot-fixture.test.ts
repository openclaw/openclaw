import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { startScreenshotFixture } from "../../scripts/perf/browser-screenshot-fixture.mts";

const url = "data:image/png;base64,iVBORw0KGgo=";
const chatImage = { type: "image_url", image_url: { url } };
const responseImage = { type: "input_image", image_url: url };
const text = { type: "text", text: url };

type Fixture = Awaited<ReturnType<typeof startScreenshotFixture>>;

async function submit(fixture: Fixture, api: "chat" | "responses", ...content: object[]) {
  const messages = [{ role: "user", content }];
  const response = await fetch(
    fixture.baseUrl + (api === "chat" ? "v1/chat/completions" : "v1/responses"),
    {
      method: "POST",
      body: JSON.stringify(
        api === "chat" ? { model: "vision", messages } : { model: "describer", input: messages },
      ),
    },
  );
  return { status: response.status, body: await response.text() };
}

async function withScreenshot(explicit: boolean, check: (fixture: Fixture) => Promise<void>) {
  const fixture = await startScreenshotFixture({ shots: 1, explicit });
  try {
    const prompt = { type: "text", text: "Take a screenshot." };
    expect((await submit(fixture, "chat", prompt)).status).toBe(200);
    const page = await fetch(fixture.baseUrl);
    await page.text();
    expect((await submit(fixture, "chat", prompt)).status).toBe(200);
    await check(fixture);
  } finally {
    fixture.close();
  }
}

it("counts only the typed Chat Completions image when text repeats its URL", async () => {
  await withScreenshot(false, async (fixture) => {
    expect((await submit(fixture, "chat", text, chatImage)).status).toBe(200);
    const expected = createHash("sha256")
      .update(Buffer.from("89504e470d0a1a0a", "hex"))
      .digest("hex");
    expect(fixture.finish()[0]?.digest).toBe(expected);
  });
});

it.each([text, responseImage])("rejects $type as a Chat Completions image", async (part) => {
  await withScreenshot(false, async (fixture) => {
    expect((await submit(fixture, "chat", part)).status).toBe(400);
    expect(fixture.validationFailure).toBe("Unexpected screenshot count at chat model");
    expect(() => fixture.finish()).toThrow("Unexpected screenshot count at chat model");
  });
});

it("keeps invalid image data out of the Gateway error detail", async () => {
  await withScreenshot(false, async (fixture) => {
    const invalid = { type: "image_url", image_url: { url: "invalid-image-content" } };
    expect((await submit(fixture, "chat", invalid)).status).toBe(400);
    expect(fixture.validationFailure).toBe("Expected a screenshot data URL");
  });
});

it("accepts a typed Responses image and returns its description to chat", async () => {
  await withScreenshot(true, async (fixture) => {
    const response = await submit(fixture, "responses", responseImage);
    const description = "Fixture description: a circle, a triangle and a square.";
    expect(response.body).toContain(description);
    expect((await submit(fixture, "chat", { type: "text", text: description })).status).toBe(200);
    expect(fixture.finish()).toHaveLength(1);
  });
});

it.each([{ type: "input_text", text: url }, chatImage])(
  "rejects $type as a Responses image",
  async (part) => {
    await withScreenshot(true, async (fixture) => {
      expect((await submit(fixture, "responses", part)).status).toBe(400);
      expect(() => fixture.finish()).toThrow("Expected one screenshot at the configured provider");
    });
  },
);
