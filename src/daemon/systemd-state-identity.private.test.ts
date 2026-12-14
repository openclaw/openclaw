import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileUtf8 } from "./exec-file.js";
import { createSystemdCommandQuery } from "./systemd-command-query.js";
import { canResolveSystemdStateFromHost } from "./systemd-state-identity.js";

const fixture = vi.hoisted(() => ({
  alive: true,
  version: "252.39",
  xml: "",
  properties: [] as string[],
  closes: 0,
}));
const mounts = [
  ["BindPaths", "a(ssbt)"],
  ["BindReadOnlyPaths", "a(ssbt)"],
  ["TemporaryFileSystem", "a(ss)"],
  ["MountImages", "a(ssba(ss))"],
  ["ExtensionImages", "a(sba(ss))"],
  ["ExtensionDirectories", "as"],
];
vi.mock("../shared/pid-alive.js", async (original) => ({
  ...(await original<typeof import("../shared/pid-alive.js")>()),
  getProcessStartTime: () => 100,
  isPidAlive: () => fixture.alive,
}));
vi.mock("./systemd-user-transport.js", async (original) => ({
  ...(await original<typeof import("./systemd-user-transport.js")>()),
  resolveSystemdUserTransport: async () => ({
    kind: "private",
    address: "unix:path=/owned/runtime/systemd/private",
    runtimeDir: "/owned/runtime",
  }),
}));
// mock-isolation: Native manager commands must never reach the host service manager.
vi.mock("./exec-file.js", async (original) => ({
  ...(await original<typeof import("./exec-file.js")>()),
  execFileUtf8: vi.fn(),
}));
vi.mock("@openclaw/proc-safe/systemd", async (original) => ({
  ...(await original<typeof import("@openclaw/proc-safe/systemd")>()),
  SystemdBus: {
    connectUserManager: async () => ({
      peer: { pid: 1234, uid: 1000 },
      close: async () => {
        fixture.closes++;
      },
      call: async (target: { member: string }) => {
        expect(target.member).toBe("Introspect");
        return [fixture.xml];
      },
      getProperty: async (target: { member: string }) => {
        fixture.properties.push(target.member);
        if (target.member === "Version") {
          return fixture.version;
        }
        if (target.member === "PrivateTmp") {
          return false;
        }
        if (target.member === "ProtectHome") {
          return "no";
        }
        if (target.member === "PassEnvironment") {
          return [];
        }
        if (["PAMName", "RootDirectory", "RootImage"].includes(target.member)) {
          return "";
        }
        throw new Error("Unexpected native property: " + target.member);
      },
    }),
  },
}));
const env = { HOME: "/owned/home", XDG_RUNTIME_DIR: "/owned/runtime" };
const unitName = "clawdbot-gateway.service";
const unitPath = "/org/freedesktop/systemd1/unit/clawdbot_2dgateway_2eservice";
const success = (stdout: string) => ({ code: 0, termination: "exit" as const, stdout, stderr: "" });
const declaration = (properties = mounts) =>
  '<node><interface name="org.freedesktop.systemd1.Service">' +
  properties
    .map(([name, type]) => '<property name="' + name + '" type="' + type + '" access="read"/>')
    .join("") +
  "</interface></node>";
const output = (properties = mounts) => properties.map(([name]) => name + "=").join("\n") + "\n";

beforeEach(() => {
  Object.assign(fixture, {
    alive: true,
    version: "252.39",
    xml: declaration(),
    properties: [],
    closes: 0,
  });
  vi.mocked(execFileUtf8).mockReset().mockResolvedValue(success(output()));
});
afterEach(() => vi.restoreAllMocks());

it.each([
  "plain",
  "older",
  "nonempty",
  "missing",
  "wrong-type",
  "timeout",
  "deadline",
  "replaced-peer",
])("inspects private-manager mount isolation through the native boundary: %s", async (kind) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  if (kind === "older") {
    fixture.version = "247.3";
    fixture.xml = declaration(mounts.slice(0, 4));
    vi.mocked(execFileUtf8).mockResolvedValue(success(output(mounts.slice(0, 4))));
  } else if (kind === "nonempty") {
    vi.mocked(execFileUtf8).mockResolvedValue(
      success(output().replace("BindPaths=", "BindPaths=/other:/home")),
    );
  } else if (kind === "missing") {
    vi.mocked(execFileUtf8).mockResolvedValue(success(output().replace("BindPaths=\n", "")));
  } else if (kind === "wrong-type") {
    fixture.xml = fixture.xml.replace('type="a(ssbt)"', 'type="as"');
  } else if (kind === "timeout") {
    vi.mocked(execFileUtf8).mockResolvedValue({ ...success(output()), termination: "timeout" });
  } else if (kind === "deadline") {
    vi.mocked(execFileUtf8).mockImplementation(async () => {
      now = 5001;
      return success(output());
    });
  } else if (kind === "replaced-peer") {
    vi.mocked(execFileUtf8).mockImplementation(async () => {
      fixture.alive = false;
      return success(output());
    });
  }
  const reader = await createSystemdCommandQuery(
    env,
    unitName,
    { timeoutMs: 5000 },
    () => new Error("unavailable"),
  );
  try {
    await expect(
      canResolveSystemdStateFromHost(
        reader.query,
        reader.destination,
        unitPath,
        "user",
        reader.emptyServiceProperties,
      ),
    ).resolves.toBe(kind === "plain" || kind === "older");
    expect(fixture.properties.some((name) => mounts.some(([mount]) => mount === name))).toBe(false);
    if (kind === "wrong-type") {
      expect(execFileUtf8).not.toHaveBeenCalled();
    } else {
      expect(execFileUtf8).toHaveBeenCalledWith(
        "systemctl",
        [
          "--user",
          "show",
          "--all",
          "--property=" +
            mounts
              .slice(0, kind === "older" ? 4 : undefined)
              .map(([name]) => name)
              .join(","),
          unitName,
        ],
        expect.objectContaining({
          timeout: expect.any(Number),
          env: expect.objectContaining({
            XDG_RUNTIME_DIR: "/owned/runtime",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/owned/runtime/systemd/private",
          }),
        }),
      );
    }
  } finally {
    await reader.close();
  }
  expect(fixture.closes).toBe(1);
});
