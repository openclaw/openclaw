import { expect, it } from "vitest";
import { createOpenClawCodingToolsInternalAsync } from "./agent-tools.async.js";

it.each([true, false])(
  "respects video_view policy (denied: %s)",
  async (denied) => {
    const tools = await createOpenClawCodingToolsInternalAsync({
      videoViewOwner: new AbortController().signal,
      modelHasVision: true,
      modelApi: "openai-responses",
      config: { tools: { profile: "coding", deny: denied ? ["video_view"] : [] } },
    });
    expect(tools.some((tool) => tool.name === "video_view")).toBe(!denied);
  },
  60000,
);
