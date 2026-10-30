import fs from "node:fs";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(() => ({ ok: true, applicable: false }) as const),
}));

vi.mock("./driver-artifact-verification.js", () => ({
  inspectCuaDriverArtifacts: mocks.inspect,
  readPackageIdentity: vi.fn(),
}));

import { verifyInstalledCuaDriverArtifacts } from "./driver-artifacts.js";

it("supplies the accepted artifact record without depending on the bundled module path", () => {
  verifyInstalledCuaDriverArtifacts();

  expect(mocks.inspect).toHaveBeenCalledWith(
    expect.objectContaining({
      pluginManifest: expect.objectContaining({
        dependencies: expect.objectContaining({ "@trycua/cua-driver": "0.33.4" }),
        cuaDriverArtifacts: expect.objectContaining({
          "win32-arm64-msvc": {
            files: {
              "cua_driver_node_runtime.node":
                "003d7de1f901d91b94bc362ae387ee6d5371436574195390f33517406afa7c7f",
              "cua_driver_sdk.dll":
                "5f5784a148486c057e5b425c12770fb26f03f9ddf1ecf19fd067978a67cc551c",
            },
          },
        }),
      }),
    }),
  );
});

it.runIf(process.platform === "linux").each([
  ["/usr/lib/x86_64-linux-gnu/libc.so.6", "gnu"],
  ["/lib/libc-2.31.so", "gnu"],
  ["/lib/ld-musl-aarch64.so.1", "musl"],
  ["unidentified runtime", undefined],
])("selects the artifact for %s without a diagnostic report", async (maps, linuxLibc) => {
  vi.resetModules();
  const { verifyInstalledCuaDriverArtifacts: verify } = await import("./driver-artifacts.js");
  const report = vi.spyOn(process.report, "getReport").mockImplementation(() => {
    throw new Error("unexpected diagnostic report");
  });
  const read = vi.spyOn(fs, "readFileSync").mockReturnValueOnce(maps);
  try {
    verify();
    expect(mocks.inspect).toHaveBeenLastCalledWith(expect.objectContaining({ linuxLibc }));
    expect(report).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    report.mockRestore();
  }
});
