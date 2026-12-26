import { expect, it } from "vitest";
import { runNodeScript } from "../helpers/run-node-script.js";

it("keeps the built-in service failure rules in sync with their provider definitions", async ({
  signal,
}) => {
  const result = await runNodeScript(
    ["scripts/generate-provider-service-failures.mts", "--check"],
    process.env,
    10_000,
    { signal },
  );
  expect(result.status, result.stderr).toBe(0);
});
