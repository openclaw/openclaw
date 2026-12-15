import { beforeEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  hasReleaseUpdateOwner: vi.fn(),
  isNodeOnlyUpdateInstallation: vi.fn(),
  readNodeOnlyPendingTrial: vi.fn(),
  readUpdateChannelConfig: vi.fn(),
}));

vi.mock("../../update/store.js", () => ({
  hasReleaseUpdateOwner: deps.hasReleaseUpdateOwner,
}));
vi.mock("../../update/installation-identity.js", () => ({
  isNodeOnlyUpdateInstallation: deps.isNodeOnlyUpdateInstallation,
  readNodeOnlyPendingTrial: deps.readNodeOnlyPendingTrial,
}));
vi.mock("./update-command-config.js", () => ({
  readUpdateChannelConfig: deps.readUpdateChannelConfig,
}));

import { resolveUpdateReleaseRoute } from "./update-command-release-route.js";

const base = {
  installKind: "package" as const,
  root: "/fixture/root",
  storedChannel: "beta" as const,
  env: { OPENCLAW_STATE_DIR: "/fixture/state" },
};

beforeEach(() => {
  deps.hasReleaseUpdateOwner.mockReset().mockResolvedValue(false);
  deps.isNodeOnlyUpdateInstallation.mockReset().mockResolvedValue(false);
  deps.readNodeOnlyPendingTrial.mockReset().mockResolvedValue(undefined);
  deps.readUpdateChannelConfig.mockReset().mockResolvedValue({ storedChannel: "beta" });
});

it("keeps a managed release on the prepared-release route", async () => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  await expect(
    resolveUpdateReleaseRoute({ ...base, tag: "2026.12.15-beta.1" }),
  ).resolves.toMatchObject({ kind: "prepared-release" });
});

it.each([
  [
    "node-only installation",
    base,
    "2026.12.15-beta.1",
    { owned: false, nodeOnly: true, pending: undefined },
    "in-place",
  ],
  [
    "node-only pending trial",
    base,
    "2026.12.15-beta.1",
    { owned: true, nodeOnly: false, pending: { runId: "trial" } },
    "in-place",
  ],
  [
    "managed release with no pending trial",
    base,
    "2026.12.15-beta.1",
    { owned: true, nodeOnly: true, pending: undefined },
    "prepared-release",
  ],
  [
    "main target without a resident launcher",
    base,
    "main",
    { owned: false, nodeOnly: false, pending: undefined },
    "in-place",
  ],
  [
    "Git checkout selecting a package channel",
    { ...base, installKind: "git" as const, requestedChannel: "stable" as const },
    undefined,
    { owned: false, nodeOnly: true, pending: undefined },
    "prepared-release",
  ],
] as const)("routes %s", async (_name, routeBase, tag, setup, expected) => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(setup.owned);
  deps.isNodeOnlyUpdateInstallation.mockResolvedValue(setup.nodeOnly);
  deps.readNodeOnlyPendingTrial.mockResolvedValue(setup.pending);
  await expect(resolveUpdateReleaseRoute({ ...routeBase, tag })).resolves.toMatchObject({
    kind: expected,
  });
});

it("skips the in-place path when a resident launcher handles main", async () => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  await expect(resolveUpdateReleaseRoute({ ...base, tag: "main" })).resolves.toMatchObject({
    kind: "resident-launcher",
  });
});

it("does not route switching dev on an owned installation through the in-place path", async () => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  deps.readNodeOnlyPendingTrial.mockResolvedValue({ runId: "trial" });
  await expect(
    resolveUpdateReleaseRoute({ ...base, requestedChannel: "dev" }),
  ).resolves.toMatchObject({ kind: "prepared-release" });
});

it("skips node-only routing for a historical Git resume", async () => {
  deps.isNodeOnlyUpdateInstallation.mockResolvedValue(true);
  await expect(
    resolveUpdateReleaseRoute({ ...base, resumeHistoricalDev: true }),
  ).resolves.toMatchObject({ kind: "prepared-release" });
  expect(deps.isNodeOnlyUpdateInstallation).not.toHaveBeenCalled();
});

it("uses the stored channel when no tag is selected", async () => {
  deps.readUpdateChannelConfig.mockResolvedValue({ storedChannel: "dev" });
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  await expect(
    resolveUpdateReleaseRoute({ ...base, storedChannel: undefined }),
  ).resolves.toMatchObject({ kind: "prepared-release", switching: true });
  expect(deps.readUpdateChannelConfig).toHaveBeenCalledWith(false);
});
