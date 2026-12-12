import { describe, expect, it, vi } from "vitest";

const versionMock = vi.hoisted(() => ({ value: "2026.6.33" }));

vi.mock("../version.js", () => ({
  get VERSION() {
    return versionMock.value;
  },
}));

const { resolveStatusRegistryUpdateChannel, resolveUpdateAvailability, formatUpdateOneLiner } =
  await import("./status.update.js");

describe("resolveStatusRegistryUpdateChannel", () => {
  it("uses extended-stable only for a verified package install", () => {
    expect(
      resolveStatusRegistryUpdateChannel({
        installKind: "package",
      }),
    ).toBe("extended-stable");
    expect(
      resolveStatusRegistryUpdateChannel({
        installKind: "git",
        git: {
          tag: null,
          branch: "main",
        },
      }),
    ).toBe("dev");
  });
});

it("omits registry selection for unknown Git identity while preserving explicit policy", () => {
  versionMock.value = "2026.12.1";
  const params = {
    installKind: "git" as const,
    git: { error: "Git unavailable", tag: null, branch: null },
  };
  expect(resolveStatusRegistryUpdateChannel(params)).toBeNull();
  expect(resolveStatusRegistryUpdateChannel({ ...params, configChannel: "stable" })).toBe("stable");
});

it("compares update-specific availability with the observed serving version", () => {
  const update = {
    root: "/serving",
    installKind: "package" as const,
    packageManager: "npm" as const,
    registry: { latestVersion: "2026.12.2" },
  };
  expect(resolveUpdateAvailability(update, "2026.12.3").available).toBe(false);
  expect(resolveUpdateAvailability(update, "2026.12.1").available).toBe(true);
  expect(resolveUpdateAvailability(update, null).available).toBe(false);
  expect(formatUpdateOneLiner(update, null)).toContain("current version unknown");
  expect(formatUpdateOneLiner(update, null)).not.toContain("local newer");
});
