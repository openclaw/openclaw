import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { SavedMemoryImportInput } from "./memory-import-progress-contract.js";

const TOTAL_MAX_CHARS = 87_000;
const TOOL_MAX_CHARS = 7_000;

it.each(["workspace", "saved"])("tool definitions fit the budget (%s)", (mode) => {
  const tools = Object.values(contract.operations).flatMap((operation) =>
    "tool" in operation
      ? [
          JSON.stringify({
            name: operation.tool.name,
            description: operation.description,
            parameters:
              operation === contract.operations.memory_import_progress && mode === "saved"
                ? SavedMemoryImportInput
                : operation.input,
          }),
        ]
      : [],
  );
  expect(tools.filter((tool) => tool.includes('"$ref"'))).toStrictEqual([]);
  const sizes = tools.map((tool) => ({ name: JSON.parse(tool).name, chars: tool.length }));
  expect(sizes.filter((tool) => tool.chars > TOOL_MAX_CHARS)).toStrictEqual([]);
  const total = sizes.reduce((sum, tool) => sum + tool.chars, 0);
  expect(total, `${total} characters`).toBeLessThanOrEqual(TOTAL_MAX_CHARS);
});
