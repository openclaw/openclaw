import { expect, it } from "vitest";
import { functionCall, respond, userInputs } from "./server.fixtures.test-support.js";
import {
  createMockServerTestHarness,
  makeToolOutputWithCallId,
  outputItems,
  outputText,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();

it.each([
  "Continue unfinished work from the current results. If nothing can advance, don’t repeat the status.",
  "[Inter-session message] sourceChannel=internal sourceTool=image_generate isUser=false\nContinue the OpenClaw runtime event.",
])("does not replay an earlier image directive on %s", async (followup) => {
  const server = await startMockServer();
  const prompt = "Image generation check: generate a QA lighthouse image.";
  const result = await respond(
    server,
    userInputs(
      prompt,
      functionCall("image_generate", { prompt }, "image"),
      makeToolOutputWithCallId(
        "image",
        JSON.stringify({ details: { async: true, status: "started" } }),
      ),
      followup,
    ),
    { tools: [{ type: "function", name: "image_generate" }] },
  );
  expect(outputItems(result).some((item) => item.type === "function_call")).toBe(false);
  expect(outputText(result)).toBe("NO_REPLY");
});
