import { describe, expect, it, vi } from "vitest";

const versionMock = vi.hoisted(() => ({ value: "2026.6.33" }));

vi.mock("../version.js", () => ({
  get VERSION() {
    return versionMock.value;
  },
}));

const {
  resolveStatusRegistryUpdateChannel,
  resolveUpdateAvailability,
  formatUpdateOneLiner,
  formatUpdateAvailableHint,
} = await import("./status.update.js");

it.each([
  { source: "dev" as const, behind: 0, available: false, registry: false },
  { source: "dev" as const, behind: 1, available: true, registry: false },
  { source: null, behind: 1, available: false, registry: false },
  { source: undefined, behind: 0, available: true, registry: true },
])(
  "keeps Git source availability independent of npm (%j)",
  ({ source, behind, available, registry }) => {
    const update = {
      root: "/serving",
      installKind: "git" as const,
      packageManager: "pnpm" as const,
      git: {
        root: "/serving",
        branch: "main",
        tag: null,
        sha: "current",
        upstream: null,
        dirty: false,
        ahead: 0,
        behind,
        fetchOk: true,
      },
      registry: { latestVersion: "2099.1.1" },
    };
    expect(resolveUpdateAvailability(update, "2026.9.1", source)).toMatchObject({
      available,
      hasRegistryUpdate: registry,
    });
    if (source !== undefined) {
      expect(formatUpdateAvailableHint(update, "2026.9.1", source) ?? "").not.toContain("npm");
      expect(formatUpdateOneLiner(update, "2026.9.1", source)).not.toContain("npm update");
    }
  },
);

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

const currentSha = "a".repeat(40);
const targetSha = "b".repeat(40);

it.each([
  { sha: currentSha, builtSha: undefined, eligible: true, dirty: false, available: true },
  { sha: targetSha, builtSha: undefined, eligible: true, dirty: false, available: false },
  { sha: targetSha, builtSha: currentSha, eligible: true, dirty: false, available: true },
  { sha: currentSha, builtSha: targetSha, eligible: true, dirty: false, available: false },
  {
    sha: currentSha,
    builtSha: targetSha,
    comparisonSha: null,
    eligible: true,
    dirty: false,
    available: true,
  },
  {
    sha: currentSha,
    builtSha: targetSha,
    comparisonSha: targetSha,
    eligible: true,
    dirty: false,
    available: false,
  },
  {
    sha: targetSha,
    builtSha: targetSha,
    comparisonSha: currentSha,
    eligible: true,
    dirty: false,
    available: true,
  },
  {
    sha: targetSha,
    builtSha: targetSha.slice(0, 7).toUpperCase(),
    eligible: true,
    dirty: false,
    available: false,
  },
  { sha: currentSha, builtSha: undefined, eligible: false, dirty: false, available: false },
  { sha: currentSha, builtSha: undefined, eligible: true, dirty: true, available: false },
  { sha: null, builtSha: undefined, eligible: true, dirty: false, available: false },
])("uses the verified preferred release and serving build for availability (%j)", (scenario) => {
  const update = {
    root: "/serving",
    installKind: "git" as const,
    packageManager: "pnpm" as const,
    git: {
      root: "/serving",
      branch: "main",
      tag: null,
      sha: scenario.sha,
      builtSha: scenario.builtSha,
      dirty: scenario.dirty,
      upstream: null,
      ahead: null,
      behind: null,
      fetchOk: null,
    },
    registry: { latestVersion: "2099.1.1" },
  };
  const preference = {
    target: { channel: "stable" as const, tag: "v2026.9.2", sha: targetSha },
    eligible: scenario.eligible,
    comparisonSha: "comparisonSha" in scenario ? scenario.comparisonSha : undefined,
  };
  expect(resolveUpdateAvailability(update, "2026.9.1", preference)).toMatchObject({
    available: scenario.available,
    hasGitUpdate: scenario.available,
    hasRegistryUpdate: false,
    gitBehind: null,
  });
  expect(formatUpdateAvailableHint(update, "2026.9.1", preference)).toBe(
    scenario.available ? "Update available (git v2026.9.2). Run: openclaw update" : null,
  );
  expect(
    resolveUpdateAvailability(
      { ...update, error: { status: "failed", message: "unavailable" } },
      "2026.9.1",
      preference,
    ).available,
  ).toBe(false);
});
