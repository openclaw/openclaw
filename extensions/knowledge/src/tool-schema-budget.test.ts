import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { SelectedMemoryImportProgressInput } from "./memory-import-progress-contract.js";

// Every Knowledge tool definition is sent with each model request that loads the plugin's
// tools. Measured at 85.3k characters after the conversation tools
// joined the deduplicated write schemas; raise these only with a reason in the PR.
const TOTAL_MAX_CHARS = 86_000;
const TOOL_MAX_CHARS = 7_000;

it.each([
  ["legacy", contract.operations.memory_import_progress.input],
  ["selected", SelectedMemoryImportProgressInput],
])("tool definitions fit the budget with %s Memory imports", (_, memoryInput) => {
  const tools = Object.values(contract.operations).flatMap((operation) =>
    "tool" in operation
      ? [
          JSON.stringify({
            name: operation.tool.name,
            description: operation.description,
            parameters:
              operation === contract.operations.memory_import_progress
                ? memoryInput
                : operation.input,
          }),
        ]
      : [],
  );
  // Hosts inline local references for most providers, so a $ref would hide the served size.
  expect(tools.filter((tool) => tool.includes('"$ref"'))).toStrictEqual([]);
  const sizes = tools.map((tool) => ({ name: JSON.parse(tool).name, chars: tool.length }));
  expect(sizes.filter((tool) => tool.chars > TOOL_MAX_CHARS)).toStrictEqual([]);
  const total = sizes.reduce((sum, tool) => sum + tool.chars, 0);
  expect(total, `${total} characters`).toBeLessThanOrEqual(TOTAL_MAX_CHARS);
});
