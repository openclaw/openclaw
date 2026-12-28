import { expect, it } from "vitest";
import { createOpenClawCodingToolsInternalAsync } from "./agent-tools.async.js";

it.each([
  { tools: {}, offered: false },
  { tools: { profile: "coding" as const }, offered: false },
  { tools: { alsoAllow: ["video_view"] }, offered: true },
  { tools: { alsoAllow: ["video_view"], deny: ["video_view"] }, offered: false },
])(
  "offers video_view only when the operator allows it by name: %o",
  async ({ tools: policy, offered }) => {
    const tools = await createOpenClawCodingToolsInternalAsync({
      videoView: { owner: new AbortController().signal },
      modelHasVision: true,
      modelApi: "openai-responses",
      config: { tools: policy },
    });
    expect(tools.some((tool) => tool.name === "video_view")).toBe(offered);
  },
  60000,
);
