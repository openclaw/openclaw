import { expect, it } from "vitest";
import { formatDurationElapsed } from "../../scripts/lib/format-duration.mts";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";

it("loads through native Node TypeScript stripping", () => {
  const output = execNodeEvalSync(
    'import { formatDurationElapsed } from "./scripts/lib/format-duration.mts"; process.stdout.write(formatDurationElapsed(1_234));',
  );
  expect(output).toBe("1.2s");
});

type Options = NonNullable<Parameters<typeof formatDurationElapsed>[1]>;
it.each<[number, Options, string]>([
  [1_230, { secondsDecimalDigits: 2 }, "1.23s"],
  [31_626_061_100, {}, "1y 1d 1h 1m 1.1s"],
])("formats %dms with %j as %s", (input, options, expected) => {
  expect(formatDurationElapsed(input, options)).toBe(expected);
});
