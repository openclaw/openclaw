import { expect, it } from "vitest";
import { createMockServerTestHarness, expectOk, getJson, postJson } from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();
const ACTIVITY_RECAP_SYSTEM_PROMPT =
  "Write a factual Activity recap in one to three short sentences, at most 450 characters. Use plain text and third person.";

it.each([
  { provider: "openai", scenario: "thread-memory" },
  { provider: "anthropic", scenario: "image" },
])(
  "keeps $provider Activity recaps of $scenario outside scenario dispatch",
  async ({ provider, scenario }) => {
    const server = await startMockServer();
    const post = async (route: string, body: unknown) =>
      (await expectOk(postJson(server, route, body))).json();
    const requests = () => getJson(server, "/debug/requests");
    const prompt =
      scenario === "image"
        ? "Image understanding check: describe the top and bottom colors."
        : "Thread memory check: what is the hidden thread codename?";
    const recap = JSON.stringify({
      messages: [`user: ${prompt}`],
      omittedContent: false,
    });
    if (provider === "anthropic") {
      expect(
        await post("/v1/messages", {
          model: "claude-opus-4-8",
          max_tokens: 240,
          stream: false,
          system: ACTIVITY_RECAP_SYSTEM_PROMPT,
          messages: [{ role: "user", content: recap }],
        }),
      ).toMatchObject({ content: [{ type: "text", text: expect.any(String) }] });
    } else {
      expect(
        await post("/v1/responses", {
          stream: false,
          input: [
            {
              role: "developer",
              content: [{ type: "input_text", text: ACTIVITY_RECAP_SYSTEM_PROMPT }],
            },
            { role: "user", content: [{ type: "input_text", text: recap }] },
          ],
        }),
      ).toMatchObject({
        output: [{ type: "message", content: [{ type: "output_text", text: expect.any(String) }] }],
      });
    }
    expect(await requests()).toEqual([]);
    await post("/v1/responses", {
      stream: false,
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: `${ACTIVITY_RECAP_SYSTEM_PROMPT}\n${prompt}` },
            ...(scenario === "image"
              ? [{ type: "input_image", image_url: "data:image/png;base64,AA==" }]
              : []),
          ],
        },
      ],
    });
    expect(await requests()).toMatchObject([
      {
        cursor: 1,
        ...(scenario === "image" ? { imageInputCount: 1 } : { plannedToolName: "memory_search" }),
      },
    ]);
  },
);
