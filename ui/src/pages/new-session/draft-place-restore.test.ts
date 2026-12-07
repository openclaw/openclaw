/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";

describe("restoreDraftPlacePreferences deleted device recovery", () => {
  it("falls back to local and clears stale preference when a saved device was deleted", () => {
    const deletedDeviceId = "816a0573a94b2b24785bfb4206453c7606cfe352d8668bde36f987f7f6bdbb7d";
    const { state, gateway, readPreference, persistPreference } = createRepositoryFixture();
    Object.assign(gateway, { environments: [] });
    readPreference.mockReturnValue({
      where: { kind: "device", id: deletedDeviceId },
      thinkingLevel: "medium",
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    expect(state.deviceId).toBe("");
    expect(state.autoDevice).toBe(false);
    expect(state.devicePlacement()).toMatchObject({
      ready: true,
      disabledReason: undefined,
    });
    expect(persistPreference).toHaveBeenCalledWith("main", "/workspace", {
      where: { kind: "local" },
    });
  });

  it("preserves a still-paired offline device instead of clearing it to local", () => {
    const offlineDeviceId = "paired-offline-device";
    const { state, gateway, readPreference, persistPreference } = createRepositoryFixture();
    Object.assign(gateway, {
      environments: [
        {
          id: `node:${offlineDeviceId}`,
          type: "node",
          label: "Offline Mac",
          status: "unavailable",
          sessionHost: true,
        },
      ],
    });
    readPreference.mockReturnValue({
      where: { kind: "device", id: offlineDeviceId },
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    expect(state.deviceId).toBe(offlineDeviceId);
    expect(state.devicePlacement().ready).toBe(false);
    expect(persistPreference).not.toHaveBeenCalledWith("main", "/workspace", {
      where: { kind: "local" },
    });
  });

  it("recovers deleted device in Compose without writing opt-in persistence when persistPreference is a no-op", () => {
    const deletedDeviceId = "deleted-compose-device";
    const { state, gateway, readPreference, persistPreference } = createRepositoryFixture();
    Object.assign(gateway, { environments: [] });
    // Palette/Compose scope intentionally skips ordinary preference writes when Remember is unchecked.
    persistPreference.mockImplementation(() => undefined);
    readPreference.mockReturnValue({
      where: { kind: "device", id: deletedDeviceId },
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    expect(state.deviceId).toBe("");
    expect(state.devicePlacement()).toMatchObject({
      ready: true,
      disabledReason: undefined,
    });
  });
});
