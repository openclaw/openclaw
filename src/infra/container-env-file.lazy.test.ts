import { expect, it, vi } from "vitest";
import { createContainerEnvFile, getContainerEnvFileEntryIssue } from "./container-env-file.js";

const { loadStaging } = vi.hoisted(() => ({ loadStaging: vi.fn() }));

vi.mock("./container-env-file-staging.js", async (importOriginal) => {
  loadStaging();
  return await importOriginal<typeof import("./container-env-file-staging.js")>();
});

it("validates container environment entries without loading temporary file storage", async () => {
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "two words=one value")).toBeUndefined();
  expect(getContainerEnvFileEntryIssue("BAD-NAME", "value")).toBe("invalid-name");
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "two\nlines")).toBe("line-break");
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "nul\0value")).toBe("nul");
  await expect(createContainerEnvFile({ "BAD-NAME": "synthetic" })).rejects.toThrow(
    "Invalid container environment variable name",
  );
  expect(loadStaging).not.toHaveBeenCalled();
});
