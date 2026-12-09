import { expect, it } from "vitest";
import type { ChatSteerNowResult } from "./schema/logs-chat.js";

function toolsForOrdinarySendNow(result: ChatSteerNowResult): string[] {
  return result.tools;
}

it("keeps tools available to existing Send now result consumers", () => {
  expect(toolsForOrdinarySendNow({ status: "settled", tools: [] })).toEqual([]);
});
