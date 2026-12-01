import { expect, it, vi } from "vitest";
import { decodeLegacyBusctlOutput } from "./systemd-busctl-legacy.js";
import { readSystemdNextLaunchProfile } from "./systemd-next-launch-profile.js";
import { assertSystemdBindMountLayout } from "./systemd-runtime-filesystem.js";

vi.mock("./exec-file.js", () => ({
  execFileUtf8: async (cmd: string, args: string[]) => ({
    code: 0,
    termination: "exit",
    stdout:
      cmd === "/usr/bin/id"
        ? args[0] === "-gn"
          ? "service"
          : "999"
        : args.includes("passwd")
          ? "service:x:999:999::/srv:/bin/false"
          : "service:x:999:",
  }),
}));

const unit = {
  unitPath: "/unit",
  account: "service",
  executable: "/opt/node",
  programArguments: ["/opt/node"],
};
const ex = "a(sasasttttuii)";
const command = (path: string, pid: number) =>
  ex + ' 1 "' + path + '" 1 "' + path + '" 0 0 0 0 0 ' + pid + " 0 0";
function properties(overrides: Record<string, string>) {
  const values: Record<string, string> = {
    Version: 's "252.39"',
    Id: 's "test.service"',
    User: 's "service"',
    PrivateTmp: "b false",
    BindReadOnlyPaths: "a(ssbt) 0",
    ExecStart: 'a(sasbttttuii) 1 "/opt/node" 1 "/opt/node" false 0 0 0 0 0 0 0',
    ExecStartEx: command("/opt/node", 0),
    ExecStartPreEx: ex + " 0",
    MountFlags: "t 0",
    StandardInput: 's "null"',
    StandardOutput: 's "journal"',
    StandardError: 's "inherit"',
    ...overrides,
  };
  return vi.fn(async (_unit: string, _interface: string, fields: Record<string, string>) =>
    decodeLegacyBusctlOutput(
      Object.entries(fields)
        .map(([k, v]) => values[k] ?? v.slice(1))
        .join("\n"),
      Object.values(fields),
      false,
    ),
  );
}

it.each([false, true])(
  "uses the configured view after reload, independent of MainPID (PrivateTmp=%s)",
  async (priv) => {
    const read = properties({
      PrivateTmp: "b " + priv,
      ExecStartPreEx: priv
        ? command("/usr/bin/true", 0)
        : ex + ' 1 "/bin/sleep" 2 "/bin/sleep" "0.2" 0 0 0 0 0 0 0 0',
    });
    const verifyNoopPreStart = vi.fn(async () => true);
    const profile = await readSystemdNextLaunchProfile({ ...unit, verifyNoopPreStart }, read);
    expect(profile.kind).toBe(priv ? "private-tmp" : "shared");
    expect(verifyNoopPreStart).toHaveBeenCalledWith(
      expect.objectContaining({ uid: "999" }),
      priv ? "/usr/bin/true" : "/bin/sleep",
    );
    expect(read.mock.calls.flatMap((call) => Object.keys(call[2]))).not.toContain("MainPID");
    await expect(
      readSystemdNextLaunchProfile({ ...unit, verifyNoopPreStart: async () => false }, read),
    ).rejects.toThrow("next-start");
  },
);
it("requires an authenticated launcher for a runtime bind, not a substituted PID", async () => {
  const bound = {
    BindReadOnlyPaths: 'a(ssbt) 1 "/opt/bound" "/opt/node" false 16384',
    ControlGroup: 's "/system.slice/test.service"',
    MainPID: "u 52",
  };
  await expect(readSystemdNextLaunchProfile(unit, properties(bound))).rejects.toThrow(
    "authenticated launcher",
  );
  await expect(
    readSystemdNextLaunchProfile(
      unit,
      properties({
        ...bound,
        ExecStart: 'a(sasbttttuii) 1 "/opt/node" 1 "/opt/node" false 0 0 0 0 51 0 0',
      }),
    ),
  ).rejects.toThrow("authenticated launcher");
  await expect(
    readSystemdNextLaunchProfile(
      unit,
      properties({
        ...bound,
        Version: 's "239"',
        Type: 's "notify"',
        ExecStartPreEx: command("/usr/local/bin/prepare", 49),
        ExecStart: 'a(sasbttttuii) 1 "/opt/node" 1 "/opt/node" false 0 0 0 0 52 0 0',
      }),
    ),
  ).resolves.toMatchObject({ kind: "direct", pid: 52 });
  const reload = {
    ...bound,
    Version: 's "256"',
    ExecMainPID: "u 52",
    ExecMainHandoffTimestampMonotonic: "t 41",
  };
  await expect(readSystemdNextLaunchProfile(unit, properties(reload))).resolves.toMatchObject({
    kind: "verified-live",
    pid: 52,
  });
  await expect(
    readSystemdNextLaunchProfile(
      unit,
      properties({ ...reload, ExecMainHandoffTimestampMonotonic: "t 0" }),
    ),
  ).rejects.toThrow("authenticated launcher");
});

it("rejects a stale library mount after reload even when the runtime bind still matches", () => {
  const fs = " - ext4 /dev/root rw";
  const host = ["10 0 8:1 / / rw" + fs, "11 10 8:1 /usr/lib /usr/lib rw,nodev" + fs].join("\n");
  const live = [
    "20 0 8:1 / / rw" + fs,
    "21 20 8:1 /usr/lib /usr/lib rw,nodev" + fs,
    "22 20 8:1 /opt/bound /opt/node ro" + fs,
  ].join("\n");
  const binds = [{ source: "/opt/bound", target: "/opt/node", flags: [] }];
  expect(() => assertSystemdBindMountLayout(host, live, binds)).not.toThrow();
  for (const old of [
    live + "\n23 21 8:1 /old-sqlite /usr/lib/libsqlite3.so ro" + fs,
    live.replace("/usr/lib /usr/lib", "/old-libs /usr/lib"),
    live.replace("rw,nodev", "rw,noexec"),
  ]) {
    expect(() => assertSystemdBindMountLayout(host, old, binds)).toThrow("filesystem view");
  }
});

it("matches the stock binfmt mount stack by parentage, not list order or IDs", () => {
  const root = "8:1 / / rw - ext4 /dev/root rw";
  const point = "/proc/sys/fs/binfmt_misc";
  const automount = `0:34 / ${point} rw,relatime - autofs systemd-1 rw`;
  const binfmt = `0:45 / ${point} rw,noexec - binfmt_misc binfmt_misc rw`;
  const proc = "0:9 / /proc rw - proc proc rw";
  const host = [`88 0 ${root}`, `81 88 ${proc}`, `40 81 ${automount}`, `94 40 ${binfmt}`].join(
    "\n",
  );
  // The visible binfmt layer is listed before the autofs layer after cloning.
  const live = [`22 101 ${binfmt}`, `7 87 ${proc}`, `101 7 ${automount}`, `87 0 ${root}`].join(
    "\n",
  );
  expect(() => assertSystemdBindMountLayout(host, live, [])).not.toThrow();
  for (const wrong of [
    live.replace("22 101", "22 7"), // layers claim the same parent
    live.replace("22 101", "22 7").replace("101 7", "101 22"), // reversed stack
    live.replace("101 7", "101 22"), // a cycle
    live.replace(binfmt, binfmt.replace("rw,noexec", "rw")),
    live.replace(automount, automount.replace("systemd-1", "other-source")),
  ]) {
    expect(() => assertSystemdBindMountLayout(host, wrong, [])).toThrow("filesystem view");
  }
});
