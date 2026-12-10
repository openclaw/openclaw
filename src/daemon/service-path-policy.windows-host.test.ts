import fs from "node:fs";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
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

afterEach(() => vi.restoreAllMocks());

it("plans a foreign Linux PATH lexically without consulting Windows drives", () => {
  withMockedWindowsPlatform(() => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue("D:\\checkout");
    const temp = vi.spyOn(os, "tmpdir").mockReturnValue("C:\\Temp");
    const realpath = vi.spyOn(fs.realpathSync, "native").mockReturnValue("D:\\unrelated");
    const result = mergeServicePath(
      "/opt/current",
      "/opt/current/:/opt/tools:/tmp/child",
      "/tmp",
      "linux",
      "/opt/current/node",
    );
    const probes = [cwd, temp, realpath].map((probe) => probe.mock.calls.length);
    expect(result).toBe("/opt/current:/opt/tools");
    expect(probes).toEqual([0, 0, 0]);
  });
});
