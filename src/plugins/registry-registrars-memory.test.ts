import { expect, it } from "vitest";
import { registrationFixture } from "./registry-registration.test-support.js";

it("normalizes declared reader agent IDs and rejects ones that name no agent", () => {
  const { registry, register } = registrationFixture();
  register({ id: "reader" }, (api) => {
    api.registerMemoryTranscriptReader({ agentIds: ["Work", " work ", "Sales"] });
  });
  register({ id: "bad-reader" }, (api) => {
    api.registerMemoryTranscriptReader({ agentIds: ["ops 中文"] });
  });
  expect(registry.memoryTranscriptReaders).toEqual([
    { pluginId: "reader", reader: { agentIds: ["work", "sales"] } },
  ]);
  expect(registry.diagnostics).toMatchObject([{ pluginId: "bad-reader", level: "error" }]);
});
