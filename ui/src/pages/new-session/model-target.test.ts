import { expect, it } from "vitest";
import { reconcileDraftModelSelection } from "./model-target.ts";

it("clears draft Ultrafast when switching to a Fast-only model", () => {
  const selection = reconcileDraftModelSelection({
    model: "openai/speed-fixture",
    thinkingLevel: "",
    fastMode: "ultrafast",
    modelSwitch: true,
    catalog: [
      {
        provider: "openai",
        id: "speed-fixture",
        name: "Speed fixture",
        supportsFastMode: true,
        serviceTiers: ["default", "priority"],
      },
    ],
  });
  expect(selection).toMatchObject({ model: "openai/speed-fixture", repaired: true });
  expect(selection.fastMode).toBeUndefined();
});
