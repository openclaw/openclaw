import { expect, it } from "vitest";
import { modelKey } from "../shared/model-key.js";
import { compileModelAllowlist } from "./model-allowlist.js";

it("keeps plain and namespaced Ollama allowlist targets distinct", () => {
  const allowed = compileModelAllowlist({
    configured: true,
    values: ["ollama/ollama/team-vision:latest"],
    formatKey: modelKey,
  });
  expect([...allowed.models]).toEqual(["ollama/ollama/team-vision:latest"]);
  expect(allowed.models.has(modelKey("ollama", "team-vision:latest"))).toBe(false);
});
