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

import { packageUpdateUsesInPlaceRoute } from "./update-command-in-place-route.js";

const base = {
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
  await expect(packageUpdateUsesInPlaceRoute({ ...base, tag: "2026.12.15-beta.1" })).resolves.toBe(
    false,
  );
});

it.each([
  [
    "node-only installation",
    "2026.12.15-beta.1",
    { owned: false, nodeOnly: true, pending: undefined },
    true,
  ],
  [
    "node-only pending trial",
    "2026.12.15-beta.1",
    { owned: true, nodeOnly: false, pending: { runId: "trial" } },
    true,
  ],
  [
    "managed release with no pending trial",
    "2026.12.15-beta.1",
    { owned: true, nodeOnly: true, pending: undefined },
    false,
  ],
  [
    "main target without a resident launcher",
    "main",
    { owned: false, nodeOnly: false, pending: undefined },
    true,
  ],
] as const)("routes %s", async (_name, tag, setup, expected) => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(setup.owned);
  deps.isNodeOnlyUpdateInstallation.mockResolvedValue(setup.nodeOnly);
  deps.readNodeOnlyPendingTrial.mockResolvedValue(setup.pending);
  await expect(packageUpdateUsesInPlaceRoute({ ...base, tag })).resolves.toBe(expected);
});

it("skips the in-place path when a resident launcher handles main", async () => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  await expect(packageUpdateUsesInPlaceRoute({ ...base, tag: "main" })).resolves.toBe(false);
});

it("does not route switching dev on an owned installation through the in-place path", async () => {
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  deps.readNodeOnlyPendingTrial.mockResolvedValue({ runId: "trial" });
  await expect(packageUpdateUsesInPlaceRoute({ ...base, requestedChannel: "dev" })).resolves.toBe(
    false,
  );
});

it("uses the stored channel when no tag is selected", async () => {
  deps.readUpdateChannelConfig.mockResolvedValue({ storedChannel: "dev" });
  deps.hasReleaseUpdateOwner.mockResolvedValue(true);
  await expect(packageUpdateUsesInPlaceRoute({ ...base, storedChannel: undefined })).resolves.toBe(
    false,
  );
  expect(deps.readUpdateChannelConfig).toHaveBeenCalledWith(false);
});
