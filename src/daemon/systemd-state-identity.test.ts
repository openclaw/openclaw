import { describe, expect, it } from "vitest";
import {
  ServiceInspectionError,
  SystemdInspectionTimeout,
  SystemdUnsupportedPropertyError,
} from "./service-inspection-error.js";
import type { SystemdBusQuery } from "./systemd-bus-query.js";
import { canResolveSystemdStateFromHost } from "./systemd-state-identity.js";

const DESTINATION = ":1.42";
const UNIT_PATH = "/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice";

const CLEAN_PROPERTIES: Record<string, unknown> = {
  PAMName: "",
  RootDirectory: "",
  RootImage: "",
  BindPaths: [],
  BindReadOnlyPaths: [],
  TemporaryFileSystem: [],
  MountImages: [],
  ExtensionImages: [],
  ExtensionDirectories: [],
  PrivateTmp: false,
  ProtectHome: "no",
  PassEnvironment: [],
  Environment: [],
};

function unsupportedProperty(): Error {
  return new SystemdUnsupportedPropertyError();
}

function createQuery(overrides: Record<string, unknown> = {}): SystemdBusQuery {
  const values: Record<string, unknown> = { ...CLEAN_PROPERTIES, ...overrides };
  return async (args) => {
    const names = args.slice(4);
    return names.map((name) => {
      const value = values[name];
      if (value instanceof Error) {
        throw value;
      }
      return value;
    });
  };
}

describe("canResolveSystemdStateFromHost", () => {
  it("resolves from the host when the unit has no isolation", async () => {
    await expect(
      canResolveSystemdStateFromHost(createQuery(), DESTINATION, UNIT_PATH),
    ).resolves.toBe(true);
  });

  it("keeps a supported extension value when an older manager rejects another extension property", async () => {
    // systemd 249 knows MountImages but not ExtensionDirectories: the mount
    // image must still block the host assumption.
    const query = createQuery({
      MountImages: [["/var/lib/openclaw/root.raw", false, 0, []]],
      ExtensionDirectories: unsupportedProperty(),
    });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });

  it("still resolves from the host on an older manager when every extension property is empty or unknown", async () => {
    const query = createQuery({
      ExtensionDirectories: unsupportedProperty(),
    });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(true);
  });

  it("treats an unclassified property failure as unavailable, not as unsupported", async () => {
    // Only the busctl query layer proves a property is unimplemented. A
    // generic error that merely mentions an unknown property fails closed.
    const query = createQuery({
      ExtensionImages: Object.assign(new ServiceInspectionError(undefined), {
        message: "Call failed: Unknown property ExtensionImages.",
      }),
    });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });

  it("treats an extension property deadline as a failure, not as empty", async () => {
    const query = createQuery({
      ExtensionImages: new SystemdInspectionTimeout("system manager command"),
    });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });

  it("treats an access refusal as a failure, not as empty", async () => {
    const query = createQuery({
      MountImages: new ServiceInspectionError("service-manager-access-denied"),
    });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });

  it("refuses the host assumption when a core property isolates the filesystem", async () => {
    const query = createQuery({ BindPaths: [["/srv", false, false, 0]] });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });

  it("refuses the host assumption when the manager environment selects state", async () => {
    const query = createQuery({ Environment: ["OPENCLAW_STATE_DIR=/srv/state"] });
    await expect(canResolveSystemdStateFromHost(query, DESTINATION, UNIT_PATH)).resolves.toBe(
      false,
    );
  });
});
