import { expect, it } from "vitest";
import { contract } from "./contract.js";

const TOTAL_MAX_CHARS = 87_000;
const TOOL_MAX_CHARS = 7_000;

it("agent tool definitions stay within their context budget", () => {
  let total = 0;
  const memory = contract.operations.memory_import_progress;
  for (const operation of Object.values(contract.operations)) {
    if (!("tool" in operation)) {
      continue;
    }
    const { name } = operation.tool;
    const inputs = operation === memory ? [memory.input, memory.direct.input] : [operation.input];
    const sizes = inputs.map((parameters) => {
      const tool = JSON.stringify({ name, description: operation.description, parameters });
      expect(tool, name).not.toContain('"$ref"');
      expect(tool.length, name).toBeLessThanOrEqual(TOOL_MAX_CHARS);
      return tool.length;
    });
    total += Math.max(...sizes);
  }
  expect(total, `${total} characters`).toBeLessThanOrEqual(TOTAL_MAX_CHARS);
});
