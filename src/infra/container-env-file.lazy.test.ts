import { expect, it, vi } from "vitest";
import { createContainerEnvFile, getContainerEnvFileEntryIssue } from "./container-env-file.js";

const { loadTempWorkspace } = vi.hoisted(() => ({ loadTempWorkspace: vi.fn() }));

vi.mock("@openclaw/fs-safe/temp", async (importOriginal) => {
  loadTempWorkspace();
  return await importOriginal<typeof import("@openclaw/fs-safe/temp")>();
});

it("validates container environment entries without loading temporary file storage", async () => {
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "two words=one value")).toBeUndefined();
  expect(getContainerEnvFileEntryIssue("BAD-NAME", "value")).toBe("invalid-name");
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "two\nlines")).toBe("line-break");
  expect(getContainerEnvFileEntryIssue("VALID_NAME", "nul\0value")).toBe("nul");
  await expect(createContainerEnvFile({ "BAD-NAME": "synthetic" })).rejects.toThrow(
    "Invalid container environment variable name",
  );
  expect(loadTempWorkspace).not.toHaveBeenCalled();
});
