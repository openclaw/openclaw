import { expect, it } from "vitest";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";

it("loads through native Node TypeScript stripping", () => {
  const output = execNodeEvalSync(
    'import { formatDurationElapsed } from "./scripts/lib/format-duration.mts"; process.stdout.write(formatDurationElapsed(1_234));',
  );
  expect(output).toBe("1.2s");
});
