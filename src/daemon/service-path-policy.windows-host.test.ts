import { expect, it, vi } from "vitest";
import { mergeServicePath } from "./service-path-policy.js";

vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, default: actual.win32 };
});

it("rejects Linux proc and temporary subdirectories on a Windows host", () => {
  const existing = "/proc/99999999/fixture:/fixture/tmp/bin:/fixture/tmp-tools/bin";
  expect(mergeServicePath("/usr/bin", existing, "/fixture/tmp", "linux")).toBe(
    "/usr/bin:/fixture/tmp-tools/bin",
  );
});
